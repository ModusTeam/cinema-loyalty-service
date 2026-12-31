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
import { LoyaltyCalculatorService } from 'src/loyalty/loyalty-calculator.service';
import { AchievementsService } from 'src/achievements/achievements.service';
import { AchievementMapper } from 'src/achievements/mappers/achievement.mapper';
import { RefundFactsService } from 'src/loyalty/refund-facts.service';
import { INJECTION_TOKENS } from 'src/loyalty/constants/loyalty.constants';
import { EventType } from 'src/loyalty/enums/event-type.enum';
import { PermanentMessageError } from 'src/loyalty/consumers/message-failure';
import { ACHIEVEMENTS_QUEUE } from 'src/achievements/constants/achievements.constants';
import { AchievementAction } from 'src/achievements/enums/achievement-action.enum';

describe('T017 TicketPurchased v2 & T018 RefundConfirmedV1 facts on PostgreSQL', () => {
  let module: TestingModule;
  let prisma: PrismaService;
  let loyalty: LoyaltyService;
  let refundFacts: RefundFactsService;
  let userId: string;

  beforeAll(async () => {
    const databaseUrl = process.env.INTEGRATION_DATABASE_URL;
    if (!databaseUrl) throw new Error('Run through bun run test:integration');
    const parsedUrl = new URL(databaseUrl);
    if (
      parsedUrl.hostname !== '127.0.0.1' ||
      parsedUrl.pathname !== '/loyalty_integration' ||
      parsedUrl.username !== 'loyalty_test'
    ) {
      throw new Error(
        'Integration tests require the disposable local PostgreSQL database',
      );
    }

    module = await Test.createTestingModule({
      providers: [
        PrismaService,
        LoyaltyService,
        LoyaltyCalculatorService,
        AchievementsService,
        AchievementMapper,
        RefundFactsService,
        { provide: INJECTION_TOKENS.RABBITMQ_LOYALTY_CLIENT, useValue: {} },
        {
          provide: ConfigService,
          useValue: new ConfigService({ DATABASE_URL: databaseUrl }),
        },
        { provide: EventEmitter2, useValue: new EventEmitter2() },
        {
          provide: getQueueToken(ACHIEVEMENTS_QUEUE),
          useValue: {
            add: () => Promise.resolve({ id: 'noop' }),
          },
        },
      ],
    }).compile();

    prisma = module.get(PrismaService);
    loyalty = module.get(LoyaltyService);
    refundFacts = module.get(RefundFactsService);
    await prisma.$connect();
  });

  beforeEach(async () => {
    await prisma.$executeRaw`TRUNCATE loyalty_profiles, points_transactions, processed_events, outbox_events, achievement_dispatch_intents, gold_upgrade_reservations, purchase_composition_facts, refund_confirmed_facts CASCADE`;
    userId = randomUUID();
    await prisma.loyaltyProfile.create({
      data: { userId, balance: 100, lifetimePoints: 100, yearPoints: 100 },
    });
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await module.close();
  });

  it('binds v2 purchase to the started snapshot and refuses changed cash or missing evidence', async () => {
    const orderId = randomUUID(),
      sessionId = randomUUID(),
      snapshotId = randomUUID();
    const payload = {
      eventId: orderId,
      orderId,
      userId,
      sessionId,
      schemaVersion: 2,
      ticketCount: 1,
      vipTicketCount: 0,
      eventType: EventType.STANDARD,
      totalAmount: 200,
      ticketAmount: 200,
      foodAmount: 0,
      paidAmount: 200,
      pointsUsed: 0,
      purchasedAt: new Date().toISOString(),
      rewardSnapshotId: snapshotId,
    };
    await expect(loyalty.processTicketPurchase(payload)).rejects.toThrow();
    const fixedAt = new Date(Date.now() - 10000);
    await prisma.rewardSnapshot.create({
      data: {
        snapshotId,
        userId,
        orderId,
        sessionId,
        attemptId: randomUUID(),
        fixedAt,
        startDeadline: new Date(fixedAt.getTime() + 900000),
        startedAt: fixedAt,
        cashMinor: 20000n,
        currency: 'UAH',
        pointsUsed: 0,
        gold: false,
        eventType: 'STANDARD',
        tier: 'BRONZE',
        policyVersion: 'D5-v1',
        rateBps: 300,
        promoBps: 10000,
        reward: 6,
        birthdayEligible: false,
        birthdayExtra: 0,
        customerRevision: 1,
      },
    });
    await expect(
      loyalty.processTicketPurchase({ ...payload, paidAmount: 201 }),
    ).rejects.toThrow();
    await loyalty.processTicketPurchase(payload);
    await loyalty.processTicketPurchase(payload);
    expect(
      await prisma.purchaseCompositionFact.findUnique({ where: { orderId } }),
    ).toMatchObject({ snapshotId });
  });

  it('T017 MixedVipPurchase: stores 0/2, 1/2, 2/2 VIP and 4 mixed tickets without target VIP/BULK awards, and rejects replay conflict', async () => {
    const cases = [
      { ticketCount: 2, vipTicketCount: 0 },
      { ticketCount: 2, vipTicketCount: 1 },
      { ticketCount: 2, vipTicketCount: 2 },
      { ticketCount: 4, vipTicketCount: 1 },
    ];
    const nowIso = new Date().toISOString();

    for (const c of cases) {
      const orderId = randomUUID();
      const sessionId = randomUUID();
      const payload = {
        schemaVersion: 2,
        eventId: orderId,
        userId,
        orderId,
        sessionId,
        totalAmount: c.ticketCount * 100,
        ticketAmount: c.ticketCount * 100,
        foodAmount: 0,
        paidAmount: c.ticketCount * 100,
        pointsUsed: 0,
        eventType: EventType.STANDARD,
        purchasedAt: nowIso,
        ticketCount: c.ticketCount,
        vipTicketCount: c.vipTicketCount,
      };

      await loyalty.processTicketPurchase(payload);
      await expect(
        loyalty.processTicketPurchase({ ...payload, sessionId: undefined }),
      ).rejects.toThrow('INVALID_PURCHASE_PAYLOAD');
      await loyalty.processTicketPurchase({
        ...payload,
        purchasedAt: nowIso.replace('Z', '+00:00'),
        seatClass: 'VIP',
      });

      const stored = await prisma.purchaseCompositionFact.findUnique({
        where: { orderId },
      });
      expect(stored).not.toBeNull();
      expect(stored?.schemaVersion).toBe(2);
      expect(stored?.ticketCount).toBe(c.ticketCount);
      expect(stored?.vipTicketCount).toBe(c.vipTicketCount);
      expect(stored?.sessionId).toBe(sessionId);

      // Mutated vipTicketCount under same eventId must trigger permanent conflict.
      await expect(
        loyalty.processTicketPurchase({
          ...payload,
          vipTicketCount: c.vipTicketCount === 0 ? 1 : 0,
        }),
      ).rejects.toThrow(PermanentMessageError);
    }

    expect(await prisma.purchaseCompositionFact.count()).toBe(4);
    // No target VIP_SEAT_BOUGHT dispatch intents emitted before completion.
    const vipIntents = await prisma.achievementDispatchIntent.count({
      where: { actionType: AchievementAction.VIP_SEAT_BOUGHT },
    });
    expect(vipIntents).toBe(0);
  });

  it('T017 rejects unknown schemaVersion and invalid composition bounds', async () => {
    const base = {
      sessionId: randomUUID(),
      eventId: randomUUID(),
      userId,
      orderId: randomUUID(),
      totalAmount: 200,
      ticketAmount: 200,
      foodAmount: 0,
      eventType: EventType.STANDARD,
      purchasedAt: new Date().toISOString(),
    };

    await expect(
      loyalty.processTicketPurchase({
        ...base,
        schemaVersion: 3,
        ticketCount: 2,
        vipTicketCount: 1,
      }),
    ).rejects.toThrow(PermanentMessageError);

    await expect(
      loyalty.processTicketPurchase({
        ...base,
        schemaVersion: 2,
        ticketCount: 2,
        vipTicketCount: 3,
      }),
    ).rejects.toThrow(PermanentMessageError);

    await expect(
      loyalty.processTicketPurchase({
        ...base,
        schemaVersion: 2,
        ticketCount: 0,
        vipTicketCount: 0,
      }),
    ).rejects.toThrow(PermanentMessageError);
  });

  it('T018 RefundFact: stores paid and zero-cash refunds passively, handles replay, isolates conflict, preserves refund before purchase', async () => {
    const orderId = randomUUID();
    const sessionId = randomUUID();
    const refundOpId = randomUUID();
    const confirmedAtUtc = new Date().toISOString();

    // Seed an active GOLD reservation to prove passive RefundConfirmedV1 never mutates GOLD or balance.
    await prisma.goldUpgradeReservation.create({
      data: { userId, month: '2026-12', orderId },
    });

    // 1. Refund arriving BEFORE purchase is preserved cleanly with purchaseKnown = false.
    const paidRefundPayload = {
      schemaVersion: 1,
      eventId: refundOpId,
      refundOperationId: refundOpId,
      orderId,
      purchaseId: orderId,
      userId,
      sessionId,
      paidAmount: 250,
      currency: 'UAH',
      confirmedAtUtc,
    };

    await refundFacts.ingest(paidRefundPayload);
    // Identical replay is neutral.
    await refundFacts.ingest(paidRefundPayload);

    const saved = await prisma.refundConfirmedFact.findUnique({
      where: { eventId: refundOpId },
    });
    expect(saved).not.toBeNull();
    expect(saved?.purchaseKnown).toBe(false);
    expect(Number(saved?.paidAmount)).toBe(250);
    expect(saved?.currency).toBe('UAH');

    // Conflicting content for the same eventId or refundOperationId is quarantined.
    await expect(
      refundFacts.ingest({ ...paidRefundPayload, paidAmount: 300 }),
    ).rejects.toThrow(PermanentMessageError);
    await expect(
      refundFacts.ingest({
        ...paidRefundPayload,
        eventId: randomUUID(),
        paidAmount: 100,
      }),
    ).rejects.toThrow(PermanentMessageError);

    // 2. Zero-cash refund explicitly requires currency = null.
    const zeroOrderId = randomUUID();
    const zeroRefundId = randomUUID();
    await prisma.processedEvent.create({ data: { eventId: zeroOrderId } });
    await refundFacts.ingest({
      schemaVersion: 1,
      eventId: zeroRefundId,
      refundOperationId: zeroRefundId,
      orderId: zeroOrderId,
      purchaseId: zeroOrderId,
      userId,
      sessionId,
      paidAmount: 0,
      currency: null,
      confirmedAtUtc,
    });
    const zeroSaved = await prisma.refundConfirmedFact.findUnique({
      where: { eventId: zeroRefundId },
    });
    expect(zeroSaved?.purchaseKnown).toBe(true);
    expect(Number(zeroSaved?.paidAmount)).toBe(0);
    expect(zeroSaved?.currency).toBeNull();

    // 3. Validation rejects invented currency for zero cash, missing currency for paid, and unknown schemaVersion.
    await expect(
      refundFacts.ingest({
        ...paidRefundPayload,
        eventId: randomUUID(),
        refundOperationId: randomUUID(),
        paidAmount: 0,
        currency: 'UAH',
      }),
    ).rejects.toThrow(PermanentMessageError);

    await expect(
      refundFacts.ingest({
        ...paidRefundPayload,
        eventId: randomUUID(),
        refundOperationId: randomUUID(),
        paidAmount: 100,
        currency: null,
      }),
    ).rejects.toThrow(PermanentMessageError);

    await expect(
      refundFacts.ingest({
        ...paidRefundPayload,
        schemaVersion: 2,
        eventId: randomUUID(),
        refundOperationId: randomUUID(),
      }),
    ).rejects.toThrow(PermanentMessageError);

    // 4. Verify zero balance, ledger, or GOLD side effects from passive refund ingestion.
    const profileAfter = await prisma.loyaltyProfile.findUniqueOrThrow({
      where: { userId },
    });
    expect(profileAfter.balance).toBe(100);
    expect(await prisma.pointsTransaction.count({ where: { userId } })).toBe(0);
    const goldAfter = await prisma.goldUpgradeReservation.findUniqueOrThrow({
      where: { userId_orderId: { userId, orderId } },
    });
    expect(goldAfter.releasedAt).toBeNull();
  });
});
