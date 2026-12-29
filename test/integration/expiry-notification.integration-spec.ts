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
import { EventEmitter2 } from 'eventemitter2';
import { randomUUID } from 'node:crypto';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  issuePointsSource,
  SourceAccounting,
} from 'src/loyalty/points-allocation';
import { LoyaltyExpirationService } from 'src/loyalty/loyalty-expiration.service';
import { OutboxPublisherService } from 'src/loyalty/outbox-publisher.service';
import {
  INJECTION_TOKENS,
  RABBITMQ_EVENTS,
} from 'src/loyalty/constants/loyalty.constants';
import { OutboxEventStatus } from 'src/generated/prisma/enums';

describe('T016 ExpiryDeliveryRetry outbox on PostgreSQL', () => {
  let module: TestingModule;
  let prisma: PrismaService;
  let expiration: LoyaltyExpirationService;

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
        LoyaltyExpirationService,
        { provide: INJECTION_TOKENS.RABBITMQ_LOYALTY_CLIENT, useValue: {} },
        {
          provide: ConfigService,
          useValue: new ConfigService({ DATABASE_URL: databaseUrl }),
        },
      ],
    }).compile();

    prisma = module.get(PrismaService);
    expiration = module.get(LoyaltyExpirationService);
    await prisma.$connect();
  });

  beforeEach(async () => {
    await prisma.$executeRaw`TRUNCATE loyalty_profiles, outbox_events CASCADE`;
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await module.close();
  });

  it('S14 stages only the amount at the next deadline for six independent sources', async () => {
    const userId = randomUUID();
    const issuedAt = new Date();
    const deadline = (days: number) =>
      new Date(issuedAt.getTime() + days * 86400000);
    await prisma.loyaltyProfile.create({
      data: { userId, balance: 300, balanceExpiresAt: deadline(1) },
    });
    await prisma.$transaction(async (tx) => {
      for (const [days, amount] of [
        [1, 40],
        [3, 35],
        [7, 50],
        [14, 25],
        [30, 70],
        [90, 80],
      ]) {
        const sourceId = randomUUID();
        await issuePointsSource(tx, {
          userId,
          sourceId,
          sourceRef: sourceId,
          amount,
          issuedAt,
          originalExpiresAt: deadline(days),
        });
      }
    });
    const worker = new LoyaltyExpirationService(prisma, new SourceAccounting());
    await Promise.all([
      worker.notifyExpiringUsers(),
      worker.notifyExpiringUsers(),
    ]);
    const rows = await prisma.outboxEvent.findMany({
      where: { aggregateId: userId },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].payload).toMatchObject({
      points: 40,
      expiresAt: deadline(1).toISOString(),
      expirySourceKey: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
  });
  it('stages deterministic notificationId once across concurrent replicas, creates new ID for new deadline, and retries after broker outage', async () => {
    const userId = randomUUID();
    const firstDeadline = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);
    await prisma.loyaltyProfile.create({
      data: {
        userId,
        balance: 300,
        balanceExpiresAt: firstDeadline,
      },
    });

    // Two concurrent replicas race -> exactly 1 outbox row with deterministic notificationId.
    await Promise.all([
      expiration.notifyExpiringUsers(),
      expiration.notifyExpiringUsers(),
    ]);

    const expectedId = LoyaltyExpirationService.deterministicNotificationId(
      userId,
      firstDeadline.toISOString(),
    );
    const outboxAfterFirst = await prisma.outboxEvent.findMany({
      where: { aggregateId: userId, type: RABBITMQ_EVENTS.POINTS_EXPIRING },
    });
    expect(outboxAfterFirst).toHaveLength(1);
    expect(outboxAfterFirst[0].id).toBe(expectedId);
    expect(outboxAfterFirst[0].status).toBe(OutboxEventStatus.PENDING);

    // Simulate broker down -> outbox stays PENDING for retry, then recovers when broker returns.
    let brokerDown = true;
    const delivered: unknown[] = [];
    const emitter = new EventEmitter2();
    const listener = (payload: unknown): unknown => {
      if (brokerDown) return Promise.reject(new Error('broker down'));
      delivered.push(payload);
      return Promise.resolve();
    };
    emitter.on(RABBITMQ_EVENTS.POINTS_EXPIRING, listener);
    const publisher = new OutboxPublisherService(
      prisma,
      emitter,
      new ConfigService({
        app: {
          outboxPublishTimeoutMs: 1000,
          outboxLeaseMs: 6000,
          outboxPublishConcurrency: 2,
        },
      }),
    );

    await publisher.publishPendingEvents();
    const afterOutage = await prisma.outboxEvent.findUniqueOrThrow({
      where: { id: expectedId },
    });
    expect(afterOutage.status).toBe(OutboxEventStatus.PENDING);
    expect(afterOutage.attempts).toBe(1);
    expect(delivered).toHaveLength(0);

    brokerDown = false;
    await prisma.$executeRaw`UPDATE outbox_events SET next_attempt_at = statement_timestamp() - interval '1 second' WHERE id = ${expectedId}::uuid`;
    await publisher.publishPendingEvents();
    const afterRecovery = await prisma.outboxEvent.findUniqueOrThrow({
      where: { id: expectedId },
    });
    expect(afterRecovery.status).toBe(OutboxEventStatus.COMPLETED);
    expect(delivered).toHaveLength(1);

    // A NEW expiry deadline (after previous notification window resets) generates a distinct notificationId.
    const secondDeadline = new Date(Date.now() + 20 * 24 * 60 * 60 * 1000);
    await prisma.loyaltyProfile.update({
      where: { userId },
      data: {
        balanceExpiresAt: secondDeadline,
        lastExpiryNotificationAt: new Date(
          Date.now() - 40 * 24 * 60 * 60 * 1000,
        ),
      },
    });
    await expiration.notifyExpiringUsers();
    const allOutbox = await prisma.outboxEvent.findMany({
      where: { aggregateId: userId, type: RABBITMQ_EVENTS.POINTS_EXPIRING },
    });
    expect(allOutbox).toHaveLength(2);
    expect(new Set(allOutbox.map((e) => e.id)).size).toBe(2);
  });
});
