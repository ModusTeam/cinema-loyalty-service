import { afterAll, beforeAll, beforeEach, expect, it } from '@jest/globals';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { PrismaService } from 'src/prisma/prisma.service';
import { RewardSnapshotService } from 'src/loyalty/reward-snapshot.service';

let db: PrismaService;
let service: RewardSnapshotService;
let time: Date;
const input = () => ({
  userId: randomUUID(),
  orderId: randomUUID(),
  attemptId: randomUUID(),
  sessionId: randomUUID(),
  cashMinor: '93000',
  currency: 'UAH',
  pointsUsed: 600,
  eventType: 'PREMIERE' as const,
  gold: false,
});
let request = input();

beforeAll(() => {
  const url = process.env.INTEGRATION_DATABASE_URL;
  if (
    !url ||
    new URL(url).hostname !== '127.0.0.1' ||
    new URL(url).pathname !== '/loyalty_integration'
  )
    throw new Error('Disposable database required');
  db = new PrismaService(new ConfigService({ DATABASE_URL: url }));
  service = new RewardSnapshotService(db);
});
afterAll(async () => {
  await db.$disconnect();
});
beforeEach(async () => {
  request = input();
  time = new Date('2026-03-28T21:59:00Z');
  service.now = () => Promise.resolve(time);
  await db.loyaltyProfile.create({
    data: { userId: request.userId, tier: 'GOLD' },
  });
  await db.customerFactsProjection.create({
    data: {
      userId: request.userId,
      appliedRevision: 1,
      sourceEventId: randomUUID(),
      occurredAtUtc: time,
      lastAppliedAt: time,
      registeredAtUtc: new Date('2024-01-01Z'),
    },
  });
});
it('freezes the rate and price at prepare, starts after midnight and retains Unknown', async () => {
  const [a, b] = await Promise.all([
    service.prepare(request),
    service.prepare(request),
  ]);
  expect(a).toEqual(b);
  expect(a).toMatchObject({
    tier: 'GOLD',
    rateBps: 500,
    reward: 69,
    state: 'PREPARED',
  });
  await db.loyaltyProfile.update({
    where: { userId: request.userId },
    data: { tier: 'BRONZE' },
  });
  time = new Date('2026-03-28T22:02:00Z');
  expect(await service.prepare(request)).toEqual(a);
  await expect(
    service.prepare({ ...request, cashMinor: '92000' }),
  ).rejects.toThrow();
  const started = await service.transition({
    ...request,
    snapshotId: a.snapshotId,
    action: 'START',
  });
  expect(started.state).toBe('STARTED');
  time = new Date('2026-03-30T12:00:00Z');
  expect(
    await service.transition({
      ...request,
      snapshotId: a.snapshotId,
      action: 'EXPIRE',
    }),
  ).toEqual(started);
});
it('rejects start exactly at the deadline even across DST', async () => {
  time = new Date('2026-03-29T00:55:00Z');
  const a = await service.prepare(request);
  expect(a.startDeadline).toBe('2026-03-29T01:10:00.000Z');
  time = new Date(a.startDeadline);
  const expired = await service.transition({
    ...request,
    snapshotId: a.snapshotId,
    action: 'START',
  });
  expect(expired.state).toBe('RELEASED');
  expect(
    (await service.prepare({ ...request, attemptId: randomUUID() })).snapshotId,
  ).not.toBe(a.snapshotId);
});
it('does not infer missing customer evidence or GOLD ownership', async () => {
  await expect(
    service.prepare({ ...request, userId: randomUUID() }),
  ).rejects.toThrow();
  await expect(service.prepare({ ...request, gold: true })).rejects.toThrow();
});
it('serializes start against release and rejects a foreign owner', async () => {
  const a = await service.prepare(request);
  const owner = { ...request, snapshotId: a.snapshotId };
  await expect(
    service.transition({ ...owner, userId: randomUUID(), action: 'START' }),
  ).rejects.toThrow();
  const [start, release] = await Promise.all([
    service.transition({ ...owner, action: 'START' }),
    service.transition({ ...owner, action: 'RELEASE' }),
  ]);
  expect(start.state).toBe(release.state);
  expect(['STARTED', 'RELEASED']).toContain(start.state);
});
async function birthdayHistory(completedAtUtc = '2026-01-02T00:00:00.000000Z') {
  const { userId } = request;
  const sessionId = randomUUID();
  await db.customerFactsProjection.update({
    where: { userId },
    data: {
      dateOfBirth: new Date('2000-02-29Z'),
      dobFirstSetAtUtc: new Date('2027-01-28T22:00:00Z'),
    },
  });
  await db.purchaseCompositionFact.create({
    data: {
      userId,
      sessionId,
      eventId: randomUUID(),
      orderId: randomUUID(),
      schemaVersion: 2,
      ticketCount: 1,
      vipTicketCount: 0,
      purchasedAt: new Date('2026-01-01Z'),
      paidAmount: 1,
    },
  });
  await db.sessionCompletionFact.create({
    data: {
      sessionId,
      eventId: randomUUID(),
      revision: 1,
      schemaVersion: 1,
      completedAtUtc,
    },
  });
  return sessionId;
}
it('reserves only the remaining birthday budget, including the Kyiv leap-day anniversary', async () => {
  time = new Date('2027-02-28T21:59:00Z');
  const { userId } = request;
  await birthdayHistory();
  const a = { ...request, cashMinor: '160000', eventType: 'STANDARD' as const };
  const b = { ...a, orderId: randomUUID(), attemptId: randomUUID() };
  const results = await Promise.all([service.prepare(a), service.prepare(b)]);
  expect(results.map((r) => r.birthdayExtra).sort()).toEqual([20, 80]);
  expect(
    await db.rewardSnapshot.count({ where: { userId, birthdayGift: true } }),
  ).toBe(1);
  time = new Date('2027-02-28T22:02:00Z');
  const started = await service.transition({
    ...a,
    snapshotId: results[0].snapshotId,
    action: 'START',
  });
  expect(started.birthdayExtra).toBe(results[0].birthdayExtra);
  expect(started.state).toBe('STARTED');
});

it.each(['registration', 'date', 'refund', 'partial', 'completion'])(
  'S13 excludes late or invalid evidence: %s',
  async (reason) => {
    time = new Date('2027-02-28T10:00:00Z');
    const { userId } = request;
    const sessionId = await birthdayHistory(
      reason === 'completion' ? '2027-02-27T22:00:00.000000Z' : undefined,
    );
    if (reason === 'registration' || reason === 'date')
      await db.customerFactsProjection.update({
        where: { userId },
        data:
          reason === 'date'
            ? { dobFirstSetAtUtc: time }
            : { registeredAtUtc: new Date('2027-01-28T22:00:00.001Z') },
      });
    if (reason === 'refund' || reason === 'partial') {
      const p = await db.purchaseCompositionFact.findFirstOrThrow({
        where: { userId },
      });
      await db.refundConfirmedFact.create({
        data: {
          eventId: randomUUID(),
          refundOperationId: randomUUID(),
          purchaseId: p.eventId,
          orderId: p.orderId,
          userId,
          sessionId,
          schemaVersion: 1,
          paidAmount: reason === 'partial' ? 0.99 : 1,
          currency: 'UAH',
          confirmedAtUtc: new Date('2027-02-27T21:59:59Z'),
          fingerprint: 'x'.repeat(64),
        },
      });
    }
    expect((await service.prepare(request)).birthdayEligible).toBe(
      reason === 'partial',
    );
  },
);

it('S13 shares the annual budget after a date correction and shows the remaining gift state', async () => {
  const { userId } = request;
  time = new Date('2028-02-29T10:00:00Z');
  const status = () => service.birthdayStatus(userId);
  expect((await status()).birthdayGiftStatus).toBe('missing_date');
  await birthdayHistory();
  expect(await status()).toMatchObject({
    birthdayGiftStatus: 'available',
    birthdayRemaining: 100,
  });
  const prepare = async (cashMinor: string) => {
    const order = {
      ...request,
      orderId: randomUUID(),
      attemptId: randomUUID(),
      cashMinor,
      eventType: 'STANDARD' as const,
      pointsUsed: 0,
    };
    const result = await service.prepare(order);
    return service.transition({
      ...order,
      snapshotId: result.snapshotId,
      action: 'START',
    });
  };
  await prepare('24000');
  expect(await status()).toMatchObject({
    birthdayGiftStatus: 'reserved',
    birthdayRemaining: 88,
  });
  await db.userBonusGrant.create({
    data: { userId, grantYear: 2028, type: 'BIRTHDAY_GIFT', points: 25 },
  });
  expect(await status()).toMatchObject({
    birthdayGiftStatus: 'issued',
    birthdayRemaining: 88,
  });
  await prepare('162000');
  await db.customerFactsProjection.update({
    where: { userId },
    data: { dateOfBirth: new Date('2000-03-01Z') },
  });
  time = new Date('2028-03-01T10:00:00Z');
  expect(await prepare('40000')).toMatchObject({
    reward: 27,
    birthdayExtra: 7,
  });
  expect(await prepare('40000')).toMatchObject({
    reward: 20,
    birthdayExtra: 0,
  });
  expect(await status()).toMatchObject({
    birthdayGiftStatus: 'issued',
    birthdayRemaining: 0,
  });
  expect(
    await db.rewardSnapshot.count({ where: { userId, birthdayGift: true } }),
  ).toBe(1);
});

it.each([
  ['GOLD', '40000', 'PREMIERE', 40, 10, true],
  ['SILVER', '12000', 'STANDARD', 9, 5, false],
  ['BRONZE', '15000', 'STANDARD', 9, 5, true],
  ['BRONZE', '14999', 'STANDARD', 8, 4, false],
] as const)(
  'S13 %s, %s minor units: reserve separately from the multiplier',
  async (tier, cashMinor, eventType, reward, birthdayExtra, gift) => {
    const { userId } = request;
    const cutoff = new Date('2026-02-25T22:00Z');
    const sessionId = randomUUID();
    await db.loyaltyProfile.update({ where: { userId }, data: { tier } });
    await db.customerFactsProjection.update({
      where: { userId },
      data: {
        dateOfBirth: new Date('2000-03-28Z'),
        registeredAtUtc: cutoff,
        dobFirstSetAtUtc: cutoff,
      },
    });
    await db.purchaseCompositionFact.create({
      data: {
        userId,
        sessionId,
        eventId: randomUUID(),
        orderId: randomUUID(),
        schemaVersion: 2,
        ticketCount: 1,
        vipTicketCount: 0,
        purchasedAt: new Date('2026-03-05Z'),
        paidAmount: 100,
      },
    });
    await db.sessionCompletionFact.create({
      data: {
        sessionId,
        eventId: randomUUID(),
        revision: 1,
        schemaVersion: 1,
        completedAtUtc: '2026-03-06T10:00:00.000000Z',
      },
    });
    const prepare = () =>
      service.prepare({
        ...request,
        attemptId: randomUUID(),
        orderId: randomUUID(),
        cashMinor,
        eventType,
        pointsUsed: 0,
      });
    const result = await prepare();
    expect(result).toMatchObject({ reward, birthdayExtra });
    const row = await db.rewardSnapshot.findUniqueOrThrow({
      where: { snapshotId: result.snapshotId },
    });
    expect(row.birthdayGift).toBe(gift);
    await service.transition({ ...row, action: 'RELEASE' });
    expect((await prepare()).birthdayExtra).toBe(birthdayExtra);
    expect(
      await db.rewardSnapshot.count({
        where: { userId, releasedAt: null, birthdayGift: true },
      }),
    ).toBe(gift ? 1 : 0);
  },
);
