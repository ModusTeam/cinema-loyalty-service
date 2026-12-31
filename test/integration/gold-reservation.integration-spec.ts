import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  jest,
  expect,
  it,
} from '@jest/globals';
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from 'eventemitter2';
import { randomUUID } from 'node:crypto';
import { PrismaService } from 'src/prisma/prisma.service';
import { LoyaltyService } from 'src/loyalty/loyalty.service';
import { LoyaltyCalculatorService } from 'src/loyalty/loyalty-calculator.service';
import { AchievementsService } from 'src/achievements/achievements.service';
import { INJECTION_TOKENS } from 'src/loyalty/constants/loyalty.constants';
import { Tier } from 'src/generated/prisma/enums';

describe('GOLD monthly quota reservation isolation (D8 / T011)', () => {
  let module: TestingModule;
  let prisma: PrismaService;
  let loyalty: LoyaltyService;

  beforeAll(async () => {
    const databaseUrl = process.env.INTEGRATION_DATABASE_URL;
    if (!databaseUrl) throw new Error('Run bun run test:integration');
    const target = new URL(databaseUrl);
    if (
      target.hostname !== '127.0.0.1' ||
      target.pathname !== '/loyalty_integration' ||
      target.username !== 'loyalty_test' ||
      target.search ||
      !['postgres:', 'postgresql:'].includes(target.protocol)
    )
      throw new Error('Disposable integration DB required');
    module = await Test.createTestingModule({
      providers: [
        PrismaService,
        LoyaltyService,
        LoyaltyCalculatorService,
        {
          provide: ConfigService,
          useValue: new ConfigService({ DATABASE_URL: databaseUrl }),
        },
        { provide: EventEmitter2, useValue: {} },
        { provide: AchievementsService, useValue: {} },
        { provide: INJECTION_TOKENS.RABBITMQ_LOYALTY_CLIENT, useValue: {} },
      ],
    }).compile();
    prisma = module.get(PrismaService);
    loyalty = module.get(LoyaltyService);
    await prisma.$connect();
  });

  beforeEach(async () => {
    await prisma.$executeRaw`TRUNCATE loyalty_profiles, gold_upgrade_reservations, points_transactions, processed_events CASCADE`;
  });

  afterAll(async () => {
    if (prisma) await prisma.$disconnect();
    if (module) await module.close();
  });

  it.each([true, false])(
    'GOLD-17 preserves February when January succeeds=%s',
    async (success) => {
      const userId = randomUUID(),
        january = randomUUID(),
        february = randomUUID();
      await prisma.loyaltyProfile.create({ data: { userId, tier: Tier.GOLD } });
      jest.useFakeTimers({
        doNotFake: [
          'nextTick',
          'setImmediate',
          'setTimeout',
          'setInterval',
          'queueMicrotask',
          'performance',
        ],
      });
      try {
        jest.setSystemTime(new Date('2026-01-31T23:58:00Z'));
        expect((await loyalty.useGoldUpgrade(userId, january)).success).toBe(
          true,
        );
        jest.setSystemTime(new Date('2026-02-01T00:05:00Z'));
        expect(
          (await loyalty.getFullProfile(userId)).goldUpgradeAvailable,
        ).toBe(true);
        expect((await loyalty.useGoldUpgrade(userId, february)).success).toBe(
          true,
        );
        jest.setSystemTime(new Date('2026-02-01T00:10:00Z'));
        if (success)
          expect((await loyalty.useGoldUpgrade(userId, january)).success).toBe(
            true,
          );
        else
          expect(
            (await loyalty.rollbackGoldUpgrade(userId, january)).success,
          ).toBe(true);
        const reservations = await prisma.goldUpgradeReservation.findMany({
          where: { userId },
          orderBy: { month: 'asc' },
        });
        expect(reservations).toMatchObject([
          {
            month: '2026-01',
            orderId: january,
            releasedAt: success ? null : expect.any(Date),
          },
          { month: '2026-02', orderId: february, releasedAt: null },
        ]);
        expect(
          (await loyalty.getFullProfile(userId)).goldUpgradeAvailable,
        ).toBe(false);
      } finally {
        jest.useRealTimers();
      }
    },
    30000,
  );

  it('isolates previous UTC month reservations from the new month and protects current month from old rollbacks', async () => {
    const userId = randomUUID();
    const oldOrderId = randomUUID();
    const newOrderId = randomUUID();
    const previousMonth = '2025-01';
    await prisma.loyaltyProfile.create({
      data: {
        userId,
        tier: Tier.GOLD,
        goldUpgradeUsedMonth: previousMonth,
      },
    });
    await prisma.goldUpgradeReservation.create({
      data: { userId, month: previousMonth, orderId: oldOrderId },
    });

    // Previous month's active reservation does not block the new UTC month.
    const profileBefore = await loyalty.getFullProfile(userId);
    expect(profileBefore.goldUpgradeAvailable).toBe(true);

    const newReservation = await loyalty.useGoldUpgrade(userId, newOrderId);
    expect(newReservation).toEqual({ success: true });

    const profileAfter = await loyalty.getFullProfile(userId);
    expect(profileAfter.goldUpgradeAvailable).toBe(false);

    // Rolling back the previous month's order must never release the current month's quota.
    expect(await loyalty.rollbackGoldUpgrade(userId, oldOrderId)).toEqual({
      success: true,
    });
    expect((await loyalty.getFullProfile(userId)).goldUpgradeAvailable).toBe(
      false,
    );

    const currentRow = await prisma.goldUpgradeReservation.findUniqueOrThrow({
      where: { userId_orderId: { userId, orderId: newOrderId } },
    });
    expect(currentRow.releasedAt).toBeNull();
  });

  it('retains an active reservation after tier downgrade and refuses stale rollback for another order', async () => {
    const userId = randomUUID();
    const orderId = randomUUID();
    const otherOrderId = randomUUID();
    await prisma.loyaltyProfile.create({
      data: { userId, tier: Tier.GOLD },
    });

    expect(await loyalty.useGoldUpgrade(userId, orderId)).toEqual({
      success: true,
    });

    // Downgrade tier after timely checkout start: replay of the owned reservation still succeeds.
    await prisma.loyaltyProfile.update({
      where: { userId },
      data: { tier: Tier.SILVER },
    });
    expect(await loyalty.useGoldUpgrade(userId, orderId)).toEqual({
      success: true,
    });

    // Stale rollback for a different order must not release the owned reservation.
    expect(
      (await loyalty.rollbackGoldUpgrade(userId, otherOrderId)).success,
    ).toBe(false);
    const active = await prisma.goldUpgradeReservation.findUniqueOrThrow({
      where: { userId_orderId: { userId, orderId } },
    });
    expect(active.releasedAt).toBeNull();

    // Definitive decline rollback for the owning order releases it cleanly and idempotently.
    expect(await loyalty.rollbackGoldUpgrade(userId, orderId)).toEqual({
      success: true,
    });
    expect(await loyalty.rollbackGoldUpgrade(userId, orderId)).toEqual({
      success: true,
    });
    expect((await loyalty.useGoldUpgrade(userId, orderId)).success).toBe(false);
  });
});
