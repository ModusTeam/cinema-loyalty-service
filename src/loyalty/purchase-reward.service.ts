import { OutboxEventType, AggregateType } from './enums/loyalty.enums';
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
        // Only an unissued birthday gift can become available again on refund.
        await tx.$executeRaw`
          UPDATE reward_snapshots s SET released_at=${at}
          FROM purchase_composition_facts p
          JOIN refund_confirmed_facts f ON f.order_id=p.order_id AND f.user_id=p.user_id
            AND f.session_id=p.session_id AND f.purchase_id=p.event_id AND f.paid_amount=p.paid_amount
          WHERE s.user_id=${userId}::uuid AND s.snapshot_id=p.snapshot_id AND p.user_id=s.user_id
            AND s.order_id=p.order_id AND s.session_id=p.session_id AND (f.currency IS NULL OR f.currency=s.currency)
            AND s.birthday_day IS NOT NULL AND s.released_at IS NULL
            AND NOT EXISTS (SELECT FROM reward_entitlements e WHERE e.order_id=p.order_id)`;
        for (;;) {
          const refunds = await tx.$queryRaw<{ entitlement: string }[]>`
        SELECT e.entitlement FROM reward_entitlements e
        LEFT JOIN points_transactions gift ON gift.id=e.source_id AND gift.type='EARN_BIRTHDAY'
        JOIN purchase_composition_facts p ON p.order_id=coalesce(e.order_id,gift.order_id) AND p.user_id=e.user_id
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
        const gifts = await tx.$queryRaw<{ orderId: string; year: number }[]>`
          SELECT q.order_id AS "orderId",left(s.birthday_day,4)::int AS year
          FROM qualifying_purchases q JOIN purchase_composition_facts p USING(user_id,order_id,session_id)
          JOIN reward_snapshots s ON s.snapshot_id=p.snapshot_id
          WHERE q.user_id=${userId}::uuid AND s.birthday_gift
          AND NOT EXISTS (SELECT FROM user_bonus_grants b WHERE b.user_id=q.user_id
            AND b.grant_year=left(s.birthday_day,4)::int AND b.type IN ('BIRTHDAY','BIRTHDAY_GIFT'))
          ORDER BY year`;
        for (const gift of gifts) {
          const pointsTransactionId = await this.grant(
            tx,
            userId,
            'BIRTHDAY:' + gift.year,
            25,
            at,
            gift.orderId,
          );
          await tx.userBonusGrant.create({
            data: {
              userId,
              type: 'BIRTHDAY_GIFT',
              grantYear: gift.year,
              points: 25,
              pointsTransactionId,
              grantedAt: at,
            },
          });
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
        await this.achievements(tx, userId, progress);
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
    const birthday = key.startsWith('BIRTHDAY:');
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
          type: birthday
            ? PointsTransactionType.EARN_BIRTHDAY
            : orderId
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
 VALUES (${userId}::uuid,${key},${birthday ? null : (orderId ?? null)}::uuid,${sourceId}::uuid,${amount})`;
    return sourceId;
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
      select: { tierExpiresAt: true, tier: true },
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
    const ranks = { BRONZE: 0, SILVER: 1, GOLD: 2 };
    if (ranks[tier] > ranks[profile.tier]) {
      await tx.outboxEvent.create({
        data: {
          type: OutboxEventType.TIER_UPGRADED,
          aggregateType: AggregateType.LOYALTY_PROFILE,
          aggregateId: userId,
          payload: { userId, oldTier: profile.tier, newTier: tier },
        },
      });
    }
    const manual = profile.tierExpiresAt;
    const tierExpiresAt =
      manual &&
      manual > at &&
      (stats.earned !== 2 || !stats.earnedExpiry || manual > stats.earnedExpiry)
        ? manual
        : stats.earnedExpiry;
    return { ...stats, tierExpiresAt };
  }

  private async achievements(tx: Tx, userId: string, stats: Progress) {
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
    if (!catalog.length) return;
    // Delivery may be late or out of order. Recompute threshold dates from surviving purchases.
    const dates = await tx.$queryRaw<{ metric: string; ranked: Date[] }[]>`
      WITH completed AS (
        SELECT q.session_id,q.order_id,q.vip_ticket_count,q.ticket_count,s.completed_at_utc::timestamptz AS ended
        FROM qualifying_purchases q JOIN session_completion_facts s USING(session_id)
        WHERE q.user_id=${userId}::uuid AND s.revision=1
      ), events AS (
        SELECT DISTINCT 'VISITS' AS metric,session_id AS id,ended FROM completed
        UNION ALL SELECT DISTINCT 'VIP',session_id,ended FROM completed WHERE vip_ticket_count>0
        UNION ALL SELECT 'BULK',order_id,ended FROM completed WHERE ticket_count>=4
      )
      SELECT metric,(array_agg(ended ORDER BY ended,id))[1:50] AS ranked FROM events GROUP BY metric`;
    const timeline = new Map(dates.map((row) => [row.metric, row.ranked]));
    const stored = await tx.userAchievement.findMany({
      where: { userId, achievementId: { in: catalog.map((item) => item.id) } },
    });
    const previous = new Map(stored.map((row) => [row.achievementId, row]));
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
      const unlockedAt = timeline.get(metric)?.[target - 1] ?? null;
      if (isUnlocked !== Boolean(unlockedAt))
        throw new Error('Achievement chronology mismatch');
      const prior = previous.get(item.id);
      if (
        prior &&
        prior.current === current &&
        prior.target === target &&
        prior.isUnlocked === isUnlocked &&
        prior.unlockedAt?.getTime() === unlockedAt?.getTime()
      )
        continue;
      const data = { current, target, isUnlocked, unlockedAt };
      await tx.userAchievement.upsert({
        where: { userId_achievementId: { userId, achievementId: item.id } },
        create: {
          userId,
          achievementId: item.id,
          ...data,
        },
        update: data,
      });
    }
  }
}
