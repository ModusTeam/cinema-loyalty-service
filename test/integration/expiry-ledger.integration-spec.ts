import { afterAll, beforeAll, beforeEach, expect, it } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from 'src/prisma/prisma.service';
import { Prisma } from 'src/generated/prisma/client';
import {
  issuePointsSource,
  expireSourcePointsWithLedger,
  expirePointsBatchWithLedger,
  expireSourcePoints,
  debitCheckoutPoints,
  refundCheckoutPoints,
  getPointsAvailability,
  restorePoints,
} from 'src/loyalty/points-allocation';

let prisma: PrismaService;
let userId: string;
let observer: Pool;
const issuedAt = new Date('2026-01-01T10:00:00Z');
const deadline = new Date('2026-03-01T10:00:00Z');
const before = new Date('2026-02-01T10:00:00Z');

beforeAll(async () => {
  const url = process.env.INTEGRATION_DATABASE_URL;
  if (!url) throw new Error('Run through bun run test:integration');
  const parsed = new URL(url);
  if (
    parsed.hostname !== '127.0.0.1' ||
    parsed.pathname !== '/loyalty_integration' ||
    parsed.username !== 'loyalty_test'
  )
    throw new Error('Disposable database required');
  prisma = new PrismaService(new ConfigService({ DATABASE_URL: url }));
  await prisma.$connect();
  observer = new Pool({ connectionString: url, max: 2 });
  await prisma.$executeRaw`CREATE TABLE expiry_ledger_test_clock (now timestamptz(3) NOT NULL)`;
  await prisma.$executeRawUnsafe(
    'CREATE OR REPLACE FUNCTION points_decision_time() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$ SELECT now FROM expiry_ledger_test_clock $$',
  );
});
beforeEach(async () => {
  await prisma.$executeRaw`TRUNCATE point_sources, point_redemptions, loyalty_profiles, points_transactions, processed_events, expiry_ledger_test_clock CASCADE`;
  userId = randomUUID();
  await prisma.loyaltyProfile.create({
    data: { userId, balance: 100, lifetimePoints: 222 },
  });
  await prisma.$executeRaw`INSERT INTO expiry_ledger_test_clock VALUES (${before})`;
});
afterAll(async () => {
  if (!prisma) return;
  await prisma.$executeRawUnsafe(
    'CREATE OR REPLACE FUNCTION points_decision_time() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$ SELECT clock_timestamp()::timestamptz(3) $$',
  );
  await prisma.$executeRaw`DROP TABLE expiry_ledger_test_clock`;
  await prisma.$disconnect();
  await observer.end();
});
async function at(now: Date) {
  await prisma.$executeRaw`UPDATE expiry_ledger_test_clock SET now=${now}`;
}
async function source(
  amount = 100,
  expiresAt = deadline,
  sourceId = randomUUID(),
) {
  await prisma.$transaction((tx) =>
    issuePointsSource(tx, {
      userId,
      sourceId,
      sourceRef: sourceId,
      amount,
      issuedAt,
      originalExpiresAt: expiresAt,
    }),
  );
  return sourceId;
}
function command(sourceId: string) {
  return { userId, sourceId, operationId: randomUUID() };
}
async function expire(input: ReturnType<typeof command>) {
  return prisma.$transaction((tx) => expireSourcePointsWithLedger(tx, input));
}

it('retires an original source and commits its reserved EXPIRE ledger and profile together', async () => {
  const id = await source();
  await at(deadline);
  const result = await expire(command(id));
  expect(result.amount).toBe(100);
  expect(await prisma.pointsTransaction.count()).toBe(1);
  expect(await prisma.pointsTransaction.findFirst()).toMatchObject({
    id: result.entries[0].id,
    userId,
    type: 'EXPIRE',
    points: -100,
    balanceAfter: 0,
  });
  expect(
    await prisma.loyaltyProfile.findUnique({ where: { userId } }),
  ).toMatchObject({ balance: 0, lifetimePoints: 222 });
});

it.each([-1, 0, 1])(
  'uses the original deadline boundary %s ms without substituting processing time',
  async (offset) => {
    const id = await source();
    await at(new Date(deadline.getTime() + offset));
    const result = await expire(command(id));
    expect(result).toMatchObject({
      amount: offset < 0 ? 0 : 100,
      balanceBefore: 100,
      balanceAfter: offset < 0 ? 100 : 0,
    });
    expect(await prisma.pointsTransaction.count()).toBe(offset < 0 ? 0 : 1);
    if (offset >= 0) {
      expect(result.entries[0].deadline).toEqual(deadline);
      const movement = await prisma.pointsTransaction.findUniqueOrThrow({
        where: { id: result.entries[0].id },
      });
      expect(movement.createdAt).toEqual(result.decisionAt);
    }
  },
);
it('persists an integrated zero result and replays before clock or profile validation', async () => {
  const id = await source();
  const input = command(id);
  const first = await expire(input);
  expect(first).toMatchObject({
    balanceBefore: 100,
    balanceAfter: 100,
    amount: 0,
  });
  await at(new Date('2030-01-01'));
  await prisma.loyaltyProfile.update({
    where: { userId },
    data: { balance: 3 },
  });
  expect(await expire(input)).toEqual(first);
  await expect(expire({ ...input, sourceId: randomUUID() })).rejects.toThrow(
    'identity conflict',
  );
  expect(await prisma.pointsTransaction.count()).toBe(0);
});
it('retires only the unspent remainder of a bound checkout debit', async () => {
  const id = await source();
  await debit(80);
  await at(new Date('2027-01-01'));
  const result = await expire(command(id));
  expect(result).toMatchObject({
    amount: 20,
    balanceBefore: 20,
    balanceAfter: 0,
  });
  expect(result.entries[0].deadline).toEqual(deadline);
  expect(await prisma.pointSource.findFirst()).toMatchObject({
    remaining: 0,
    expired: 20n,
    spent: 80n,
  });
});
async function debit(amount = 80) {
  const input = {
    userId,
    orderId: randomUUID(),
    amount,
    idempotencyKey: randomUUID(),
  };
  expect(
    await prisma.$transaction((tx) => debitCheckoutPoints(tx, input)),
  ).toMatchObject({ success: true });
  return input;
}
async function refund(input: Awaited<ReturnType<typeof debit>>) {
  const command = { ...input, idempotencyKey: randomUUID() };
  return prisma.$transaction((tx) => refundCheckoutPoints(tx, command));
}
it.each([false, true])(
  'retires saved extension credit without double-debiting a late refund (second cycle %s)',
  async (again) => {
    const id = await source();
    const original = await debit(100);
    await at(deadline);
    expect(await refund(original)).toMatchObject({ balanceAfter: 100 });
    const second = await debit(100);
    const extension = await prisma.pointSourceExtension.findFirstOrThrow();
    await at(extension.expiresAt);
    expect(await refund(second)).toMatchObject({
      success: true,
      balanceAfter: 0,
    });
    const input = command(id);
    const result = await expire(input);
    expect(result).toMatchObject({
      amount: 100,
      balanceBefore: 0,
      balanceAfter: 0,
    });
    expect(
      await prisma.pointsTransaction.findUnique({
        where: { id: result.entries[0].id },
      }),
    ).toMatchObject({ points: -100, balanceAfter: 0 });
    await at(new Date('2030-01-01'));
    expect(await expire(input)).toEqual(result);
    if (again) {
      expect((await expire(command(id))).amount).toBe(0);
      expect(
        await prisma.pointsTransaction.count({ where: { type: 'EXPIRE' } }),
      ).toBe(1);
    }
  },
);
it.each([0, 1])(
  'refuses to bind earlier standalone expiry evidence, including zero: %s',
  async (due) => {
    const id = await source();
    if (due) await at(deadline);
    const input = command(id);
    await prisma.$transaction((tx) => expireSourcePoints(tx, input));
    await expect(expire(input)).rejects.toThrow('reconciliation required');
    if (due)
      await expect(expire(command(id))).rejects.toThrow(
        'reconciliation required',
      );
    expect(await prisma.pointsTransaction.count()).toBe(0);
  },
);
it.each([0, 50, 101])(
  'rejects an unsupported projection basis without normalizing balance %s',
  async (balance) => {
    const id = await source();
    await prisma.loyaltyProfile.update({
      where: { userId },
      data: { balance },
    });
    await at(deadline);
    await expect(expire(command(id))).rejects.toThrow(
      'reconciliation required',
    );
    expect(await prisma.pointExpiryOperation.count()).toBe(0);
    expect(
      await prisma.loyaltyProfile.findUnique({ where: { userId } }),
    ).toMatchObject({ balance });
  },
);
it('keeps unselected credited expiry in the projection during bounded restartable pages', async () => {
  await prisma.loyaltyProfile.update({
    where: { userId },
    data: { balance: 180 },
  });
  await source(100, deadline, '00000000-0000-4000-8000-000000000001');
  await source(80, deadline, '00000000-0000-4000-8000-000000000002');
  await at(deadline);
  const first = await prisma.$transaction((tx) =>
    expirePointsBatchWithLedger(tx, { userId, limit: 1 }),
  );
  expect(first.operations).toHaveLength(1);
  expect(
    await prisma.loyaltyProfile.findUnique({ where: { userId } }),
  ).toMatchObject({ balance: 80 });
  expect(
    await prisma.$transaction((tx) => getPointsAvailability(tx, { userId })),
  ).toMatchObject({ spendable: 0n, unavailable: 80n });
  await expect(debit()).rejects.toThrow('Source balance projection mismatch');
  const second = await prisma.$transaction((tx) =>
    expirePointsBatchWithLedger(tx, {
      userId,
      afterSourceId: first.nextSourceId ?? undefined,
      limit: 1,
    }),
  );
  expect(second.operations).toHaveLength(1);
  expect(
    await prisma.loyaltyProfile.findUnique({ where: { userId } }),
  ).toMatchObject({ balance: 0 });
  expect(
    await prisma.pointsTransaction.findMany({
      where: { type: 'EXPIRE' },
      orderBy: { balanceAfter: 'desc' },
    }),
  ).toMatchObject([
    { points: -100, balanceAfter: 80 },
    { points: -80, balanceAfter: 0 },
  ]);
  expect(
    (
      await prisma.$transaction((tx) =>
        expirePointsBatchWithLedger(tx, { userId }),
      )
    ).operations,
  ).toHaveLength(0);
});

it('rejects a forged zero intrinsic debit for a fully credited EXTENDED entry', async () => {
  const id = await source();
  const original = await debit(100);
  await at(deadline);
  await refund(original);
  const extension = await prisma.pointSourceExtension.findFirstOrThrow();
  await at(extension.expiresAt);
  await expect(
    prisma.$transaction(async (tx) => {
      const retired = await expireSourcePoints(tx, command(id));
      await tx.$executeRaw`INSERT INTO point_expiry_applications(user_id,operation_id,balance_before,balance_after) VALUES (${userId}::uuid,${retired.operationId}::uuid,100,100)`;
      const entry = retired.entries[0];
      await tx.pointsTransaction.create({
        data: {
          id: entry.id,
          sourceExpiryEntryId: entry.id,
          userId,
          type: 'EXPIRE',
          points: -100,
          balanceAfter: 100,
        },
      });
      await tx.$executeRaw`INSERT INTO point_expiry_entry_applications(entry_id,user_id,operation_id,profile_debit,balance_after) VALUES (${entry.id}::uuid,${userId}::uuid,${retired.operationId}::uuid,0,100)`;
    }),
  ).rejects.toThrow('Expiry ledger binding mismatch');
});

it('rejects an application marker that omitted its actual profile update', async () => {
  const id = await source();
  await at(deadline);
  await expect(
    prisma.$transaction(async (tx) => {
      const retired = await expireSourcePoints(tx, command(id));
      await tx.$executeRaw`INSERT INTO point_expiry_applications(user_id,operation_id,balance_before,balance_after) VALUES (${userId}::uuid,${retired.operationId}::uuid,100,0)`;
      const entry = retired.entries[0];
      await tx.pointsTransaction.create({
        data: {
          id: entry.id,
          sourceExpiryEntryId: entry.id,
          userId,
          type: 'EXPIRE',
          points: -100,
          balanceAfter: 0,
        },
      });
      await tx.$executeRaw`INSERT INTO point_expiry_entry_applications(entry_id,user_id,operation_id,profile_debit,balance_after) VALUES (${entry.id}::uuid,${userId}::uuid,${retired.operationId}::uuid,100,0)`;
    }),
  ).rejects.toThrow('Expiry projection end state mismatch');
});
it.each([false, true])(
  'rejects attachment of a matching historical ledger even after a mutable update: %s',
  async (touch) => {
    const id = await source();
    const reserved = randomUUID();
    await prisma.pointsTransaction.create({
      data: {
        id: reserved,
        userId,
        type: 'EXPIRE',
        points: -100,
        balanceAfter: 0,
      },
    });
    await at(deadline);
    await expect(
      prisma.$transaction(async (tx) => {
        if (touch)
          await tx.pointsTransaction.update({
            where: { id: reserved },
            data: { description: 'touched in current transaction' },
          });
        const input = command(id);
        await tx.$executeRaw`INSERT INTO point_expiry_operations(user_id,operation_id,source_id,decision_at,amount) VALUES(${userId}::uuid,${input.operationId}::uuid,${id}::uuid,${deadline},100)`;
        await tx.$executeRaw`INSERT INTO point_expiry_entries(id,user_id,operation_id,source_id,bucket,amount,deadline,credit_watermark) VALUES(${reserved}::uuid,${userId}::uuid,${input.operationId}::uuid,${id}::uuid,'ORIGINAL',100,${deadline},0)`;
        await tx.$executeRaw`INSERT INTO point_expiry_applications(user_id,operation_id,balance_before,balance_after) VALUES(${userId}::uuid,${input.operationId}::uuid,100,0)`;
        await tx.$executeRaw`INSERT INTO point_expiry_entry_applications(entry_id,user_id,operation_id,profile_debit,balance_after) VALUES(${reserved}::uuid,${userId}::uuid,${input.operationId}::uuid,100,0)`;
        await tx.loyaltyProfile.update({
          where: { userId },
          data: { balance: 0 },
        });
      }),
    ).rejects.toThrow('Expiry ledger binding mismatch');
  },
);
it.each([false, true])(
  'allows subsequent bound debit/refund in the same caller transaction after expiry: %s',
  async (alsoRefund) => {
    await prisma.loyaltyProfile.update({
      where: { userId },
      data: { balance: 200 },
    });
    const a = await source();
    await source(100, new Date('2026-06-01'));
    await at(deadline);
    const input = {
      userId,
      orderId: randomUUID(),
      amount: 80,
      idempotencyKey: randomUUID(),
    };
    const saved = await prisma.$transaction(async (tx) => {
      const result = await expireSourcePointsWithLedger(tx, command(a));
      expect(await debitCheckoutPoints(tx, input)).toMatchObject({
        success: true,
        balanceAfter: 20,
      });
      if (alsoRefund)
        expect(
          await refundCheckoutPoints(tx, {
            ...input,
            idempotencyKey: randomUUID(),
          }),
        ).toMatchObject({ success: true, balanceAfter: 100 });
      return result;
    });
    expect(saved).toMatchObject({ balanceAfter: 100 });
    expect(
      await prisma.loyaltyProfile.findUnique({ where: { userId } }),
    ).toMatchObject({ balance: alsoRefund ? 100 : 20 });
  },
);

it('rejects future issuance and an aggregate beyond int32 before retiring any source', async () => {
  const id = await source();
  await at(new Date('2025-12-31'));
  await expect(expire(command(id))).rejects.toThrow('reconciliation required');
  await at(deadline);
  await source(2147483647);
  await prisma.loyaltyProfile.update({
    where: { userId },
    data: { balance: 2147483647 },
  });
  await expect(expire(command(id))).rejects.toThrow('reconciliation required');
  expect(await prisma.pointExpiryOperation.count()).toBe(0);
});
it('supports the full positive int32 source and nominal negative ledger quantity', async () => {
  await prisma.loyaltyProfile.update({
    where: { userId },
    data: { balance: 2147483647 },
  });
  const id = await source(2147483647);
  await at(deadline);
  const result = await expire(command(id));
  expect(result).toMatchObject({ amount: 2147483647, balanceAfter: 0 });
  expect(
    await prisma.pointsTransaction.findUnique({
      where: { id: result.entries[0].id },
    }),
  ).toMatchObject({ points: -2147483647, balanceAfter: 0 });
});
it.each(['repeatable read', 'serializable'] as const)(
  'rejects non-READ COMMITTED caller isolation: %s',
  async (isolation) => {
    const id = await source();
    const level =
      isolation === 'serializable'
        ? Prisma.TransactionIsolationLevel.Serializable
        : Prisma.TransactionIsolationLevel.RepeatableRead;
    await expect(
      prisma.$transaction(
        (tx) => expireSourcePointsWithLedger(tx, command(id)),
        { isolationLevel: level },
      ),
    ).rejects.toThrow('Read committed transaction required');
    expect(await prisma.pointExpiryOperation.count()).toBe(0);
  },
);
it('rejects a root client and unknown source without financial writes', async () => {
  await expect(
    expireSourcePointsWithLedger(prisma, command(randomUUID())),
  ).rejects.toThrow('Interactive transaction required');
  await expect(expire(command(randomUUID()))).rejects.toThrow(
    'reconciliation required',
  );
  expect(await prisma.pointsTransaction.count()).toBe(0);
});
it.each(['retirement', 'header', 'ledger', 'profile'] as const)(
  'rolls back all state after an injected %s failure',
  async (seam) => {
    const id = await source();
    await at(deadline);
    const targets = {
      retirement: 'AFTER INSERT ON point_expiry_entries',
      header: 'AFTER INSERT ON point_expiry_applications',
      ledger: 'AFTER INSERT ON points_transactions',
      profile: 'AFTER UPDATE ON loyalty_profiles',
    };
    await prisma.$executeRawUnsafe(
      "CREATE FUNCTION expiry_ledger_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'expiry-ledger-fault'; END $$",
    );
    await prisma.$executeRawUnsafe(
      `CREATE TRIGGER expiry_ledger_fault ${targets[seam]} FOR EACH ROW EXECUTE FUNCTION expiry_ledger_fault()`,
    );
    try {
      await expect(expire(command(id))).rejects.toThrow('expiry-ledger-fault');
    } finally {
      const tables = {
        retirement: 'point_expiry_entries',
        header: 'point_expiry_applications',
        ledger: 'points_transactions',
        profile: 'loyalty_profiles',
      };
      await prisma.$executeRawUnsafe(
        `DROP TRIGGER expiry_ledger_fault ON ${tables[seam]}`,
      );
      await prisma.$executeRaw`DROP FUNCTION expiry_ledger_fault()`;
    }
    expect(await prisma.pointSource.findFirst()).toMatchObject({
      remaining: 100,
      expired: 0n,
    });
    expect(await prisma.pointExpiryOperation.count()).toBe(0);
    expect(await prisma.pointExpiryApplication.count()).toBe(0);
    expect(await prisma.pointExpiryEntryApplication.count()).toBe(0);
    expect(await prisma.pointsTransaction.count()).toBe(0);
    expect(
      await prisma.loyaltyProfile.findUnique({ where: { userId } }),
    ).toMatchObject({ balance: 100 });
  },
);
it('rolls back a reserved evidence UUID collision instead of choosing another ledger identity', async () => {
  const id = await source();
  await at(deadline);
  await prisma.$executeRawUnsafe(
    "CREATE FUNCTION expiry_ledger_collision() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO points_transactions(id,user_id,type,points,balance_after) VALUES(NEW.id,NEW.user_id,'EXPIRE',-1,0); RETURN NEW; END $$",
  );
  await prisma.$executeRaw`CREATE TRIGGER expiry_ledger_collision BEFORE INSERT ON point_expiry_entries FOR EACH ROW EXECUTE FUNCTION expiry_ledger_collision()`;
  try {
    await expect(expire(command(id))).rejects.toThrow();
  } finally {
    await prisma.$executeRaw`DROP TRIGGER expiry_ledger_collision ON point_expiry_entries`;
    await prisma.$executeRaw`DROP FUNCTION expiry_ledger_collision()`;
  }
  expect(await prisma.pointExpiryOperation.count()).toBe(0);
  expect(await prisma.pointsTransaction.count()).toBe(0);
  expect(await prisma.pointSource.findFirst()).toMatchObject({
    remaining: 100,
    expired: 0n,
  });
});
it.each(['entry', 'header', 'ledger', 'counter'] as const)(
  'protects integrated immutable %s facts',
  async (target) => {
    const id = await source();
    await at(deadline);
    const result = await expire(command(id));
    const entry = result.entries[0];
    const writes = {
      entry: () =>
        prisma.$executeRaw`UPDATE point_expiry_entry_applications SET profile_debit=0 WHERE entry_id=${entry.id}::uuid`,
      header: () =>
        prisma.$executeRaw`UPDATE point_expiry_applications SET balance_after=100 WHERE operation_id=${result.operationId}::uuid`,
      ledger: () =>
        prisma.pointsTransaction.update({
          where: { id: entry.id },
          data: { points: -1 },
        }),
      counter: () =>
        prisma.$executeRaw`UPDATE point_expiry_operations SET applied=0 WHERE operation_id=${result.operationId}::uuid`,
    };
    await expect(writes[target]()).rejects.toThrow();
    expect(
      await expire({ userId, sourceId: id, operationId: result.operationId }),
    ).toEqual(result);
  },
);
it('refuses direct back-binding of an old standalone zero decision', async () => {
  const id = await source();
  const old = await prisma.$transaction((tx) =>
    expireSourcePoints(tx, command(id)),
  );
  await expect(
    prisma.$executeRaw`INSERT INTO point_expiry_applications(user_id,operation_id,balance_before,balance_after) VALUES(${userId}::uuid,${old.operationId}::uuid,100,100)`,
  ).rejects.toThrow('same transaction');
});
it.each([
  'owner',
  'type',
  'quantity',
  'balance',
  'operation',
  'excess-debit',
  'incomplete',
] as const)('rejects direct database binding attack: %s', async (attack) => {
  const id = await source();
  await at(deadline);
  await expect(
    prisma.$transaction(async (tx) => {
      const retired = await expireSourcePoints(tx, command(id));
      await tx.$executeRaw`INSERT INTO point_expiry_applications(user_id,operation_id,balance_before,balance_after) VALUES (${userId}::uuid,${retired.operationId}::uuid,100,0)`;
      if (attack === 'incomplete') return;
      const entry = retired.entries[0];
      await tx.pointsTransaction.create({
        data: {
          id: entry.id,
          sourceExpiryEntryId: entry.id,
          userId: attack === 'owner' ? randomUUID() : userId,
          type: attack === 'type' ? 'REFUND' : 'EXPIRE',
          points: attack === 'quantity' ? -99 : -100,
          balanceAfter: attack === 'balance' ? 1 : 0,
        },
      });
      await tx.$executeRaw`INSERT INTO point_expiry_entry_applications(entry_id,user_id,operation_id,profile_debit,balance_after)
      VALUES(${entry.id}::uuid,${userId}::uuid,${attack === 'operation' ? randomUUID() : retired.operationId}::uuid,${attack === 'excess-debit' ? 101 : 100},0)`;
    }),
  ).rejects.toThrow();
  expect(await prisma.pointExpiryOperation.count()).toBe(0);
  expect(await prisma.pointsTransaction.count()).toBe(0);
});
it('processes credited original and never-credited expired extension sources together', async () => {
  const a = await source();
  const original = await debit(100);
  await at(deadline);
  await refund(original);
  const next = await debit(100);
  const extension = await prisma.pointSourceExtension.findFirstOrThrow();
  await at(extension.expiresAt);
  await refund(next);
  const bDeadline = new Date('2026-06-01');
  const b = randomUUID();
  await prisma.$transaction(async (tx) => {
    await issuePointsSource(tx, {
      userId,
      sourceId: b,
      sourceRef: b,
      amount: 40,
      issuedAt: extension.expiresAt,
      originalExpiresAt: bDeadline,
    });
    await tx.loyaltyProfile.update({
      where: { userId },
      data: { balance: { increment: 40 } },
    });
  });
  await at(bDeadline);
  const result = await prisma.$transaction((tx) =>
    expirePointsBatchWithLedger(tx, { userId }),
  );
  expect(result.operations).toHaveLength(2);
  expect(
    result.operations.find((op) => op.sourceId === a)?.entries[0],
  ).toMatchObject({ amount: 100, profileDebit: 0 });
  expect(
    result.operations.find((op) => op.sourceId === b)?.entries[0],
  ).toMatchObject({ amount: 40, profileDebit: 40 });
  expect(
    await prisma.loyaltyProfile.findUnique({ where: { userId } }),
  ).toMatchObject({ balance: 0 });
  expect(
    await prisma.$transaction((tx) => getPointsAvailability(tx, { userId })),
  ).toMatchObject({ accountingRemainder: 0n, spendable: 0n });
});
it.each([500, 501, 1001])(
  'retires %s sources through bounded pages and restart',
  async (count) => {
    await prisma.loyaltyProfile.update({
      where: { userId },
      data: { balance: count },
    });
    await prisma.$transaction(
      async (tx) => {
        for (let i = 0; i < count; i++) {
          const id = randomUUID();
          await issuePointsSource(tx, {
            userId,
            sourceId: id,
            sourceRef: id,
            amount: 1,
            issuedAt,
            originalExpiresAt: deadline,
          });
        }
      },
      { timeout: 60000 },
    );
    await at(deadline);
    let processed = 0;
    let cursor: string | undefined;
    do {
      const result = await prisma.$transaction(
        (tx) =>
          expirePointsBatchWithLedger(tx, { userId, afterSourceId: cursor }),
        { timeout: 60000 },
      );
      expect(result.operations.length).toBeLessThanOrEqual(500);
      processed += result.operations.length;
      cursor = result.nextSourceId ?? undefined;
    } while (cursor);
    expect(processed).toBe(count);
    expect(await prisma.pointsTransaction.count()).toBe(count);
    expect(
      await prisma.loyaltyProfile.findUnique({ where: { userId } }),
    ).toMatchObject({ balance: 0 });
  },
  90000,
);

async function waitBlocked() {
  const until = Date.now() + 5000;
  do {
    const result = await observer.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%loyalty_profiles%'",
    );
    if (result.rows[0].count > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  } while (Date.now() < until);
  throw new Error('Expected an observed PostgreSQL profile lock waiter');
}
async function overlap<A, B>(
  firstOp: (tx: Prisma.TransactionClient) => Promise<A>,
  secondOp: (tx: Prisma.TransactionClient) => Promise<B>,
  between?: () => Promise<void>,
) {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let ready = () => {};
  const locked = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const first = prisma.$transaction(
    async (tx) => {
      const result = await firstOp(tx);
      ready();
      await gate;
      return result;
    },
    { timeout: 15000 },
  );
  await locked;
  if (between) await between();
  const second = prisma.$transaction(secondOp, { timeout: 15000 });
  try {
    await waitBlocked();
  } finally {
    release();
  }
  return Promise.all([first, second]);
}
it.each([true, false])(
  'serializes concurrent expiry with %s identity replay',
  async (same) => {
    const id = await source();
    await at(deadline);
    const input = command(id);
    const results = await overlap(
      (tx) => expireSourcePointsWithLedger(tx, input),
      (tx) => expireSourcePointsWithLedger(tx, same ? input : command(id)),
    );
    expect(results[0].amount).toBe(100);
    if (same) expect(results[1]).toEqual(results[0]);
    else
      expect(results[1]).toMatchObject({
        amount: 0,
        balanceBefore: 0,
        balanceAfter: 0,
      });
    expect(await prisma.pointsTransaction.count()).toBe(1);
  },
);
it.each(['debit-first', 'expiry-first'] as const)(
  'serializes debit/expiry with an actual lock barrier: %s',
  async (order) => {
    const id = await source();
    const input = {
      userId,
      orderId: randomUUID(),
      amount: 80,
      idempotencyKey: randomUUID(),
    };
    if (order === 'debit-first') {
      await overlap(
        (tx) => debitCheckoutPoints(tx, input),
        (tx) => expireSourcePointsWithLedger(tx, command(id)),
        () => at(deadline),
      );
      expect(await prisma.pointSource.findFirst()).toMatchObject({
        remaining: 0,
        spent: 80n,
        expired: 20n,
      });
    } else {
      await at(deadline);
      const results = await overlap(
        (tx) => expireSourcePointsWithLedger(tx, command(id)),
        (tx) => debitCheckoutPoints(tx, input),
      );
      expect(results[1]).toMatchObject({ success: false, balanceAfter: 0 });
      expect(await prisma.pointSource.findFirst()).toMatchObject({
        remaining: 0,
        expired: 100n,
        spent: 0n,
      });
    }
    expect(
      await prisma.loyaltyProfile.findUnique({ where: { userId } }),
    ).toMatchObject({ balance: 0 });
  },
);
it.each(['refund-first', 'expiry-first'] as const)(
  'serializes late refund/restoration with expiry: %s',
  async (order) => {
    const id = await source();
    const original = await debit(100);
    await at(deadline);
    await refund(original);
    const next = await debit(100);
    const extension = await prisma.pointSourceExtension.findFirstOrThrow();
    await at(extension.expiresAt);
    const compensation = { ...next, idempotencyKey: randomUUID() };
    const restore = (tx: Prisma.TransactionClient) =>
      refundCheckoutPoints(tx, compensation);
    const retire = (tx: Prisma.TransactionClient) =>
      expireSourcePointsWithLedger(tx, command(id));
    if (order === 'refund-first') await overlap(restore, retire);
    else await overlap(retire, restore);
    await expire(command(id));
    expect(
      await prisma.pointsTransaction.count({ where: { type: 'EXPIRE' } }),
    ).toBe(1);
    expect(await prisma.pointSource.findFirst()).toMatchObject({
      remaining: 0,
      extendedRemaining: 0,
      expired: 100n,
    });
    expect(
      await prisma.loyaltyProfile.findUnique({ where: { userId } }),
    ).toMatchObject({ balance: 0 });
  },
);

it('replays an applied expiry before a new late credit and retires the new watermark separately', async () => {
  await prisma.loyaltyProfile.update({
    where: { userId },
    data: { balance: 200 },
  });
  const id = await source(200);
  const firstDebit = await debit(100);
  const pendingDebit = await debit(100);
  await at(deadline);
  await refund(firstDebit);
  const extendedDebit = await debit(100);
  const extension = await prisma.pointSourceExtension.findFirstOrThrow();
  await at(extension.expiresAt);
  await refund(extendedDebit);
  const input = command(id);
  const first = await expire(input);
  expect(first).toMatchObject({
    amount: 100,
    balanceBefore: 0,
    balanceAfter: 0,
  });
  await refund(pendingDebit);
  expect(await expire(input)).toEqual(first);
  expect(await prisma.pointSource.findFirst()).toMatchObject({
    remaining: 100,
    extendedRemaining: 100,
  });
  const next = await expire(command(id));
  expect(next).toMatchObject({
    amount: 100,
    balanceBefore: 0,
    balanceAfter: 0,
  });
  expect(next.entries[0].creditWatermark).toBeGreaterThan(
    first.entries[0].creditWatermark,
  );
  expect(
    await prisma.pointsTransaction.count({ where: { type: 'EXPIRE' } }),
  ).toBe(2);
  expect(await prisma.pointSource.findFirst()).toMatchObject({
    remaining: 0,
    spent: 300n,
    restored: 300n,
    expired: 200n,
  });
});
it('replays saved financial evidence without calling a fresh decision clock', async () => {
  const id = await source();
  const input = command(id);
  const first = await expire(input);
  await prisma.$executeRawUnsafe(
    "CREATE OR REPLACE FUNCTION points_decision_time() RETURNS timestamptz LANGUAGE plpgsql VOLATILE AS $$ BEGIN RAISE EXCEPTION 'fresh-clock-forbidden'; END $$",
  );
  try {
    expect(await expire(input)).toEqual(first);
  } finally {
    await prisma.$executeRawUnsafe(
      'CREATE OR REPLACE FUNCTION points_decision_time() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$ SELECT now FROM expiry_ledger_test_clock $$',
    );
  }
});
it('rejects an implicitly dropped original remainder even after a valid bound refund', async () => {
  const id = await source();
  const input = await debit(80);
  await at(deadline);
  // Model an external projection change whose financial provenance is unknown.
  await prisma.loyaltyProfile.update({
    where: { userId },
    data: { balance: 0 },
  });
  expect(await refund(input)).toMatchObject({
    success: true,
    balanceAfter: 80,
  });
  await expect(expire(command(id))).rejects.toThrow('reconciliation required');
  expect(await prisma.pointExpiryOperation.count()).toBe(0);
  expect(await prisma.pointSource.findFirst()).toMatchObject({
    remaining: 100,
    extendedRemaining: 80,
    expired: 0n,
  });
});
it.each(['restore-first', 'expiry-first'] as const)(
  'preserves standalone restoration while rejecting unsupported mixed context: %s',
  async (order) => {
    const id = await source();
    await debit(100);
    const redemption = await prisma.pointRedemption.findFirstOrThrow();
    await at(deadline);
    const restore = (tx: Prisma.TransactionClient) =>
      restorePoints(tx, {
        userId,
        redemptionId: redemption.redemptionId,
        restorationId: randomUUID(),
      });
    const retire = (tx: Prisma.TransactionClient) =>
      expireSourcePointsWithLedger(tx, command(id));
    if (order === 'restore-first')
      await expect(overlap(restore, retire)).rejects.toThrow(
        'reconciliation required',
      );
    else await overlap(retire, restore);
    await expect(expire(command(id))).rejects.toThrow(
      'reconciliation required',
    );
    expect(await prisma.pointRestoration.count()).toBe(1);
    expect(
      await prisma.pointsTransaction.count({ where: { type: 'EXPIRE' } }),
    ).toBe(0);
    expect(await prisma.pointSource.findFirst()).toMatchObject({
      remaining: 100,
      restored: 100n,
    });
  },
);
it('rolls back an interrupted page and restarts without losing either source', async () => {
  await prisma.loyaltyProfile.update({
    where: { userId },
    data: { balance: 2 },
  });
  await source(1);
  await source(1);
  await at(deadline);
  await expect(
    prisma.$transaction(async (tx) => {
      const page = await expirePointsBatchWithLedger(tx, { userId, limit: 1 });
      expect(page.operations).toHaveLength(1);
      throw new Error('caller-interrupted-before-commit');
    }),
  ).rejects.toThrow('caller-interrupted-before-commit');
  expect(await prisma.pointsTransaction.count()).toBe(0);
  expect(await prisma.pointExpiryOperation.count()).toBe(0);
  const completed = await prisma.$transaction((tx) =>
    expirePointsBatchWithLedger(tx, { userId }),
  );
  expect(completed.operations).toHaveLength(2);
  expect(
    await prisma.loyaltyProfile.findUnique({ where: { userId } }),
  ).toMatchObject({ balance: 0 });
});
it('forbids assigning insert-only expiry origin to an old ledger through UPDATE', async () => {
  const id = await source();
  const reserved = randomUUID();
  await prisma.pointsTransaction.create({
    data: {
      id: reserved,
      userId,
      type: 'EXPIRE',
      points: -100,
      balanceAfter: 0,
    },
  });
  await at(deadline);
  await expect(
    prisma.$transaction(async (tx) => {
      const input = command(id);
      await tx.$executeRaw`INSERT INTO point_expiry_operations(user_id,operation_id,source_id,decision_at,amount) VALUES(${userId}::uuid,${input.operationId}::uuid,${id}::uuid,${deadline},100)`;
      await tx.$executeRaw`INSERT INTO point_expiry_entries(id,user_id,operation_id,source_id,bucket,amount,deadline,credit_watermark) VALUES(${reserved}::uuid,${userId}::uuid,${input.operationId}::uuid,${id}::uuid,'ORIGINAL',100,${deadline},0)`;
      await tx.pointsTransaction.update({
        where: { id: reserved },
        data: { sourceExpiryEntryId: reserved },
      });
    }),
  ).rejects.toThrow('insert-only');
});

it('rejects a constant offset in saved header and ledger balances', async () => {
  const id = await source();
  await at(deadline);
  await expect(
    prisma.$transaction(async (tx) => {
      const retired = await expireSourcePoints(tx, command(id));
      const entry = retired.entries[0];
      await tx.$executeRaw`INSERT INTO point_expiry_applications(user_id,operation_id,balance_before,balance_after) VALUES(${userId}::uuid,${retired.operationId}::uuid,200,100)`;
      await tx.pointsTransaction.create({
        data: {
          id: entry.id,
          sourceExpiryEntryId: entry.id,
          userId,
          type: 'EXPIRE',
          points: -100,
          balanceAfter: 100,
        },
      });
      await tx.$executeRaw`INSERT INTO point_expiry_entry_applications(entry_id,user_id,operation_id,profile_debit,balance_after) VALUES(${entry.id}::uuid,${userId}::uuid,${retired.operationId}::uuid,100,100)`;
      await tx.loyaltyProfile.update({
        where: { userId },
        data: { balance: 0 },
      });
    }),
  ).rejects.toThrow('Expiry application balance before mismatch');
});
it.each([false, true])(
  'rechecks a later application after an earlier deferred check was already consumed, savepoint %s',
  async (savepoint) => {
    await prisma.loyaltyProfile.update({
      where: { userId },
      data: { balance: 200 },
    });
    const a = await source();
    const b = await source();
    await at(deadline);
    await expect(
      prisma.$transaction(async (tx) => {
        await expireSourcePointsWithLedger(tx, {
          userId,
          sourceId: a,
          operationId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
        });
        await tx.$executeRaw`SET CONSTRAINTS point_expiry_projection_complete IMMEDIATE`;
        await tx.$executeRaw`SET CONSTRAINTS point_expiry_projection_complete DEFERRED`;
        const retired = await expireSourcePoints(tx, {
          userId,
          sourceId: b,
          operationId: '00000000-0000-4000-8000-000000000001',
        });
        const entry = retired.entries[0];
        if (savepoint)
          await tx.$executeRaw`SAVEPOINT expiry_application_binding`;
        await tx.$executeRaw`INSERT INTO point_expiry_applications(user_id,operation_id,balance_before,balance_after) VALUES(${userId}::uuid,${retired.operationId}::uuid,100,0)`;
        await tx.pointsTransaction.create({
          data: {
            id: entry.id,
            sourceExpiryEntryId: entry.id,
            userId,
            type: 'EXPIRE',
            points: -100,
            balanceAfter: 0,
          },
        });
        await tx.$executeRaw`INSERT INTO point_expiry_entry_applications(entry_id,user_id,operation_id,profile_debit,balance_after) VALUES(${entry.id}::uuid,${userId}::uuid,${retired.operationId}::uuid,100,0)`;
        if (savepoint)
          await tx.$executeRaw`RELEASE SAVEPOINT expiry_application_binding`;
      }),
    ).rejects.toThrow('Expiry projection end state mismatch');
  },
);

it('rejects a caller-supplied backwards application sequence', async () => {
  const id = await source();
  await at(deadline);
  await expect(
    prisma.$transaction(async (tx) => {
      await expireSourcePointsWithLedger(tx, command(id));
      const zero = await expireSourcePoints(tx, command(id));
      await tx.$executeRaw`INSERT INTO point_expiry_applications(application_sequence,user_id,operation_id,balance_before,balance_after)
      OVERRIDING SYSTEM VALUE VALUES(0,${userId}::uuid,${zero.operationId}::uuid,0,0)`;
    }),
  ).rejects.toThrow('sequence must be generated');
});

it('allows valid later expiry after checking and deferring an earlier projection event', async () => {
  await prisma.loyaltyProfile.update({
    where: { userId },
    data: { balance: 200 },
  });
  const a = await source();
  const b = await source();
  await at(deadline);
  await prisma.$transaction(async (tx) => {
    await expireSourcePointsWithLedger(tx, {
      userId,
      sourceId: a,
      operationId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
    });
    await tx.$executeRaw`SET CONSTRAINTS point_expiry_projection_complete IMMEDIATE`;
    await tx.$executeRaw`SET CONSTRAINTS point_expiry_projection_complete DEFERRED`;
    await expireSourcePointsWithLedger(tx, {
      userId,
      sourceId: b,
      operationId: '00000000-0000-4000-8000-000000000001',
    });
  });
  expect(
    await prisma.loyaltyProfile.findUnique({ where: { userId } }),
  ).toMatchObject({ balance: 0 });
  expect(await prisma.pointsTransaction.count()).toBe(2);
});
it('requires application sequence growth even if a sequence value is moved backwards', async () => {
  const id = await source();
  await at(deadline);
  const [seed] = await prisma.$queryRaw<
    Array<{ value: bigint }>
  >`SELECT last_value AS value FROM point_expiry_applications_application_sequence_seq`;
  try {
    await expect(
      prisma.$transaction(async (tx) => {
        await expireSourcePointsWithLedger(tx, command(id));
        const zero = await expireSourcePoints(tx, command(id));
        await tx.$queryRaw`SELECT setval('point_expiry_applications_application_sequence_seq',1,false)`;
        await tx.$executeRaw`INSERT INTO point_expiry_applications(user_id,operation_id,balance_before,balance_after) VALUES(${userId}::uuid,${zero.operationId}::uuid,0,0)`;
      }),
    ).rejects.toThrow('sequence must increase');
  } finally {
    await prisma.$queryRaw`SELECT setval('point_expiry_applications_application_sequence_seq',${seed.value + 1n},true)`;
  }
});

it('rejects an orphan marked financial ledger without an application binding', async () => {
  const id = await source();
  await at(deadline);
  const retired = await prisma.$transaction((tx) =>
    expireSourcePoints(tx, command(id)),
  );
  const entry = retired.entries[0];
  await expect(
    prisma.pointsTransaction.create({
      data: {
        id: entry.id,
        sourceExpiryEntryId: entry.id,
        userId,
        type: 'EXPIRE',
        points: -100,
        balanceAfter: 0,
      },
    }),
  ).rejects.toThrow();
  expect(await prisma.pointsTransaction.count()).toBe(0);
  expect(
    await prisma.loyaltyProfile.findUnique({ where: { userId } }),
  ).toMatchObject({ balance: 100 });
});
