import { expect, it } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
import { importDemoFacts } from '../../src/tools/import-demo-facts';
import { replayDemo } from '../../src/tools/replay-demo';
import { checkEconomy } from '../../src/tools/check-economy';

function demoFacts() {
  const users = Array.from({ length: 100 }, () => randomUUID());
  const customerEvents = users.flatMap((userId, i) => {
    const registered = {
      schemaVersion: 1,
      eventId: randomUUID(),
      userId,
      revision: 1,
      kind: 'Registered',
      occurredAtUtc: '2025-01-01T00:00:00.000Z',
      registeredAtUtc: '2025-01-01T00:00:00.000Z',
      dateOfBirth: null,
      dobFirstSetAtUtc: null,
      previousDateOfBirth: null,
      correctionOperationId: null,
    };
    const dob = '2025-01-02T00:00:00.000Z';
    return i >= 80
      ? [registered]
      : [
          registered,
          {
            ...registered,
            eventId: randomUUID(),
            revision: 2,
            kind: 'DateOfBirthSet',
            occurredAtUtc: dob,
            dobFirstSetAtUtc: dob,
            dateOfBirth: '1995-06-10',
          },
        ];
  });
  const session = (day: string) => ({
    sessionId: randomUUID(),
    eventId: randomUUID(),
    completedAtUtc: day + 'T15:00:00.000000Z',
  });
  const historySession = session('2025-02-01');
  const completedSessions = Array.from({ length: 700 }, () =>
    session('2025-03-01'),
  );
  const orders = Array.from({ length: 2000 }, (_, i) => ({
    key: 'order-' + i,
    orderId: randomUUID(),
    userId: users[i % users.length],
    category: i === 0 ? 'refunded' : i < 1430 ? 'failed' : 'expired',
    sessionId: completedSessions[i % 700].sessionId,
    attemptId: i < 1430 ? randomUUID() : null,
    bookingTimeUtc: '2025-03-01T10:00:00.000Z',
    sessionEndUtc: '2025-03-01T15:00:00.000Z',
    eventType: 'STANDARD',
    ticketCount: 1,
    vipTicketCount: 0,
    cashPaid: 200,
    pointsUsed: i === 0 ? 25 : 0,
    goldApplied: false,
    debitKey: i === 0 ? randomUUID() : null,
    refundKey: i === 0 ? randomUUID() : null,
    refunded: i === 0,
    refundAtUtc: i === 0 ? '2025-03-01T11:00:00.000Z' : null,
    refundOperationId: i === 0 ? randomUUID() : null,
  }));
  return {
    referenceTimeUtc: '2025-03-02T00:00:00.000Z',
    customerEvents,
    completedSessions,
    cancelledSessionIds: Array.from({ length: 25 }, () => randomUUID()),
    orders,
    historySessions: [historySession],
    history: [
      {
        ...orders[1],
        userId: users[0],
        category: 'paid_completed',
        cashPaid: 1000,
        key: 'history',
        orderId: randomUUID(),
        attemptId: randomUUID(),
        bookingTimeUtc: '2025-02-01T10:00:00.000Z',
        sessionId: historySession.sessionId,
        sessionEndUtc: historySession.completedAtUtc,
      },
    ],
  };
}

it('replays paid orders exactly once and rejects inconsistent balances before activation', async () => {
  const url = new URL(process.env.DEMO_INTEGRATION_URL ?? '');
  if (
    url.hostname !== '127.0.0.1' ||
    url.username !== 'loyalty_test' ||
    url.pathname !== '/loyalty_demo_test' ||
    url.search
  )
    throw new Error('Disposable demo database required');
  const original = process.env.DATABASE_URL;
  const dir = await mkdtemp(join(tmpdir(), 'loyalty-replay-'));
  const file = join(dir, 'facts.json');
  const db = new Client({ connectionString: url.href });
  const facts = demoFacts();
  try {
    process.env.DATABASE_URL = url.href;
    await db.connect();
    await writeFile(file, JSON.stringify(facts));
    const args = ['--facts', file];
    await importDemoFacts(args);
    await replayDemo(args);
    const balances = async () =>
      (
        await db.query<{ balance: number }>(
          'SELECT balance FROM loyalty_profiles ORDER BY user_id',
        )
      ).rows;
    const before = await balances();
    expect(before).toHaveLength(100);
    expect(before.filter((row) => row.balance > 0)).toHaveLength(1);
    await replayDemo(args);
    expect(await balances()).toEqual(before);
    expect(
      (await db.query('SELECT order_id FROM purchase_composition_facts'))
        .rowCount,
    ).toBe(2);
    expect(
      (
        await db.query(
          'SELECT debit_id FROM checkout_debits WHERE refund_id IS NOT NULL',
        )
      ).rowCount,
    ).toBe(1);
    await checkEconomy();
    await db.query(
      'UPDATE loyalty_profiles SET balance = balance + 1 WHERE user_id = $1',
      [facts.orders[0].userId],
    );
    await expect(checkEconomy()).rejects.toThrow(
      'Source expiry reconciliation required: unsupported projection basis',
    );
  } finally {
    process.env.DATABASE_URL = original;
    await db.end();
    await rm(dir, { recursive: true, force: true });
  }
}, 120_000);
