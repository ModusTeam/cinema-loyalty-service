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

describe('T023 EqualSortPagination on PostgreSQL', () => {
  let module: TestingModule;
  let prisma: PrismaService;
  let loyalty: LoyaltyService;
  let admin: AdminLoyaltyService;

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
    await prisma.$executeRaw`TRUNCATE loyalty_profiles, points_transactions CASCADE`;
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await module.close();
  });

  it.each([0, 1, 19, 20, 21, 49, 50, 51, 100, 205])(
    'S10 pages %i entries without internal descriptions',
    async (count) => {
      const userId = randomUUID();
      await prisma.loyaltyProfile.create({ data: { userId } });
      const ids = Array.from({ length: count }, () => randomUUID());
      await prisma.pointsTransaction.createMany({
        data: ids.map((id, i) => ({
          id,
          userId,
          type: 'ADJUST',
          points: 1,
          balanceAfter: i + 1,
          description: 'internal-only',
        })),
      });
      const actual: string[] = [];
      for (let offset = 0; offset <= count; offset += 20) {
        const page = await loyalty.getUserTransactions(userId, 20, offset);
        expect(page.totalCount).toBe(count);
        expect(page.transactions).toHaveLength(Math.min(20, count - offset));
        for (const row of page.transactions) {
          expect(row.description).not.toContain('internal-only');
          expect(row.description).toBeTruthy();
          actual.push(row.id);
        }
      }
      expect(actual.sort()).toEqual(ids.sort());
    },
  );

  it('paginates 205 transactions with identical createdAt across 100/100/5 without duplicates or gaps', async () => {
    const userId = randomUUID();
    const sameCreatedAt = new Date('2026-12-01T12:00:00.000Z');
    await prisma.loyaltyProfile.create({ data: { userId, balance: 205 } });

    const rows = Array.from({ length: 205 }, (_, i) => ({
      id: randomUUID(),
      userId,
      type: 'EARN_PURCHASE',
      points: 1,
      balanceAfter: i + 1,
      description: `tx-${i}`,
      createdAt: sameCreatedAt,
    }));
    await prisma.pointsTransaction.createMany({ data: rows });

    const expectedIds = new Set(rows.map((r) => r.id));

    // User endpoint: 100 / 100 / 5
    const u1 = await loyalty.getUserTransactions(userId, 100, 0);
    const u2 = await loyalty.getUserTransactions(userId, 100, 100);
    const u3 = await loyalty.getUserTransactions(userId, 100, 200);
    expect(u1.totalCount).toBe(205);
    expect([
      u1.transactions.length,
      u2.transactions.length,
      u3.transactions.length,
    ]).toEqual([100, 100, 5]);
    const userSeen = [
      ...u1.transactions,
      ...u2.transactions,
      ...u3.transactions,
    ].map((t) => t.id);
    expect(new Set(userSeen).size).toBe(205);
    expect(new Set(userSeen)).toEqual(expectedIds);

    // Admin endpoint: 100 / 100 / 5
    const a1 = await admin.getTransactionHistoryGrpc(userId, 100, 0);
    const a2 = await admin.getTransactionHistoryGrpc(userId, 100, 100);
    const a3 = await admin.getTransactionHistoryGrpc(userId, 100, 200);
    expect([
      a1.transactions.length,
      a2.transactions.length,
      a3.transactions.length,
    ]).toEqual([100, 100, 5]);
    const adminSeen = [
      ...a1.transactions,
      ...a2.transactions,
      ...a3.transactions,
    ].map((t) => t.id);
    expect(new Set(adminSeen).size).toBe(205);
    expect(new Set(adminSeen)).toEqual(expectedIds);
  });

  it('paginates 205 profiles with identical lifetimePoints across 100/100/5 and matches tier+userIds reference set', async () => {
    const profiles = Array.from({ length: 205 }, (_, i) => ({
      userId: randomUUID(),
      tier: i < 120 ? Tier.SILVER : Tier.GOLD,
      balance: 500,
      lifetimePoints: 2500,
    }));
    await prisma.loyaltyProfile.createMany({ data: profiles });

    const p1 = await admin.getUsersGrpc(100, 0);
    const p2 = await admin.getUsersGrpc(100, 100);
    const p3 = await admin.getUsersGrpc(100, 200);
    expect(p1.totalCount).toBe(205);
    expect([
      p1.profiles.length,
      p2.profiles.length,
      p3.profiles.length,
    ]).toEqual([100, 100, 5]);
    const allSeen = [...p1.profiles, ...p2.profiles, ...p3.profiles].map(
      (p) => p.userId,
    );
    expect(new Set(allSeen).size).toBe(205);
    expect(new Set(allSeen)).toEqual(new Set(profiles.map((p) => p.userId)));

    // Combined tier + userIds subset matches reference set with exact totalCount.
    const subsetIds = profiles.slice(100, 150).map((p) => p.userId);
    const expectedGoldSubset = new Set(
      profiles
        .slice(100, 150)
        .filter((p) => p.tier === Tier.GOLD)
        .map((p) => p.userId),
    );
    const filtered = await admin.getUsersGrpc(100, 0, Tier.GOLD, subsetIds);
    expect(filtered.totalCount).toBe(expectedGoldSubset.size);
    expect(new Set(filtered.profiles.map((p) => p.userId))).toEqual(
      expectedGoldSubset,
    );
  });
});
