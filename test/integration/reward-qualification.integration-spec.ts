import { seedDemoAchievements } from 'src/tools/demo-achievements';
import { CustomerFactsService } from 'src/loyalty/customer-facts.service';
import { RefundFactsService } from 'src/loyalty/refund-facts.service';
import { AdminLoyaltyService } from 'src/loyalty/admin-loyalty.service';
import { PurchaseRewardService } from 'src/loyalty/purchase-reward.service';
import { LoyaltyExpirationService } from 'src/loyalty/loyalty-expiration.service';
import { AchievementsProcessor } from 'src/achievements/processors/achievements.processor';
import { AchievementAction } from 'src/achievements/enums/achievement-action.enum';
import { INJECTION_TOKENS } from 'src/loyalty/constants/loyalty.constants';
import { beforeAll, beforeEach, afterAll, it, expect } from '@jest/globals';
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { randomUUID } from 'node:crypto';
import { PrismaService } from 'src/prisma/prisma.service';
import { AchievementsService } from 'src/achievements/achievements.service';
import { LoyaltyService } from 'src/loyalty/loyalty.service';
import { LoyaltyCalculatorService } from 'src/loyalty/loyalty-calculator.service';
import { SessionCompletionService } from 'src/loyalty/session-completion.service';
import { RewardSnapshotService } from 'src/loyalty/reward-snapshot.service';
import { SourceAccounting } from 'src/loyalty/points-allocation';
import { EventType } from 'src/loyalty/enums/event-type.enum';

let db: PrismaService;
let app: TestingModule;
let userId: string;
let sessionId: string;
const registeredAtUtc = new Date('2024-02-29T10:00:00Z');
const time = new Date('2025-02-26T10:00:00Z');
beforeAll(async () => {
  const url = new URL(process.env.INTEGRATION_DATABASE_URL ?? '');
  if (
    url.hostname !== '127.0.0.1' ||
    url.pathname !== '/loyalty_integration' ||
    url.username !== 'loyalty_test'
  )
    throw new Error('Disposable DB only');
  db = new PrismaService(new ConfigService({ DATABASE_URL: url.href }));
  app = await Test.createTestingModule({
    providers: [
      CustomerFactsService,
      RefundFactsService,
      AdminLoyaltyService,
      PurchaseRewardService,
      SourceAccounting,
      LoyaltyExpirationService,
      AchievementsProcessor,
      SessionCompletionService,
      LoyaltyService,
      LoyaltyCalculatorService,
      RewardSnapshotService,
      { provide: PrismaService, useValue: db },
      { provide: INJECTION_TOKENS.RABBITMQ_LOYALTY_CLIENT, useValue: {} },
      {
        provide: AchievementsService,
        useValue: { saveDispatchIntents: () => Promise.resolve() },
      },
      { provide: EventEmitter2, useValue: new EventEmitter2() },
    ],
  }).compile();
  app.get(RewardSnapshotService).now = () => Promise.resolve(time);
});
afterAll(async () => {
  await app.close();
  await db.$disconnect();
});
beforeEach(async () => {
  userId = randomUUID();
  sessionId = randomUUID();
  await db.loyaltyProfile.create({ data: { userId } });
  await db.customerFactsProjection.create({
    data: {
      userId,
      registeredAtUtc,
      appliedRevision: 1,
      sourceEventId: randomUUID(),
      occurredAtUtc: time,
      lastAppliedAt: time,
    },
  });
});
async function purchase(
  ticketCount = 4,
  vipTicketCount = 1,
  pointsUsed = 0,
  cash = 200,
  eventType = EventType.STANDARD,
  orderId: string = randomUUID(),
  gold = false,
  purchasedAt = time,
) {
  const request = {
    userId,
    sessionId,
    attemptId: randomUUID(),
    orderId,
    pointsUsed,
    eventType,
    cashMinor: String(cash * 100),
    currency: 'UAH',
    gold,
  };
  const service = app.get(RewardSnapshotService);
  const snapshot = await service.prepare(request);
  await service.transition({
    ...request,
    snapshotId: snapshot.snapshotId,
    action: 'START',
  });
  return {
    schemaVersion: 2,
    eventId: randomUUID(),
    userId,
    orderId: request.orderId,
    sessionId,
    ticketCount,
    vipTicketCount,
    pointsUsed,
    paidAmount: cash,
    totalAmount: cash + pointsUsed,
    ticketAmount: cash + pointsUsed,
    foodAmount: 0,
    eventType,
    purchasedAt: purchasedAt.toISOString(),
    rewardSnapshotId: snapshot.snapshotId,
  };
}
function completion(completedAtUtc = '2025-02-27T22:00:00.000000Z') {
  const fact = {
    sessionId,
    eventId: randomUUID(),
    schemaVersion: 1,
    revision: 1,
    completedAtUtc,
  };
  return () => app.get(SessionCompletionService).ingest(fact);
}
const send = (p: Awaited<ReturnType<typeof purchase>>) =>
  app.get(LoyaltyService).processTicketPurchase(p);
const profile = () =>
  db.loyaltyProfile.findUniqueOrThrow({ where: { userId } });
it('waits for completion and applies a frozen purchase once', async () => {
  const p = await purchase();
  const finish = completion();
  await send(p);
  expect(await profile()).toMatchObject({ balance: 0, yearVisits: 0 });
  await Promise.all([finish(), finish(), send(p)]);
  expect(await profile()).toMatchObject({ balance: 6, lifetimePoints: 6 });
  expect(await db.pointSource.count({ where: { userId } })).toBe(1);
});
it('counts only the cash part of mixed payment after early completion', async () => {
  const p = await purchase(3, 0, 25);
  await completion()();
  await send(p);
  expect(await profile()).toMatchObject({ balance: 6, lifetimePoints: 6 });
});
it.each([
  [11, 2900, 0, 1],
  [23, 6500, 1, 2],
  [8, 3500, 0, 1],
  [16, 7100, 1, 2],
])(
  'S9 qualifies after %i visits and %i UAH',
  async (visits, total, before, after) => {
    for (let i = 0; i < visits; i++) {
      sessionId = randomUUID();
      const amount = Math.floor(total / visits) + (i < total % visits ? 1 : 0);
      await send(await purchase(1, 0, 0, amount));
      await completion()();
    }
    expect(await metrics()).toMatchObject([{ visits, earned: before }]);
    sessionId = randomUUID();
    await send(await purchase(1, 0, 0, 100));
    await completion()();
    expect(await metrics()).toMatchObject([
      { visits: visits + 1, earned: after },
    ]);
  },
  60000,
);
it('S10 reverses 80 after spending 50 and repays only the outstanding debt', async () => {
  const paid = await purchase(8, 0, 0, 2670);
  await completion()();
  await send(paid);
  expect((await profile()).balance).toBe(80);
  const debit = await app
    .get(LoyaltyService)
    .deductPoints(userId, 50, randomUUID(), randomUUID());
  expect(debit.success).toBe(true);
  expect((await profile()).balance).toBe(30);
  await refund(paid)();
  expect((await profile()).balance).toBe(0);
  const debt = await db.pointDebt.findFirstOrThrow({ where: { userId } });
  expect(debt.amount - debt.settled).toBe(50);
  for (const [cash, left, balance] of [
    [670, 30, 0],
    [1000, 0, 0],
    [1340, 0, 40],
  ]) {
    sessionId = randomUUID();
    await completion()();
    const later = await purchase(5, 0, 0, cash);
    await send(later);
    await send(later);
    const row = await db.pointDebt.findUniqueOrThrow({
      where: { id: debt.id },
    });
    expect(row.amount - row.settled).toBe(left);
    expect((await profile()).balance).toBe(balance);
  }
});
it('S10 keeps administrative reasons private and applies each operation once', async () => {
  const admin = app.get(AdminLoyaltyService);
  for (const [reason, amount] of [
    ['technical', 25],
    ['gift', 50],
    ['correction', -5],
    ['revocation', -50],
  ] as const) {
    const key = randomUUID();
    for (let i = 0; i < 2; i++)
      await admin.modifyPointsGrpc(
        userId,
        'admin',
        amount,
        'internal-' + reason,
        key,
      );
  }
  const result = await app.get(LoyaltyService).getUserTransactions(userId);
  expect(result.totalCount).toBe(4);
  expect(JSON.stringify(result)).not.toContain('internal-');
  expect((await profile()).balance).toBe(20);
});

it('S9 mixed spends 600 then earns exactly 69 once on a premiere', async () => {
  const snapshots = app.get(RewardSnapshotService);
  const service = app.get(LoyaltyService);
  const current = new Date();
  const end = current.toISOString().replace('Z', '000Z');
  snapshots.now = () => Promise.resolve(current);
  try {
    for (const amount of [3600, 3600, 3480, 3480]) {
      sessionId = randomUUID();
      const paid = await purchase(
        10,
        2,
        0,
        amount,
        EventType.STANDARD,
        randomUUID(),
        false,
        current,
      );
      await send(paid);
      await completion(end)();
    }
    expect(await profile()).toMatchObject({ balance: 600, tier: 'GOLD' });
    sessionId = randomUUID();
    const orderId = randomUUID();
    expect((await service.useGoldUpgrade(userId, orderId)).success).toBe(true);
    expect(
      (await service.deductPoints(userId, 600, orderId, randomUUID())).success,
    ).toBe(true);
    expect((await profile()).balance).toBe(0);
    const paid = await purchase(
      4,
      2,
      600,
      930,
      EventType.PREMIERE,
      orderId,
      true,
      current,
    );
    await send(paid);
    expect((await profile()).balance).toBe(0);
    await completion(end)();
    await send(paid);
    expect((await profile()).balance).toBe(69);
    const page = await service.getUserTransactions(userId);
    expect(
      page.transactions.find((t) => t.orderId === orderId && t.points > 0),
    ).toMatchObject({
      category: 'EARN_PREMIERE',
      expiresAt: expect.stringContaining('T'),
    });
    expect(
      await db.$queryRaw`SELECT spending::int,vip,bulk FROM qualifying_visits WHERE user_id=${userId}::uuid AND session_id=${sessionId}::uuid`,
    ).toEqual([{ spending: 930, vip: true, bulk: 1 }]);
  } finally {
    snapshots.now = () => Promise.resolve(time);
  }
}, 30000);
async function metrics() {
  return db.$queryRaw<
    {
      period: number;
      visits: number;
      vip: number;
      bulk: number;
      earned: number;
    }[]
  >`SELECT period,visits,vip,bulk,earned FROM qualification_periods WHERE user_id=${userId}::uuid ORDER BY period`;
}
it('uses Kyiv midnight and restores Feb 29 without drift', async () => {
  for (const [instant, period] of [
    ['2025-02-27T21:59:59.999999Z', 2024],
    ['2025-02-27T22:00:00.000000Z', 2025],
    ['2025-03-28T10:00:00.000000Z', 2025],
    ['2028-02-28T21:59:59.999999Z', 2027],
    ['2028-02-28T22:00:00.000000Z', 2028],
  ]) {
    expect(
      await db.$queryRaw`SELECT qualification_year(${registeredAtUtc}::timestamptz,${instant}::timestamptz) AS period`,
    ).toEqual([{ period }]);
  }
});
it.each([
  [2, 2, 0],
  [3, 4, 1],
  [4, 4, 2],
  [5, 3, 1],
])('groups visits but not BULK tickets %i + %i', async (a, b, bulk) => {
  const first = await purchase(a, 1);
  const second = await purchase(b, 1, 25);
  await Promise.all([send(first), send(second), completion()()]);
  expect(await metrics()).toEqual([
    { period: 2025, visits: 1, vip: 1, bulk, earned: 0 },
  ]);
  sessionId = randomUUID();
  await send(await purchase(3, 0));
  await completion()();
  expect(await metrics()).toEqual([
    { period: 2025, visits: 2, vip: 1, bulk, earned: 0 },
  ]);
  expect((await profile()).balance).toBe(18);
});
it('rejoins a delayed registration after purchase and completion', async () => {
  const p = await purchase();
  await db.customerFactsProjection.update({
    where: { userId },
    data: {
      appliedRevision: 0,
      registeredAtUtc: null,
      sourceEventId: null,
      occurredAtUtc: null,
      lastAppliedAt: null,
    },
  });
  await send(p);
  await completion()();
  expect((await profile()).balance).toBe(0);
  await app.get(CustomerFactsService).ingest({
    schemaVersion: 1,
    userId,
    eventId: randomUUID(),
    revision: 1,
    kind: 'Registered',
    occurredAtUtc: registeredAtUtc.toISOString(),
    registeredAtUtc: registeredAtUtc.toISOString(),
    dateOfBirth: null,
    dobFirstSetAtUtc: null,
    previousDateOfBirth: null,
    correctionOperationId: null,
  });
  expect((await profile()).balance).toBe(6);
});
it('uses the original grant through next personal year only and refreshes before prepare', async () => {
  const p = await purchase(4, 1, 0, 7200);
  await send(p);
  await completion()();
  expect(await metrics()).toMatchObject([{ earned: 2 }]);
  const snapshots = app.get(RewardSnapshotService);
  try {
    for (const [date, tier] of [
      ['2027-02-27T21:59:59Z', 'GOLD'],
      ['2027-02-27T22:00:00Z', 'BRONZE'],
    ]) {
      snapshots.now = () => Promise.resolve(new Date(date));
      const reward = await snapshots.prepare({
        userId,
        orderId: randomUUID(),
        sessionId,
        attemptId: randomUUID(),
        eventType: 'SPECIAL',
        cashMinor: '20000',
        currency: 'UAH',
        pointsUsed: 0,
        gold: false,
      });
      expect(reward.tier).toBe(tier);
      expect(reward.reward).toBe(tier === 'GOLD' ? 15 : 9);
    }
  } finally {
    snapshots.now = () => Promise.resolve(time);
  }
});
it.each([
  [3600, 'SILVER'],
  [7200, 'GOLD'],
])(
  'rechecks previous-year rights after a %i UAH refund',
  async (cash, tier) => {
    const paid = await purchase(4, 1, 0, cash);
    await send(paid);
    await completion()();
    const at = new Date('2026-03-28T12:00:00Z');
    const refresh = () =>
      db.$transaction((tx) =>
        app.get(PurchaseRewardService).refresh(tx, userId, at),
      );
    await refresh();
    await refresh();
    expect(
      await db.outboxEvent.count({
        where: { aggregateId: userId, type: 'loyalty.tier_upgraded' },
      }),
    ).toBe(1);
    expect(await profile()).toMatchObject({
      tier,
      yearVisits: 0,
      yearPoints: 0,
    });
    await refund(paid, at.toISOString())();
    await refresh();
    expect(await metrics()).toEqual([]);
    expect(await profile()).toMatchObject({
      tier: 'BRONZE',
      yearVisits: 0,
      yearPoints: 0,
      lifetimePoints: 0,
    });
  },
);
function refund(
  p: Awaited<ReturnType<typeof purchase>>,
  confirmedAtUtc = '2025-03-01T10:00:00.000Z',
) {
  const fact = {
    schemaVersion: 1,
    eventId: randomUUID(),
    orderId: p.orderId,
    purchaseId: p.eventId,
    userId: p.userId,
    sessionId: p.sessionId,
    paidAmount: p.paidAmount,
    currency: 'UAH',
    confirmedAtUtc,
    refundOperationId: randomUUID(),
  };
  return () => app.get(RefundFactsService).ingest(fact);
}
it('never issues after an early confirmed refund', async () => {
  const p = await purchase();
  await refund(p)();
  await completion()();
  await send(p);
  expect(await metrics()).toEqual([]);
  expect((await profile()).balance).toBe(0);
});
it('reverses only the refunded VIP and BULK while preserving the other visit', async () => {
  const vip = await purchase();
  const ordinary = await purchase(2, 0);
  await completion()();
  await send(vip);
  await send(ordinary);
  const cancel = refund(vip);
  await Promise.all([cancel(), cancel()]);
  await send(vip);
  expect(await metrics()).toMatchObject([{ visits: 1, vip: 0, bulk: 0 }]);
  expect(await profile()).toMatchObject({ balance: 6, lifetimePoints: 6 });
});
it('revokes 2 remaining, tracks 4 spent, applies the next 5 only once', async () => {
  const p = await purchase();
  await completion()();
  await send(p);
  const admin = app.get(AdminLoyaltyService);
  await admin.modifyPointsGrpc(
    userId,
    'admin',
    -4,
    'consume',
    'consume-' + userId,
  );
  const cancel = refund(p);
  await cancel();
  await cancel();
  expect(await profile()).toMatchObject({ balance: 0, lifetimePoints: 0 });
  expect(await db.pointDebt.findMany({ where: { userId } })).toMatchObject([
    { amount: 4, settled: 0 },
  ]);
  await admin.modifyPointsGrpc(
    userId,
    'admin',
    5,
    'credit',
    'credit-' + userId,
  );
  expect((await profile()).balance).toBe(1);
});
it('restores the same milestone at 12 sessions and never issues a second prize', async () => {
  let last = await purchase();
  for (let i = 1; i <= 12; i++) {
    if (i > 1) {
      sessionId = randomUUID();
      last = await purchase();
    }
    await send(last);
    await completion()();
  }
  expect((await profile()).balance).toBe(97);
  await refund(last)();
  expect((await profile()).balance).toBe(66);
  sessionId = randomUUID();
  await send(await purchase());
  await completion()();
  expect((await profile()).balance).toBe(97);
  expect(
    await db.pointsTransaction.count({
      where: { userId, type: 'EARN_ACHIEVEMENT' },
    }),
  ).toBe(1);
}, 30000);
it('does not let an unrelated pending revision block a refund', async () => {
  const p = await purchase();
  await send(p);
  await completion()();
  await db.customerFactReceipt.create({
    data: {
      userId,
      eventId: randomUUID(),
      revision: 3,
      payload: {},
      fingerprint: 'a'.repeat(64),
    },
  });
  await refund(p)();
  expect((await profile()).balance).toBe(0);
});
it('reports earned GOLD expiry independently from manual grants', async () => {
  await send(await purchase(4, 0, 0, 7200));
  await completion()();
  const stats = await db.$transaction((tx) =>
    app.get(PurchaseRewardService).refresh(tx, userId, new Date('2026-06-01Z')),
  );
  expect(stats).toMatchObject({
    tierExpiresAt: new Date('2027-02-27T22:00:00Z'),
  });
});

it('T021: counts zero-cash VIP with GOLD+points, ignores Premium as VIP, keeps VIP/BULK cosmetic, and disables legacy annual reset', async () => {
  await db.loyaltyProfile.update({ where: { userId }, data: { tier: 'GOLD' } });
  const goldOrderId = randomUUID();
  await db.goldUpgradeReservation.create({
    data: { userId, month: '2025-02', orderId: goldOrderId },
  });
  await db.achievement.createMany({
    data: [
      {
        code: 'VIP_1',
        name: 'VIP 1',
        description: 'Cosmetic VIP',
        icon: 'vip',
        category: 'SPECIAL',
        criteria: { field: 'VIP_SEAT_BOUGHT', operator: 'gte', target: 1 },
        rewardPoints: 0,
      },
      {
        code: 'BULK_1',
        name: 'BULK 1',
        description: 'Cosmetic BULK',
        icon: 'bulk',
        category: 'SPECIAL',
        criteria: {
          field: 'BULK_TICKET_PURCHASED',
          operator: 'gte',
          target: 1,
        },
        rewardPoints: 0,
      },
    ],
    skipDuplicates: true,
  });

  // VIP with GOLD + points (0 cash) counts as visit + VIP; reward = 0.
  const snapshots = app.get(RewardSnapshotService);
  const attemptId = randomUUID();
  const snap = await snapshots.prepare({
    userId,
    sessionId,
    attemptId,
    orderId: goldOrderId,
    pointsUsed: 100,
    eventType: EventType.STANDARD,
    cashMinor: '0',
    currency: 'UAH',
    gold: true,
  });
  await snapshots.transition({
    userId,
    orderId: goldOrderId,
    attemptId,
    snapshotId: snap.snapshotId,
    action: 'START',
  });
  await send({
    schemaVersion: 2,
    eventId: randomUUID(),
    userId,
    orderId: goldOrderId,
    sessionId,
    ticketCount: 4,
    vipTicketCount: 1,
    pointsUsed: 100,
    paidAmount: 0,
    totalAmount: 100,
    ticketAmount: 100,
    foodAmount: 0,
    eventType: EventType.STANDARD,
    purchasedAt: time.toISOString(),
    rewardSnapshotId: snap.snapshotId,
  });
  await completion()();

  // Separate session with Premium-only (vipTicketCount = 0) counts as visit, NOT VIP.
  sessionId = randomUUID();
  await send(await purchase(3, 0, 0, 200));
  await completion()();

  expect(await metrics()).toMatchObject([{ visits: 2, vip: 1, bulk: 1 }]);
  const cosmetic = await db.userAchievement.findMany({
    where: { userId, isUnlocked: true },
    include: { achievement: true },
  });
  expect(
    cosmetic.find((row) => row.achievement.code === 'VIP_1')?.unlockedAt,
  ).toEqual(new Date('2025-02-27T22:00:00Z'));
  expect(cosmetic.map((u) => u.achievement.code).sort()).toEqual([
    'BULK_1',
    'VIP_1',
  ]);
  // Only the 200-cash BRONZE/GOLD order earned points; VIP_1 and BULK_1 added 0 points.
  expect(
    await db.pointsTransaction.count({
      where: { userId, type: 'EARN_ACHIEVEMENT' },
    }),
  ).toBe(0);

  // Legacy calendar resetAnnualStats must be a no-op when SourceAccounting is active.
  await db.loyaltyProfile.update({
    where: { userId },
    data: { statsYear: 2024, yearVisits: 2, yearPoints: 6 },
  });
  await app.get(LoyaltyExpirationService).resetAnnualStats(undefined, 2025);
  expect(await profile()).toMatchObject({ yearVisits: 2, yearPoints: 6 });
});

it('accepts a delayed v1 purchase exactly once after cutover', async () => {
  const event = {
    schemaVersion: 1,
    eventId: randomUUID(),
    userId,
    orderId: randomUUID(),
    totalAmount: 200,
    ticketAmount: 200,
    foodAmount: 0,
    paidAmount: 200,
    pointsUsed: 0,
    eventType: EventType.STANDARD,
    ticketCount: 1,
    purchasedAt: new Date().toISOString(),
  };
  const service = app.get(LoyaltyService);
  await service.processTicketPurchase(event);
  const before = await service.getBalance(userId);
  expect(before.balance).toBeGreaterThan(0);
  await service.processTicketPurchase(event);
  expect(await service.getBalance(userId)).toEqual(before);
  expect(await db.pointSource.count({ where: { userId } })).toBe(1);
});

it('rejects a command result with no operation', async () => {
  await expect(
    db.processedEvent.create({
      data: {
        eventId: randomUUID(),
        userId,
        orderId: randomUUID(),
        amount: 75,
        balanceAfter: 10,
      },
    }),
  ).rejects.toThrow(/processed_events_operation_present/);
});

it('renews an expired manual GOLD grant under the profile lock', async () => {
  await db.loyaltyProfile.update({
    where: { userId },
    data: { tier: 'GOLD', tierExpiresAt: new Date(0) },
  });
  await app
    .get(AdminLoyaltyService)
    .grantVipStatusGrpc(userId, 'admin', 'renewal');
  expect((await profile()).tierExpiresAt?.getTime()).toBeGreaterThan(
    Date.now(),
  );
});

it('T022: late BullMQ achievement job is ignored after refund, available points offset partial reversal debt, and GOLD reservation stays untouched', async () => {
  const goldOrderId = randomUUID();
  await db.goldUpgradeReservation.create({
    data: { userId, month: '2025-02', orderId: goldOrderId },
  });

  const achievement = await db.achievement.create({
    data: {
      code: 'VISITS_1',
      name: 'First visit',
      description: 'One visit',
      icon: 'ticket',
      category: 'SPECIAL',
      criteria: { field: 'TICKET_PURCHASED', operator: 'gte', target: 1 },
      rewardPoints: 0,
    },
  });
  const admin = app.get(AdminLoyaltyService);
  await admin.modifyPointsGrpc(userId, 'admin', 3, 'other', 'other-' + userId);
  const p = await purchase(4, 1, 0, 200); // earns 6
  await send(p);
  await completion()();
  expect((await profile()).balance).toBe(9);

  // Spend 4 points (FEFO consumes 3 from 'other' + 1 from purchase, or purchase first depending on timestamps).
  await admin.modifyPointsGrpc(userId, 'admin', -4, 'spend', 'spend-' + userId);
  expect((await profile()).balance).toBe(5);

  // Refund purchase -> 6 pts revoked; available balance covers entire reversal leaving 0 debt and 0 balance? Wait: 5 - 6 -> balance 0, debt 1!
  await refund(p)();
  expect((await profile()).balance).toBe(0);
  expect(await db.pointDebt.findMany({ where: { userId } })).toMatchObject([
    { amount: 1, settled: 0 },
  ]);

  // Delayed BullMQ achievement job after refund must NOT restore unlocked progress or points.
  await app.get(AchievementsProcessor).process({
    id: 'delayed-job-1',
    name: 'process',
    queueName: 'achievements-queue',
    data: {
      eventId: p.orderId,
      userId,
      actionType: AchievementAction.TICKET_PURCHASED,
      metadata: { amount: 200 },
    },
  });
  expect((await profile()).balance).toBe(0);

  const progress = await db.userAchievement.findMany({
    where: { userId, achievementId: achievement.id },
  });
  expect(progress).toMatchObject([{ current: 0, isUnlocked: false }]);

  // RefundConfirmedFact MUST NOT emit REFUND ledger rows or release GOLD reservations.
  expect(
    await db.pointsTransaction.count({ where: { userId, type: 'REFUND' } }),
  ).toBe(0);
  const goldRow = await db.goldUpgradeReservation.findUniqueOrThrow({
    where: { userId_orderId: { userId, orderId: goldOrderId } },
  });
  expect(goldRow.releasedAt).toBeNull();
});

it('S12 reconciles every threshold from qualifying sessions and individual purchases', async () => {
  await seedDemoAchievements(db);
  const reconcile = () => app.get(PurchaseRewardService).reconcile(userId);
  const progress = async () =>
    db.userAchievement.findMany({
      where: { userId },
      include: { achievement: true },
    });
  await reconcile();
  const initial = await progress();
  expect(initial).toHaveLength(12);
  expect(
    initial.every((r) => r.current === 0 && !r.isUnlocked && !r.unlockedAt),
  ).toBe(true);
  for (let i = 1; i <= 50; i++) {
    sessionId = randomUUID();
    const order = await purchase(4, 1, 0, 100);
    await send(order);
    const instant = new Date(Date.UTC(2025, 2, i, 12));
    await completion(instant.toISOString().replace('Z', '000Z'))();
    if ([1, 3, 5, 7, 10, 11, 12, 23, 24, 50].includes(i)) {
      const rows = await progress();
      for (const row of rows) {
        expect(row.current).toBe(Math.min(i, row.target));
        expect(row.isUnlocked).toBe(i >= row.target);
        expect(row.unlockedAt).toEqual(
          i >= row.target ? new Date(Date.UTC(2025, 2, row.target, 12)) : null,
        );
      }
    }
  }
  await reconcile();
  const prizes = await db.pointsTransaction.findMany({
    where: { userId, type: 'EARN_ACHIEVEMENT' },
    orderBy: { points: 'asc' },
  });
  expect(prizes.map((p) => p.points)).toEqual([25, 50]);
}, 120000);
it.each([
  [4000, 120, 177],
  [550, 16, 65],
])(
  'S13 grants exactly one birthday gift after completion with prior cash %i',
  async (prior, before, giftBalance) => {
    const snapshots = app.get(RewardSnapshotService);
    await db.customerFactsProjection.update({
      where: { userId },
      data: {
        dateOfBirth: new Date('2000-03-29T00:00Z'),
        dobFirstSetAtUtc: registeredAtUtc,
      },
    });
    await send(await purchase(2, 0, 0, prior));
    await completion()();
    expect((await profile()).balance).toBe(before);
    const today = new Date('2025-03-29T10:00:00Z');
    snapshots.now = () => Promise.resolve(today);
    try {
      const buy = async () => {
        sessionId = randomUUID();
        const paid = await purchase(
          1,
          0,
          0,
          400,
          EventType.STANDARD,
          randomUUID(),
          false,
          today,
        );
        await send(paid);
        expect(await db.userBonusGrant.count({ where: { userId } })).toBe(0);
        await completion('2025-03-29T12:00:00.000000Z')();
        await send(paid);
        return paid;
      };
      sessionId = randomUUID();
      const cancelled = await purchase(
        1,
        0,
        0,
        400,
        EventType.STANDARD,
        randomUUID(),
        false,
        today,
      );
      await send(cancelled);
      await refund(cancelled, '2025-03-29T10:05:00Z')();
      const released = await db.rewardSnapshot.findUniqueOrThrow({
        where: { snapshotId: cancelled.rewardSnapshotId },
      });
      expect(released.birthdayGift).toBe(true);
      expect(released.releasedAt).not.toBeNull();
      const first = await buy();
      expect((await profile()).balance).toBe(giftBalance);
      const gift = await db.pointsTransaction.findMany({
        where: { userId, type: 'EARN_BIRTHDAY' },
      });
      expect(gift).toMatchObject([{ points: 25, orderId: first.orderId }]);
      sessionId = randomUUID();
      const second = await purchase(
        1,
        0,
        0,
        400,
        EventType.STANDARD,
        randomUUID(),
        false,
        today,
      );
      await send(second);
      await completion('2025-03-29T14:00:00.000000Z')();
      expect((await profile()).balance).toBe(
        giftBalance + (prior === 550 ? 24 : 32),
      );
      await refund(first, '2025-03-30T09:00:00Z')();
      expect((await profile()).balance).toBe(
        before + (prior === 550 ? 24 : 32),
      );
      expect(await db.userBonusGrant.count({ where: { userId } })).toBe(1);
    } finally {
      snapshots.now = () => Promise.resolve(time);
    }
  },
  30000,
);

it('S13 does not grant a legacy calendar bonus on a target-economy profile', async () => {
  const service = app.get(LoyaltyService);
  await service.processUserDateOfBirthSet({
    userId,
    dateOfBirth: '2000-' + new Date().toISOString().slice(5, 10),
  });
  await service.grantBirthdayBonuses();
  expect(await db.userBonusGrant.count({ where: { userId } })).toBe(0);
});
