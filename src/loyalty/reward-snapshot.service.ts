import { PurchaseRewardService } from './purchase-reward.service';
import { Injectable, Optional } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { z } from 'zod';
import type { Prisma, RewardSnapshot } from 'src/generated/prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  lockLoyaltyProfile,
  withTransactionRetry,
} from 'src/prisma/profile-transaction';
import { GrpcStatus } from '../common/grpc-status';

const id = z.guid().toLowerCase();
export const prepareSchema = z.object({
  userId: id,
  orderId: id,
  sessionId: id,
  attemptId: id,
  cashMinor: z.string().regex(/^(0|[1-9]\d{0,17})$/),
  currency: z.literal('UAH'),
  pointsUsed: z.number().int().min(0).max(2147483647).default(0),
  eventType: z.enum(['STANDARD', 'PREMIERE', 'SPECIAL']),
  gold: z.boolean().default(false),
});
export const transitionSchema = prepareSchema
  .pick({ userId: true, orderId: true, attemptId: true })
  .extend({
    snapshotId: id,
    action: z.enum(['START', 'EXPIRE', 'RELEASE', 'DECLINED', 'REFUNDED']),
  });
export type Prepare = z.infer<typeof prepareSchema>;
export type Transition = z.infer<typeof transitionSchema>;
const rates = { BRONZE: 300, SILVER: 400, GOLD: 500 };
const unavailable = () =>
  new RpcException({
    code: GrpcStatus.UNAVAILABLE,
    message: 'Reward evidence not available',
  });
const conflict = () =>
  new RpcException({
    code: GrpcStatus.FAILED_PRECONDITION,
    message: 'Reward snapshot conflict',
  });

function view(row: RewardSnapshot) {
  return {
    snapshotId: row.snapshotId,
    policyVersion: row.policyVersion,
    fixedAt: row.fixedAt.toISOString(),
    startDeadline: row.startDeadline.toISOString(),
    tier: row.tier,
    rateBps: row.rateBps,
    promoBps: row.promoBps,
    reward: row.reward,
    birthdayEligible: row.birthdayEligible,
    birthdayExtra: row.birthdayExtra,
    state: row.releasedAt ? 'RELEASED' : row.startedAt ? 'STARTED' : 'PREPARED',
    startedAt: row.startedAt?.toISOString() ?? '',
  };
}

@Injectable()
export class RewardSnapshotService {
  constructor(
    private readonly db: PrismaService,
    @Optional() private readonly rewards?: PurchaseRewardService,
  ) {}

  async now(tx: Prisma.TransactionClient): Promise<Date> {
    const [row] = await tx.$queryRaw<
      { instant: Date }[]
    >`SELECT clock_timestamp() AS instant`;
    return row.instant;
  }

  prepare(command: Prepare) {
    const input = prepareSchema.parse(command);
    return withTransactionRetry(this.db, async (tx) => {
      const { userId, orderId, attemptId } = input;
      if (!(await lockLoyaltyProfile(tx, userId))) throw unavailable();
      const old = await tx.rewardSnapshot.findUnique({ where: { attemptId } });
      if (old) {
        if (
          old.userId !== userId ||
          old.orderId !== orderId ||
          old.sessionId !== input.sessionId ||
          old.cashMinor !== BigInt(input.cashMinor) ||
          old.currency !== input.currency ||
          old.eventType !== input.eventType ||
          old.pointsUsed !== input.pointsUsed ||
          old.gold !== input.gold
        )
          throw conflict();
        return view(old);
      }
      const fixedAt = await this.now(tx);
      await this.rewards?.refresh(tx, userId, fixedAt);
      const profile = await tx.loyaltyProfile.findUniqueOrThrow({
        where: { userId },
      });
      const facts = await tx.customerFactsProjection.findUnique({
        where: { userId },
      });
      if (
        !facts?.registeredAtUtc ||
        !facts.appliedRevision ||
        (await tx.customerFactReceipt.findFirst({
          where: { userId, state: 'PENDING' },
        }))
      )
        throw unavailable();
      if (
        input.gold &&
        !(await tx.goldUpgradeReservation.findFirst({
          where: { userId, orderId, releasedAt: null },
        }))
      )
        throw unavailable();

      await tx.rewardSnapshot.updateMany({
        where: {
          userId,
          releasedAt: null,
          startedAt: null,
          startDeadline: { lte: fixedAt },
        },
        data: { releasedAt: fixedAt },
      });
      if (
        await tx.rewardSnapshot.findFirst({
          where: { orderId, releasedAt: null },
        })
      )
        throw conflict();
      const birthdayDay = await this.birthday(tx, facts, fixedAt);
      const rateBps = rates[profile.tier];
      const cashMinor = BigInt(input.cashMinor);
      const promoBps = input.eventType === 'STANDARD' ? 10000 : 15000;
      const calculate = (multiplier: number) =>
        Math.min(
          200,
          Number(
            (cashMinor * BigInt(rateBps) * BigInt(multiplier)) / 10000000000n,
          ),
        );
      const normal = calculate(promoBps);
      let birthdayExtra = 0;
      let birthdayGift = false;
      if (birthdayDay) {
        const budget = await this.birthdayBudget(
          tx,
          userId,
          birthdayDay,
          fixedAt,
        );
        birthdayGift =
          cashMinor >= 15000n && budget.birthdayGiftStatus === 'available';
        birthdayExtra = Math.min(
          budget.birthdayRemaining,
          calculate(20000) - normal,
        );
      }
      return view(
        await tx.rewardSnapshot.create({
          data: {
            ...input,
            cashMinor,
            tier: profile.tier,
            policyVersion: 'D5-v1',
            rateBps,
            promoBps,
            birthdayEligible: !!birthdayDay,
            birthdayDay,
            birthdayGift,
            birthdayExtra,
            customerRevision: facts.appliedRevision,
            reward: normal + birthdayExtra,
            fixedAt,
            startDeadline: new Date(fixedAt.getTime() + 15 * 60000),
          },
        }),
      );
    });
  }

  transition(command: Transition) {
    const input = transitionSchema.parse(command);
    return withTransactionRetry(this.db, async (tx) => {
      if (!(await lockLoyaltyProfile(tx, input.userId))) throw unavailable();
      const row = await tx.rewardSnapshot.findUnique({
        where: { snapshotId: input.snapshotId },
      });
      if (
        !row ||
        row.orderId !== input.orderId ||
        row.attemptId !== input.attemptId ||
        row.userId !== input.userId
      )
        throw conflict();
      if (row.releasedAt) return view(row);
      const action = input.action;
      if (row.startedAt && action !== 'DECLINED' && action !== 'REFUNDED')
        return view(row);
      const now = await this.now(tx);
      if (action === 'EXPIRE' && now < row.startDeadline) return view(row);
      if (
        row.startedAt &&
        (await tx.purchaseCompositionFact.findUnique({
          where: { orderId: row.orderId },
        }))
      )
        throw conflict();
      const start = action === 'START' && now < row.startDeadline;
      if (
        start &&
        row.gold &&
        !(await tx.goldUpgradeReservation.findFirst({
          where: { userId: row.userId, orderId: row.orderId, releasedAt: null },
        }))
      )
        throw unavailable();
      return view(
        await tx.rewardSnapshot.update({
          where: { snapshotId: row.snapshotId },
          data: start ? { startedAt: now } : { releasedAt: now },
        }),
      );
    });
  }

  birthdayStatus(userId: string) {
    return withTransactionRetry(this.db, async (tx) => {
      const facts = await tx.customerFactsProjection.findUnique({
        where: { userId },
      });
      const inactive = (birthdayGiftStatus: string) => ({
        birthdayGiftStatus,
        birthdayRemaining: 0,
      });
      if (
        !facts?.appliedRevision ||
        (await tx.customerFactReceipt.findFirst({
          where: { userId, state: 'PENDING' },
          select: { userId: true },
        }))
      )
        return inactive('unknown');
      if (!facts.dateOfBirth) return inactive('missing_date');
      const now = await this.now(tx);
      try {
        const day = await this.birthday(tx, facts, now);
        return day
          ? this.birthdayBudget(tx, userId, day, now)
          : inactive('ineligible');
      } catch (error) {
        if (error instanceof RpcException) return inactive('unknown');
        throw error;
      }
    });
  }

  private async birthdayBudget(
    tx: Prisma.TransactionClient,
    userId: string,
    day: string,
    now: Date,
  ) {
    // A corrected birth date cannot open another budget in the same year.
    const year = day.slice(0, 4);
    const totals = await tx.rewardSnapshot.groupBy({
      by: ['birthdayGift'],
      where: {
        userId,
        birthdayDay: { startsWith: year },
        releasedAt: null,
        OR: [{ startedAt: { not: null } }, { startDeadline: { gt: now } }],
      },
      _sum: { birthdayExtra: true },
    });
    const issued = await tx.userBonusGrant.findFirst({
      where: {
        userId,
        grantYear: Number(year),
        type: { in: ['BIRTHDAY', 'BIRTHDAY_GIFT'] },
      },
      select: { id: true },
    });
    const used = totals.reduce(
      (sum, row) => sum + (row._sum.birthdayExtra ?? 0),
      0,
    );
    return {
      birthdayRemaining: 100 - used,
      birthdayGiftStatus: issued
        ? 'issued'
        : totals.some((row) => row.birthdayGift)
          ? 'reserved'
          : 'available',
    };
  }

  private async birthday(
    tx: Prisma.TransactionClient,
    facts: Prisma.CustomerFactsProjectionGetPayload<object>,
    now: Date,
  ) {
    const dob = facts.dateOfBirth;
    if (!dob) return null;
    const [dates] = await tx.$queryRaw<
      { day: string; midnight: Date; cutoff: Date }[]
    >`
      SELECT to_char(d,'YYYY-MM-DD') AS day,
        d::timestamp AT TIME ZONE 'Europe/Kyiv' AS midnight,
        (d-30)::timestamp AT TIME ZONE 'Europe/Kyiv' AS cutoff
      FROM (SELECT (${now}::timestamptz AT TIME ZONE 'Europe/Kyiv')::date AS d) local_day`;
    const year = Number(dates.day.slice(0, 4));
    const anniversary = new Date(
      Date.UTC(year, dob.getUTCMonth(), dob.getUTCDate()),
    );
    if (anniversary.getUTCMonth() !== dob.getUTCMonth())
      anniversary.setUTCDate(0);
    if (anniversary.toISOString().slice(0, 10) !== dates.day) return null;
    if (!facts.dobFirstSetAtUtc || !facts.registeredAtUtc) throw unavailable();
    if (
      facts.dobFirstSetAtUtc > dates.cutoff ||
      facts.registeredAtUtc > dates.cutoff
    )
      return null;
    const [evidence] = await tx.$queryRaw<
      { valid: boolean; uncertain: boolean }[]
    >`
      SELECT coalesce(bool_or(p.paid_amount>0 AND c.completed_at_utc::timestamptz < ${dates.midnight}),false) AS valid,
      coalesce(bool_or(p.paid_amount IS NULL OR (p.paid_amount>0 AND c.event_id IS NULL)),false) AS uncertain
      FROM purchase_composition_facts p LEFT JOIN session_completion_facts c ON c.session_id=p.session_id
      WHERE p.user_id=${facts.userId}::uuid AND p.purchased_at<${dates.midnight}
      AND NOT EXISTS (SELECT 1 FROM refund_confirmed_facts r WHERE r.order_id=p.order_id
        AND r.user_id=p.user_id AND r.session_id=p.session_id AND r.purchase_id=p.event_id
        AND r.paid_amount=p.paid_amount AND (r.currency IS NULL OR r.currency='UAH')
        AND r.confirmed_at_utc<${dates.midnight})`;
    if (!evidence.valid && evidence.uncertain) throw unavailable();
    return evidence.valid ? dates.day : null;
  }
}
