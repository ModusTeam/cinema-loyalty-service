import 'reflect-metadata';
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFile } from 'node:fs/promises';
import { ConsoleLogger, Module } from '@nestjs/common';
import { getQueueToken } from '@nestjs/bullmq';
import { ConfigModule } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { z } from 'zod';
import { demoFactsConfig } from '../config/app.config';
import { AchievementsService } from '../achievements/achievements.service';
import { ACHIEVEMENTS_QUEUE } from '../achievements/constants/achievements.constants';
import { seedDemoAchievements } from './demo-achievements';
import { AchievementMapper } from '../achievements/mappers/achievement.mapper';
import { PrismaService } from '../prisma/prisma.service';
import { withTransactionRetry } from '../prisma/profile-transaction';
import { CustomerFactsService } from '../loyalty/customer-facts.service';
import { SessionCompletionService } from '../loyalty/session-completion.service';
import { LoyaltyService } from '../loyalty/loyalty.service';
import { LoyaltyCalculatorService } from '../loyalty/loyalty-calculator.service';
import { PurchaseRewardService } from '../loyalty/purchase-reward.service';
import { RefundFactsService } from '../loyalty/refund-facts.service';
import { RewardSnapshotService } from '../loyalty/reward-snapshot.service';
import {
  SourceAccounting,
  refundCheckoutPoints,
} from '../loyalty/points-allocation';
import { EventType } from '../loyalty/enums/event-type.enum';
import { parseCustomerFact } from '../loyalty/dto/customer-facts-changed.dto';
import { parseSessionCompleted } from '../loyalty/dto/session-completed.dto';

const clock = new AsyncLocalStorage<Date>();
function replayTime(): Promise<Date> {
  const time = clock.getStore();
  if (!time) throw new Error('Missing replay time');
  return Promise.resolve(time);
}
class ReplaySources extends SourceAccounting {
  override decisionTime = replayTime;
}
class ReplaySnapshots extends RewardSnapshotService {
  override now = replayTime;
}
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      ignoreEnvFile: true,
      skipProcessEnv: true,
      load: [demoFactsConfig],
    }),
  ],
  providers: [
    PrismaService,
    LoyaltyService,
    EventEmitter2,
    LoyaltyCalculatorService,
    AchievementMapper,
    AchievementsService,
    { provide: getQueueToken(ACHIEVEMENTS_QUEUE), useValue: {} },
    PurchaseRewardService,
    RefundFactsService,
    { provide: SourceAccounting, useClass: ReplaySources },
    { provide: RewardSnapshotService, useClass: ReplaySnapshots },
    {
      provide: CustomerFactsService,
      useFactory: (db: PrismaService) => new CustomerFactsService(db),
      inject: [PrismaService],
    },
    {
      provide: SessionCompletionService,
      useFactory: (db: PrismaService) => new SessionCompletionService(db),
      inject: [PrismaService],
    },
  ],
})
class ReplayModule {}

const orderSchema = z
  .object({
    key: z.string(),
    category: z.enum([
      'cancelled_before_payment',
      'expired',
      'failed',
      'paid_completed',
      'paid_future',
      'payment_processing',
      'payment_unknown',
      'pending',
      'refunded',
    ]),
    orderId: z.uuid(),
    userId: z.uuid(),
    sessionId: z.uuid(),
    attemptId: z.uuid().nullable(),
    bookingTimeUtc: z.iso.datetime(),
    sessionEndUtc: z.iso.datetime(),
    eventType: z.enum(EventType),
    ticketCount: z.int().min(1).max(10),
    vipTicketCount: z.int().nonnegative(),
    cashPaid: z.number().positive(),
    pointsUsed: z.int().nonnegative(),
    goldApplied: z.boolean(),
    debitKey: z.uuid().nullable(),
    refundKey: z.uuid().nullable(),
    refunded: z.boolean(),
    refundAtUtc: z.iso.datetime().nullable(),
    refundOperationId: z.uuid().nullable(),
  })
  .refine(
    (o) =>
      o.vipTicketCount <= o.ticketCount &&
      o.pointsUsed > 0 === !!o.debitKey &&
      (o.refunded && o.pointsUsed > 0) === !!o.refundKey &&
      o.refunded === (o.category === 'refunded') &&
      o.refunded === !!o.refundOperationId &&
      o.refunded === !!o.refundAtUtc &&
      (o.pointsUsed === 0 ||
        (o.pointsUsed >= 25 && o.pointsUsed <= o.cashPaid)) &&
      (!o.refundAtUtc ||
        Date.parse(o.refundAtUtc) >= Date.parse(o.bookingTimeUtc) + 60000),
    'Invalid checkout evidence',
  );
const schema = z.object({
  referenceTimeUtc: z.iso.datetime(),
  customerEvents: z.array(z.unknown()).length(180),
  completedSessions: z
    .array(
      z.object({
        sessionId: z.uuid(),
        eventId: z.uuid(),
        completedAtUtc: z.string(),
      }),
    )
    .length(700),
  orders: z.array(orderSchema).length(2000),
  history: z.array(orderSchema).min(1),
  historySessions: z.array(
    z.object({
      sessionId: z.uuid(),
      eventId: z.uuid(),
      completedAtUtc: z.iso.datetime(),
    }),
  ),
});
const logger = new ConsoleLogger('DemoReplay');

export async function replayDemo(args: string[]) {
  const [flag, file, ...other] = args;
  if (flag !== '--facts' || !file || other.length)
    throw new Error('Expected --facts');
  const target = new URL(demoFactsConfig().DATABASE_URL);
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(target.hostname) ||
    !/^\/loyalty_demo_test\d*$/.test(target.pathname) ||
    target.search
  )
    throw new Error('Isolated local demo database required');
  const data = schema.parse(JSON.parse(await readFile(file, 'utf8')));
  const events = data.customerEvents.map(parseCustomerFact);
  const users = [
    ...new Set(
      events.filter((e) => e.kind === 'Registered').map((e) => e.userId),
    ),
  ];
  const allOrders = [...data.history, ...data.orders];
  const historyIds = new Set(data.historySessions.map((s) => s.sessionId));
  const firstBooking = Math.min(
    ...data.orders.map((o) => Date.parse(o.bookingTimeUtc)),
  );
  if (
    historyIds.size !== data.history.length ||
    data.history.some(
      (o) =>
        !historyIds.has(o.sessionId) ||
        !o.attemptId ||
        Date.parse(o.sessionEndUtc) >= firstBooking ||
        !['refunded', 'paid_completed'].includes(o.category),
    )
  )
    throw new Error('Invalid historical checkout');
  const sessions = [...data.historySessions, ...data.completedSessions].map(
    (s) => parseSessionCompleted({ ...s, schemaVersion: 1, revision: 1 }),
  );
  if (
    users.length !== 100 ||
    new Set(data.orders.flatMap((o) => (o.attemptId ? [o.attemptId] : [])))
      .size !== 1430 ||
    new Set(allOrders.map((o) => o.orderId)).size !== allOrders.length ||
    allOrders.some((o) => !users.includes(o.userId))
  )
    throw new Error('Invalid identities');
  const app = await NestFactory.createApplicationContext(ReplayModule, {
    logger: false,
    abortOnError: false,
  });
  try {
    const db = app.get(PrismaService);
    await seedDemoAchievements(db);
    const sources = app.get(SourceAccounting);
    const snapshots = app.get(RewardSnapshotService);
    const loyalty = app.get(LoyaltyService);
    const refunds = app.get(RefundFactsService);
    const rewards = app.get(PurchaseRewardService);
    for (const event of events)
      await app.get(CustomerFactsService).ingest(event);
    for (const session of sessions)
      await app.get(SessionCompletionService).ingest(session);
    const reference = new Date(data.referenceTimeUtc);
    async function replayUser(userId: string) {
      const operations: { at: Date; key: string; run: () => Promise<void> }[] =
        [];
      for (const o of allOrders.filter(
        (o) => o.userId === userId && o.attemptId && o.category !== 'failed',
      )) {
        const attemptId = o.attemptId;
        if (!attemptId) throw new Error('missing attempt');
        const at = new Date(Date.parse(o.bookingTimeUtc) + 60000);
        const input = {
          userId,
          orderId: o.orderId,
          attemptId,
          sessionId: o.sessionId,
          eventType: o.eventType,
          gold: o.goldApplied,
          pointsUsed: o.pointsUsed,
          cashMinor: String(Math.round(o.cashPaid * 100)),
          currency: 'UAH' as const,
        };
        let rewardSnapshotId: string;
        operations.push({
          at,
          key: o.key,
          run: async () => {
            if (o.goldApplied) {
              const gold = await loyalty.useGoldUpgrade(userId, o.orderId);
              if (!gold.success) throw new Error('Gold reservation failed');
            }
            if (o.pointsUsed) {
              if (!o.debitKey) throw new Error('Missing debit key');
              const debit = await loyalty.deductPoints(
                userId,
                o.pointsUsed,
                o.orderId,
                o.debitKey,
              );
              if (!debit.success) throw new Error('Unfunded debit');
            }
            const snapshot = await snapshots.prepare(input);
            rewardSnapshotId = snapshot.snapshotId;
            await snapshots.transition({
              ...input,
              snapshotId: rewardSnapshotId,
              action: 'START',
            });
          },
        });
        if (
          o.category === 'paid_completed' ||
          o.category === 'paid_future' ||
          o.refunded
        ) {
          // Replay delayed events for future sessions at the cut. Deliver refunds before
          // their purchase for S7. In S10 a later refund reverses an earned reward.
          const delivery =
            o.category === 'paid_completed' || historyIds.has(o.sessionId)
              ? new Date(o.sessionEndUtc)
              : reference;
          operations.push({
            at: delivery,
            key: o.key,
            run: async () => {
              const total = o.cashPaid + o.pointsUsed;
              await loyalty.processTicketPurchase({
                schemaVersion: 2,
                eventId: o.orderId,
                userId,
                orderId: o.orderId,
                sessionId: o.sessionId,
                ticketCount: o.ticketCount,
                vipTicketCount: o.vipTicketCount,
                pointsUsed: o.pointsUsed,
                paidAmount: o.cashPaid,
                totalAmount: total,
                ticketAmount: total,
                foodAmount: 0,
                eventType: o.eventType,
                purchasedAt: at.toISOString(),
                rewardSnapshotId,
              });
            },
          });
        }
        if (o.refunded) {
          if (!o.refundAtUtc || !o.refundOperationId)
            throw new Error('Missing refund evidence');
          const confirmedAtUtc = o.refundAtUtc;
          const refundOperationId = o.refundOperationId;
          operations.push({
            at: new Date(confirmedAtUtc),
            key: o.key,
            run: async () => {
              if (o.pointsUsed) {
                const idempotencyKey = o.refundKey;
                if (!idempotencyKey) throw new Error('Missing refund key');
                const refund = await withTransactionRetry(
                  db,
                  (tx) =>
                    refundCheckoutPoints(
                      tx,
                      {
                        userId,
                        orderId: o.orderId,
                        amount: o.pointsUsed,
                        idempotencyKey,
                      },
                      sources,
                    ),
                  sources.transactionOptions,
                );
                if (!refund.success) throw new Error('Refund failed');
              }
              await refunds.ingest({
                schemaVersion: 1,
                eventId: refundOperationId,
                refundOperationId,
                orderId: o.orderId,
                purchaseId: o.orderId,
                userId,
                sessionId: o.sessionId,
                paidAmount: o.cashPaid,
                currency: 'UAH',
                confirmedAtUtc,
              });
            },
          });
        }
      }
      // Redelivery must not settle an existing source before its issue date.
      const latest = await db.pointSource.aggregate({
        where: { userId },
        _max: { issuedAt: true },
      });
      const watermark = latest._max.issuedAt;
      if (watermark && watermark > reference)
        throw new Error('Newer economy detected');
      if (watermark) {
        // Never turn a missing historical command into a new debit funded by later earnings.
        const earlier = allOrders.filter(
          (o) =>
            o.userId === userId &&
            o.attemptId &&
            o.category !== 'failed' &&
            Date.parse(o.bookingTimeUtc) + 60000 < watermark.getTime(),
        );
        const requiredKeys = earlier.flatMap((o) => [
          ...(o.debitKey ? [o.debitKey] : []),
          ...(o.refundKey &&
          o.refundAtUtc &&
          Date.parse(o.refundAtUtc) < watermark.getTime()
            ? [o.refundKey]
            : []),
        ]);
        const snapshotsCount = await db.rewardSnapshot.count({
          where: {
            userId,
            orderId: { in: earlier.map((o) => o.orderId) },
            startedAt: { not: null },
          },
        });
        const commandCount = await db.processedEvent.count({
          where: { userId, eventId: { in: requiredKeys } },
        });
        const goldOrders = earlier
          .filter((o) => o.goldApplied)
          .map((o) => o.orderId);
        const goldCount = await db.goldUpgradeReservation.count({
          where: { userId, orderId: { in: goldOrders } },
        });
        if (
          snapshotsCount !== earlier.length ||
          commandCount !== requiredKeys.length ||
          goldCount !== goldOrders.length
        )
          throw new Error('Incomplete historical checkout evidence');
      }
      for (const step of operations.sort(
        (a, b) => a.at.getTime() - b.at.getTime(),
      )) {
        if (step.at > reference) throw new Error('Future operation');
        try {
          await clock.run(
            watermark && watermark > step.at ? watermark : step.at,
            step.run,
          );
        } catch (error) {
          logger.error({
            order: step.key,
            reason: error instanceof Error ? error.name : 'failure',
          });
          throw error;
        }
      }
      // Reproduce expiry runs at the source deadlines. One late sweep would order
      // multiple overdue credits by local UUID and change intermediate balances.
      const overdue = await db.$queryRaw<{ deadline: Date }[]>`
        SELECT deadline FROM (
          SELECT original_expires_at AS deadline FROM point_sources
          WHERE user_id=${userId}::uuid AND remaining>extended_remaining
          UNION
          SELECT e.expires_at FROM point_sources s JOIN point_source_extensions e USING(user_id,source_id)
          WHERE s.user_id=${userId}::uuid AND s.extended_remaining>0
        ) active WHERE deadline<${reference} ORDER BY deadline`;
      for (const { deadline } of overdue) {
        await clock.run(deadline, () => rewards.reconcile(userId));
      }
      await clock.run(reference, () => rewards.reconcile(userId));
    }
    for (let i = 0; i < users.length; i += 6) {
      const result = await Promise.allSettled(
        users.slice(i, i + 6).map(replayUser),
      );
      for (const item of result)
        if (item.status === 'rejected') throw item.reason;
    }
    logger.log({
      profiles: users.length,
      purchases: await db.purchaseCompositionFact.count(),
      debits: await db.checkoutDebit.count(),
      refunds: await db.checkoutDebit.count({
        where: { refundId: { not: null } },
      }),
      gold: await db.goldUpgradeReservation.count(),
    });
  } finally {
    await app.close();
  }
}
if (require.main === module)
  void replayDemo(process.argv.slice(2)).catch((error) => {
    logger.error(error instanceof Error ? error.name : 'Replay failed');
    process.exitCode = 1;
  });
