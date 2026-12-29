import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from '@jest/globals';
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { EventEmitter2 } from 'eventemitter2';
import { getQueueToken } from '@nestjs/bullmq';
import { PrismaService } from 'src/prisma/prisma.service';
import { LoyaltyService } from 'src/loyalty/loyalty.service';
import { AdminLoyaltyService } from 'src/loyalty/admin-loyalty.service';
import { LoyaltyCalculatorService } from 'src/loyalty/loyalty-calculator.service';
import { AchievementsService } from 'src/achievements/achievements.service';
import { AchievementMapper } from 'src/achievements/mappers/achievement.mapper';
import { INJECTION_TOKENS } from 'src/loyalty/constants/loyalty.constants';
import { ACHIEVEMENTS_QUEUE } from 'src/achievements/constants/achievements.constants';
import { Tier } from 'src/generated/prisma/enums';

describe('T029 GoldCompensation & D8 GOLD status reasons on PostgreSQL', () => {
  let module: TestingModule;
  let prisma: PrismaService;
  let loyalty: LoyaltyService;
  let admin: AdminLoyaltyService;
  let userId: string;

  beforeAll(async () => {
    const databaseUrl = process.env.INTEGRATION_DATABASE_URL;
    if (!databaseUrl) throw new Error('Run through bun run test:integration');
    const parsed = new URL(databaseUrl);
    if (
      parsed.hostname !== '127.0.0.1' ||
      parsed.pathname !== '/loyalty_integration' ||
      parsed.username !== 'loyalty_test'
    ) {
      throw new Error('Disposable local PostgreSQL required');
    }

    module = await Test.createTestingModule({
      providers: [
        PrismaService,
        LoyaltyService,
        AdminLoyaltyService,
        LoyaltyCalculatorService,
        AchievementsService,
        AchievementMapper,
        { provide: INJECTION_TOKENS.RABBITMQ_LOYALTY_CLIENT, useValue: {} },
        {
          provide: ConfigService,
          useValue: new ConfigService({ DATABASE_URL: databaseUrl }),
        },
        { provide: EventEmitter2, useValue: new EventEmitter2() },
        {
          provide: getQueueToken(ACHIEVEMENTS_QUEUE),
          useValue: { add: () => Promise.resolve({ id: 'noop' }) },
        },
      ],
    }).compile();

    prisma = module.get(PrismaService);
    loyalty = module.get(LoyaltyService);
    admin = module.get(AdminLoyaltyService);
    await prisma.$connect();
  });

  beforeEach(async () => {
    await prisma.$executeRaw`TRUNCATE loyalty_profiles, points_transactions, gold_upgrade_reservations, gold_compensations CASCADE`;
    userId = randomUUID();
    await prisma.loyaltyProfile.create({
      data: {
        userId,
        tier: Tier.GOLD,
        balance: 200,
        lifetimePoints: 5000,
        yearPoints: 5000,
        balanceExpiresAt: new Date(Date.now() + 180 * 24 * 60 * 60 * 1000),
      },
    });
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await module.close();
  });

  it.each([50, 80, 160, 170])(
    'S11 credits a proven loss of %i once without changing qualification',
    async (points) => {
      const orderId = randomUUID();
      const compensationId = randomUUID();
      await prisma.goldUpgradeReservation.create({
        data: {
          userId,
          orderId,
          month: '2025-01',
          releasedAt: new Date('2025-02-01T00:10Z'),
        },
      });
      const apply = () =>
        admin.compensateGoldLossGrpc(
          compensationId,
          userId,
          orderId,
          'admin',
          points,
          'Technical loss',
        );
      await apply();
      await apply();
      const proof = await prisma.goldCompensation.findUniqueOrThrow({
        where: { compensationId },
      });
      expect(
        await prisma.pointsTransaction.findMany({ where: { userId } }),
      ).toMatchObject([
        {
          id: proof.pointsTransactionId,
          orderId,
          points,
          type: 'GOLD_COMPENSATION',
        },
      ]);
      expect(
        await prisma.loyaltyProfile.findUniqueOrThrow({ where: { userId } }),
      ).toMatchObject({
        balance: 200 + points,
        tier: Tier.GOLD,
        yearPoints: 5000,
        yearVisits: 0,
      });
    },
  );
  it('blocks compensation if another order consumed the restored month', async () => {
    const orderId = randomUUID();
    await prisma.goldUpgradeReservation.createMany({
      data: [
        {
          userId,
          orderId,
          month: '2025-01',
          releasedAt: new Date('2025-02-01T00:10Z'),
        },
        { userId, orderId: randomUUID(), month: '2025-01' },
      ],
    });
    await expect(
      admin.compensateGoldLossGrpc(
        randomUUID(),
        userId,
        orderId,
        'admin',
        50,
        'Technical loss',
      ),
    ).rejects.toMatchObject({ error: { code: 9 } });
    expect(await prisma.pointsTransaction.count({ where: { userId } })).toBe(0);
  });

  it('previous-month unresolved GOLD reservation is reported separately and does not block current month; manual compensation is idempotent and leaves quota untouched', async () => {
    const oldMonthOrderId = randomUUID();
    await prisma.goldUpgradeReservation.create({
      data: { userId, month: '2026-01', orderId: oldMonthOrderId },
    });

    // Previous-month pending GOLD reservation MUST NOT block current month's quota.
    const profile = await loyalty.getFullProfile(userId);
    expect(profile.goldUpgradeAvailable).toBe(true);
    expect(profile.goldUpgradeStatusReason).toBe('available');
    expect(profile.previousMonthPendingGoldOrderIds).toEqual([oldMonthOrderId]);

    // Manual GOLD compensation credits points once, replays idempotently, and conflicts on different content.
    const compId = `gold-comp-${randomUUID()}`;
    await expect(
      admin.compensateGoldLossGrpc(
        compId,
        userId,
        oldMonthOrderId,
        'admin-42',
        170,
        'Unresolved quota',
      ),
    ).rejects.toMatchObject({ error: { code: 9 } });
    const releasedAt = new Date('2026-02-01T00:00:00Z');
    await prisma.goldUpgradeReservation.update({
      where: { userId_orderId: { userId, orderId: oldMonthOrderId } },
      data: { releasedAt },
    });
    const first = await admin.compensateGoldLossGrpc(
      compId,
      userId,
      oldMonthOrderId,
      'admin-42',
      170,
      'Verified technical loss of Jan GOLD upgrade',
    );
    expect(first).toMatchObject({
      compensationId: compId,
      userId,
      orderId: oldMonthOrderId,
      points: 170,
      balance: 370,
      tier: 'GOLD',
      success: true,
    });

    // Replay returns identical balance without crediting twice.
    const replay = await admin.compensateGoldLossGrpc(
      compId,
      userId,
      oldMonthOrderId,
      'admin-42',
      170,
      'Verified technical loss of Jan GOLD upgrade',
    );
    expect(replay.balance).toBe(370);
    expect(await prisma.pointsTransaction.count({ where: { userId } })).toBe(1);

    // Same compensationId with different points -> ALREADY_EXISTS conflict.
    await expect(
      admin.compensateGoldLossGrpc(
        compId,
        userId,
        oldMonthOrderId,
        'admin-42',
        180,
        'Verified technical loss of Jan GOLD upgrade',
      ),
    ).rejects.toMatchObject({ error: { code: 6 } });

    // Different compensationId for already-compensated orderId -> ALREADY_EXISTS conflict.
    await expect(
      admin.compensateGoldLossGrpc(
        `gold-comp-${randomUUID()}`,
        userId,
        oldMonthOrderId,
        'admin-42',
        170,
        'Duplicate compensation attempt',
      ),
    ).rejects.toMatchObject({ error: { code: 6 } });

    // Verify GOLD reservation itself was NOT modified by manual compensation.
    const reservationAfter =
      await prisma.goldUpgradeReservation.findUniqueOrThrow({
        where: { userId_orderId: { userId, orderId: oldMonthOrderId } },
      });
    expect(reservationAfter.releasedAt).toEqual(releasedAt);
    expect(
      await prisma.loyaltyProfile.findUniqueOrThrow({ where: { userId } }),
    ).toMatchObject({ balance: 370, yearPoints: 5000, lifetimePoints: 5000 });
  });
});
