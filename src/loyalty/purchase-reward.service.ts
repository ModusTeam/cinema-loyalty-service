import { Injectable } from '@nestjs/common';
import { Prisma, Tier } from 'src/generated/prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  lockLoyaltyProfile,
  withTransactionRetry,
} from 'src/prisma/profile-transaction';
import { SourceAccounting } from './points-allocation';
import { PointsTransactionType } from './events/points-transaction-type.enum';

type Tx = Prisma.TransactionClient;
type Progress = {
  visits: number;
  vip: number;
  bulk: number;
  yearVisits: number;
  yearPoints: number;
  earned: number;
  earnedExpiry: Date | null;
};

const milestones = [
  { code: 'VISITS_12', target: 12, points: 25 },
  { code: 'VISITS_24', target: 24, points: 50 },
];

// Only registered in the target economy. Delivery retries re-read committed facts.
@Injectable()
export class PurchaseRewardService {
  constructor(
    private readonly db: PrismaService,
    private readonly sources: SourceAccounting,
  ) {}

  async session(sessionId: string) {
    let cursor: string | undefined;
    for (;;) {
      const users: { userId: string }[] = await this.db.$queryRaw`
 SELECT DISTINCT user_id AS "userId" FROM purchase_composition_facts
 WHERE session_id=${sessionId}::uuid AND snapshot_id IS NOT NULL
 ${cursor ? Prisma.sql`AND user_id>${cursor}::uuid` : Prisma.empty}
 ORDER BY user_id LIMIT 100`;
      for (const user of users) await this.reconcile(user.userId);
      if (users.length < 100) return;
      cursor = users[users.length - 1].userId;
    }
  }

  async reconcile(userId: string) {
    await withTransactionRetry(
      this.db,
      async (tx) => {
        await lockLoyaltyProfile(tx, userId, true);
        const at = await this.sources.settle(tx, userId);
        const customer = await tx.customerFactsProjection.findUnique({
          where: { userId },
        });
        // The view requires the snapshot's revision. Later DOB gaps cannot block refunds.
        if (!customer?.registeredAtUtc || !customer.appliedRevision) return;
        for (;;) {
          const refunds = await tx.$queryRaw<{ entitlement: string }[]>`
        SELECT e.entitlement FROM reward_entitlements e JOIN purchase_composition_facts p USING(order_id,user_id)
        JOIN refund_confirmed_facts f ON f.order_id=p.order_id AND f.user_id=p.user_id AND f.session_id=p.session_id
          AND f.purchase_id=p.event_id AND f.paid_amount=p.paid_amount AND (f.currency IS NULL OR f.currency='UAH')
        WHERE e.user_id=${userId}::uuid AND e.revoked_at IS NULL
        ORDER BY e.entitlement LIMIT 100`;
          for (const item of refunds)
            await this.sources.revoke(tx, userId, item.entitlement, at);
          if (refunds.length < 100) break;
        }
        for (;;) {
          const orders = await tx.$queryRaw<
            { orderId: string; reward: number }[]
          >`
 SELECT q.order_id AS "orderId",q.reward FROM qualifying_purchases q
 WHERE q.user_id=${userId}::uuid AND NOT EXISTS
 (SELECT FROM reward_entitlements e WHERE e.order_id=q.order_id)
 ORDER BY q.order_id LIMIT 100`;
          for (const row of orders)
            await this.grant(
              tx,
              userId,
              row.orderId,
              row.reward,
              at,
              row.orderId,
            );
          if (orders.length < 100) break;
        }
        const progress = await this.refresh(tx, userId, at);
        for (const milestone of milestones) {
          if (progress.visits < milestone.target) {
            await this.sources.revoke(tx, userId, milestone.code, at);
            continue;
          }
          const [existing] = await tx.$queryRaw<
            { amount: number }[]
          >`SELECT amount FROM reward_entitlements WHERE user_id=${userId}::uuid AND entitlement=${milestone.code}`;
          if (!existing)
            await this.grant(tx, userId, milestone.code, milestone.points, at);
          else await this.sources.reinstate(tx, userId, milestone.code, at);
        }
        await this.achievements(tx, userId, progress, at);
      },
      this.sources.transactionOptions,
    );
  }

  private async grant(
    tx: Tx,
    userId: string,
    key: string,
    amount: number,
    at: Date,
    orderId?: string,
  ) {
    let sourceId: string | null = null;
    if (amount > 0) {
      const profile = await tx.loyaltyProfile.update({
        where: { userId },
        data: {
          balance: { increment: amount },
          lifetimePoints: { increment: amount },
        },
      });
      const credit = await tx.pointsTransaction.create({
        data: {
          userId,
          orderId,
          points: amount,
          balanceAfter: profile.balance,
          type: orderId
            ? PointsTransactionType.EARN_TICKET
            : PointsTransactionType.EARN_ACHIEVEMENT,
          description: key,
          createdAt: at,
        },
      });
      await this.sources.record(tx, credit, at);
      sourceId = credit.id;
    }
    await tx.$executeRaw`INSERT INTO reward_entitlements(user_id,entitlement,order_id,source_id,amount)
 VALUES (${userId}::uuid,${key},${orderId ?? null}::uuid,${sourceId}::uuid,${amount})`;
  }

  async refreshProfile(userId: string) {
    return withTransactionRetry(this.db, async (tx) => {
      if (await lockLoyaltyProfile(tx, userId))
        return this.refresh(tx, userId, new Date());
    });
  }

  async refresh(tx: Tx, userId: string, at: Date) {
    const [stats] = await tx.$queryRaw<Progress[]>`
 WITH current_period AS (SELECT (registered_at_utc AT TIME ZONE 'Europe/Kyiv')::date AS origin,qualification_year(registered_at_utc,${at}::timestamptz) AS y
 FROM customer_facts_projections WHERE user_id=${userId}::uuid)
 SELECT coalesce(sum(visits),0)::int AS visits,coalesce(sum(vip),0)::int AS vip,coalesce(sum(bulk),0)::int AS bulk,
 coalesce(max(visits) FILTER(WHERE period=y),0) AS "yearVisits",
 coalesce(max(points) FILTER(WHERE period=y),0) AS "yearPoints",
 coalesce(max(earned) FILTER(WHERE period IN (y,y-1)),0) AS earned,
 (array_agg((origin + make_interval(years => period+2-extract(year FROM origin)::int)) AT TIME ZONE 'Europe/Kyiv'
 ORDER BY earned DESC,period DESC) FILTER(WHERE earned>0 AND period IN (y,y-1)))[1] AS "earnedExpiry"
 FROM qualification_periods CROSS JOIN current_period WHERE user_id=${userId}::uuid`;
    const profile = await tx.loyaltyProfile.findUniqueOrThrow({
      where: { userId },
      select: { tierExpiresAt: true },
    });
    const tier =
      (profile.tierExpiresAt && profile.tierExpiresAt > at) ||
      stats.earned === 2
        ? Tier.GOLD
        : stats.earned === 1
          ? Tier.SILVER
          : Tier.BRONZE;
    await tx.loyaltyProfile.update({
      where: { userId },
      data: {
        yearVisits: stats.yearVisits,
        yearPoints: stats.yearPoints,
        tier,
      },
    });
    const manual = profile.tierExpiresAt;
    const tierExpiresAt =
      manual &&
      manual > at &&
      (stats.earned !== 2 || !stats.earnedExpiry || manual > stats.earnedExpiry)
        ? manual
        : stats.earnedExpiry;
    return { ...stats, tierExpiresAt };
  }

  private async achievements(
    tx: Tx,
    userId: string,
    stats: Progress,
    at: Date,
  ) {
    const catalog = await tx.achievement.findMany({
      where: {
        isActive: true,
        code: {
          in: [
            'VISITS_1',
            'VISITS_3',
            'VISITS_5',
            'VISITS_12',
            'VISITS_24',
            'VISITS_50',
            'VIP_1',
            'VIP_5',
            'VIP_10',
            'BULK_1',
            'BULK_3',
            'BULK_5',
          ],
        },
      },
      select: { id: true, code: true },
    });
    for (const item of catalog) {
      const [metric, count] = item.code.split('_');
      const target = Number(count);
      const current = Math.min(
        target,
        metric === 'VIP'
          ? stats.vip
          : metric === 'BULK'
            ? stats.bulk
            : stats.visits,
      );
      const isUnlocked = current >= target;
      const data = { current, target, isUnlocked };
      await tx.userAchievement.upsert({
        where: { userId_achievementId: { userId, achievementId: item.id } },
        create: {
          userId,
          achievementId: item.id,
          ...data,
          unlockedAt: isUnlocked ? at : null,
        },
        update: { ...data, ...(!isUnlocked ? { unlockedAt: null } : {}) },
      });
      if (isUnlocked)
        await tx.userAchievement.updateMany({
          where: { userId, achievementId: item.id, unlockedAt: null },
          data: { unlockedAt: at },
        });
    }
  }
}
