import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { createHmac, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from 'src/prisma/prisma.service';
import { LoyaltyExpirationService } from 'src/loyalty/loyalty-expiration.service';
import {
  SourceAccounting,
  issuePointsSource,
  debitCheckoutPoints,
} from 'src/loyalty/points-allocation';
import { z } from 'zod';
import { Pool } from 'pg';
import Redis from 'ioredis';
import { connect } from 'amqplib';
import { EventPatternType } from 'src/loyalty/enums/loyalty.enums';
import { inboundDeliveryId } from 'src/loyalty/consumers/rmq-delivery.service';

// cinema-platform-back domain enums; order and ticket states are distinct.
const OrderStatus = {
  Pending: 0,
  Paid: 1,
  Failed: 2,
  Cancelled: 3,
  PaymentOutcomeUnknown: 5,
};
const TicketStatus = { Valid: 0, Refunded: 2, Reserved: 3, Released: 4 };

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Run bun run test:transports (${name} missing)`);
  return value;
}

async function eventually(
  check: () => Promise<boolean>,
  label: string,
  timeoutMs = 20000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Timed out: ${label}`);
}

describe('Monolith HTTP → loyalty gRPC/RabbitMQ → achievement delivery', () => {
  let monolith: Pool;
  let loyalty: Pool;
  let redis: Redis;
  let firstOrder: string;
  let secondOrder: string;
  let declinedGoldOrder: string;
  let paidGoldOrder: string;
  const evidence: Record<string, unknown>[] = [];
  const userId = randomUUID();
  const sessionId = randomUUID();
  const seats = Array.from({ length: 5 }, () => randomUUID());
  const achievementId = randomUUID();
  let token: string;

  function compose(...args: string[]): void {
    const parsed: unknown = JSON.parse(required('E2E_COMPOSE_ARGS'));
    if (
      !Array.isArray(parsed) ||
      !parsed.every((arg): arg is string => typeof arg === 'string')
    )
      throw new Error('Invalid Compose arguments');
    const result = spawnSync('docker', [...parsed, ...args], {
      env: { ...process.env, E2E_TARGET_ECONOMY: 'true' },
      stdio: 'inherit',
    });
    if (result.status !== 0)
      throw new Error(`Compose ${args.join(' ')} failed`);
  }

  beforeAll(async () => {
    monolith = new Pool({
      connectionString: required('E2E_MONOLITH_DATABASE_URL'),
    });
    loyalty = new Pool({
      connectionString: required('E2E_LOYALTY_DATABASE_URL'),
    });
    redis = new Redis({
      host: '127.0.0.1',
      port: Number(required('E2E_MONOLITH_REDIS_PORT')),
      password: 'redis_password',
    });
    await eventually(
      async () => {
        try {
          const responses = await Promise.all([
            fetch(required('E2E_MONOLITH_URL') + '/swagger/v1/swagger.json', {
              signal: AbortSignal.timeout(2000),
            }),
            fetch(required('E2E_LOYALTY_URL'), {
              signal: AbortSignal.timeout(2000),
            }),
          ]);
          return responses[0].ok && responses[1].status === 404;
        } catch {
          return false;
        }
      },
      'both applications ready',
      60000,
    );

    const hallId = randomUUID();
    const movieId = randomUUID();
    const seatTypeId = randomUUID();
    const premiumSeatTypeId = randomUUID();
    const pricingId = randomUUID();
    await monolith.query(
      `INSERT INTO "AspNetUsers" (id, email, user_name, first_name, last_name, email_confirmed, phone_number_confirmed, two_factor_enabled, lockout_enabled, access_failed_count)
      VALUES ($1, 'checkout@example.test', 'checkout@example.test', 'Local', 'Test', true, false, false, false, 0)`,
      [userId],
    );
    await monolith.query(
      `INSERT INTO halls (id, name, total_capacity, is_active) VALUES ($1, 'Isolated E2E hall', 5, true)`,
      [hallId],
    );
    await monolith.query(
      `INSERT INTO movies (id, title, duration_minutes, release_year, rating, is_deleted, status) VALUES ($1, 'Isolated E2E movie', 120, 2026, 7, false, 0)`,
      [movieId],
    );
    await monolith.query(
      `INSERT INTO seat_types (id, name) VALUES ($1, 'Standard')`,
      [seatTypeId],
    );
    await monolith.query(
      `INSERT INTO pricings (id, name) VALUES ($1, 'E2E pricing')`,
      [pricingId],
    );
    await monolith.query(
      `INSERT INTO pricing_items (id, pricing_id, seat_type_id, price) VALUES ($1, $2, $3, 400)`,
      [randomUUID(), pricingId, seatTypeId],
    );
    await monolith.query(
      `INSERT INTO seat_types (id, name) VALUES ($1, 'Premium')`,
      [premiumSeatTypeId],
    );
    await monolith.query(
      `INSERT INTO pricing_items (id, pricing_id, seat_type_id, price) VALUES ($1, $2, $3, 600)`,
      [randomUUID(), pricingId, premiumSeatTypeId],
    );
    await monolith.query(
      `INSERT INTO sessions (id, hall_id, movie_id, pricing_id, start_time, end_time, occupancy_end_time, status, event_type, is_loyalty_payment_allowed)
      VALUES ($1, $2, $3, $4, NOW() + interval '2 days', NOW() + interval '2 days 2 hours', NOW() + interval '2 days 2 hours 15 minutes', 1, 'STANDARD', true)`,
      [sessionId, hallId, movieId, pricingId],
    );
    for (const [index, seat] of seats.entries()) {
      await monolith.query(
        `INSERT INTO seats (id, hall_id, seat_type_id, row_label, number, grid_x, grid_y, status) VALUES ($1, $2, $3, 'A', $4, $4, 1, 1)`,
        [seat, hallId, index === 3 ? premiumSeatTypeId : seatTypeId, index + 1],
      );
    }
    await loyalty.query(
      `INSERT INTO loyalty_profiles (id, user_id, balance, balance_expires_at, updated_at) VALUES ($1, $2, 500, NOW() + interval '1 year', NOW())`,
      [randomUUID(), userId],
    );
    await loyalty.query(
      `INSERT INTO achievements (id, code, name, description, icon, category, strategy, criteria, reward_points, updated_at)
      VALUES ($1, 'TRANSPORT_TEST', 'Two purchases', 'E2E', 'test', 'VISITS', 'THRESHOLD', $2::jsonb, 30, NOW())`,
      [
        achievementId,
        JSON.stringify({
          field: 'TICKET_PURCHASED',
          operator: 'gte',
          target: 2,
        }),
      ],
    );
    token = localToken(userId, 'User');
  });

  async function prepareDemoPaymentDecline(
    declineReasonCode = 'INSUFFICIENT_FUNDS',
  ): Promise<void> {
    const adminJwt = localToken(randomUUID(), 'Admin');
    const res = await fetch(
      required('E2E_MONOLITH_URL') + '/demo/payments/control/prepare',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminJwt}`,
        },
        body: JSON.stringify({ behavior: 'Decline', declineReasonCode }),
        signal: AbortSignal.timeout(10000),
      },
    );
    expect(res.ok).toBe(true);
  }

  function localToken(subject: string, role?: string): string {
    const header = Buffer.from(
      JSON.stringify({ alg: 'HS256', typ: 'JWT' }),
    ).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        sub: subject,
        role,
        iss: 'loyalty-e2e',
        aud: 'loyalty-e2e',
        exp: Math.floor(Date.now() / 1000) + 1800,
      }),
    ).toString('base64url');
    const signature = createHmac(
      'sha256',
      'local-integration-jwt-secret-at-least-32-bytes',
    )
      .update(`${header}.${payload}`)
      .digest('base64url');
    return `${header}.${payload}.${signature}`;
  }

  it('uses an admin balance tier as a Platform search filter', async () => {
    const url = required('E2E_MONOLITH_URL') + '/api/admin/loyalty/users';
    const headers = {
      Authorization: 'Bearer ' + localToken(randomUUID(), 'Admin'),
    };
    const customer = await fetch(url, {
      headers: { Authorization: 'Bearer ' + token },
    });
    expect(customer.status).toBe(403);
    const balance = await fetch(url + '/' + userId + '/balance', { headers });
    expect(balance.status).toBe(200);
    const body: unknown = await balance.json();
    expect(body).toMatchObject({ tier: 'BRONZE' });
    if (
      !body ||
      typeof body !== 'object' ||
      !('tier' in body) ||
      typeof body.tier !== 'string'
    )
      throw new Error('Missing tier');
    const users = await fetch(url + '?tier=' + body.tier.toLowerCase(), {
      headers,
    });
    expect(users.status).toBe(200);
    expect(await users.json()).toMatchObject({
      profiles: expect.arrayContaining([
        expect.objectContaining({ userId, tier: body.tier }),
      ]),
    });
    expect((await fetch(url + '?tier=BASE', { headers })).status).toBe(400);
  });

  it('replays admin point adjustments by Idempotency-Key and rejects parameter conflicts with 409', async () => {
    const targetUserId = randomUUID();
    const otherUserId = randomUUID();
    await loyalty.query(
      `INSERT INTO loyalty_profiles (id, user_id, balance, balance_expires_at, updated_at) VALUES ($1, $2, 100, NOW() + interval '1 year', NOW())`,
      [randomUUID(), targetUserId],
    );
    const adminA = localToken(randomUUID(), 'Admin');
    const adminB = localToken(randomUUID(), 'Admin');
    const modifyUrl =
      required('E2E_MONOLITH_URL') + '/api/admin/loyalty/modify-points';
    const key1 = 'admin-adj-' + randomUUID();
    const key2 = 'admin-adj-' + randomUUID();
    const send = (
      authToken: string,
      body: { userId: string; points: number; reason: string },
      idempotencyKey?: string,
    ) =>
      fetch(modifyUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + authToken,
          ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
        },
        body: JSON.stringify(body),
      });

    const basePayload = {
      userId: targetUserId,
      points: 25,
      reason: 'Service recovery bonus',
    };
    const [r1, r2] = await Promise.all([
      send(adminA, basePayload, key1),
      send(adminA, basePayload, key1),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    const b1: unknown = await r1.json();
    const b2: unknown = await r2.json();
    expect(b1).toMatchObject({
      userId: targetUserId,
      balance: 125,
      success: true,
    });
    expect(b2).toEqual(b1);

    const rNext = await send(adminA, basePayload, key2);
    expect(rNext.status).toBe(200);
    expect(await rNext.json()).toMatchObject({ balance: 150, success: true });

    const rReplay = await send(adminA, basePayload, key1);
    expect(rReplay.status).toBe(200);
    expect(await rReplay.json()).toEqual(b1);

    const conflicts = await Promise.all([
      send(adminA, { ...basePayload, points: 26 }, key1),
      send(adminA, { ...basePayload, reason: 'Different reason text' }, key1),
      send(adminA, { ...basePayload, userId: otherUserId }, key1),
      send(adminB, basePayload, key1),
    ]);
    for (const conflict of conflicts) {
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toMatchObject({
        code: 'AdminLoyalty.IdempotencyConflict',
      });
    }

    const legacy = await send(adminA, {
      userId: targetUserId,
      points: 10,
      reason: 'Legacy unkeyed adjustment',
    });
    expect(legacy.status).toBe(400);
    expect(await legacy.json()).toMatchObject({
      code: 'Idempotency.KeyRequired',
    });
  });

  afterAll(async () => {
    if (redis) await redis.quit();
    if (monolith) await monolith.end();
    if (loyalty) await loyalty.end();
    writeFileSync(
      process.env.E2E_CHECKOUT_EVIDENCE_FILE ?? '.tmp/checkout-evidence.json',
      JSON.stringify(evidence, null, 2),
    );
  });

  function postOrder(
    path: string,
    body: object,
    key?: string,
  ): Promise<Response> {
    return fetch(required('E2E_MONOLITH_URL') + '/api/orders' + path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        ...(key ? { 'Idempotency-Key': key } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
  }

  it('requires keys and confirmed quotes before processing orders', async () => {
    const seatsRequest = { sessionId, seatIds: [seats[0]] };
    const reservation = await postOrder('/reservations', seatsRequest);
    expect(reservation.status).toBe(400);
    expect(await reservation.json()).toMatchObject({
      code: 'Idempotency.KeyRequired',
    });
    for (const path of ['', `/${randomUUID()}/checkout`]) {
      const request = { ...seatsRequest, paymentToken: 'local-success-token' };
      const missingKey = await postOrder(path, {
        ...request,
        quoteId: randomUUID(),
      });
      expect(missingKey.status).toBe(400);
      expect(await missingKey.json()).toMatchObject({
        code: 'Idempotency.KeyRequired',
      });
      const unconfirmed = await postOrder(path, request, randomUUID());
      expect(unconfirmed.status).toBe(400);
      expect(await unconfirmed.json()).toMatchObject({
        code: 'Order.QuoteIdRequired',
      });
    }
  });

  async function confirmedCheckout(
    seat: string,
    useLoyaltyPoints: boolean,
    applyGoldUpgrade: boolean,
    orderId?: string,
  ) {
    const options = { useLoyaltyPoints, applyGoldUpgrade };
    const selection = { sessionId, seatIds: [seat] };
    const preview = await postOrder('/checkout-preview', {
      ...selection,
      ...options,
      orderId,
    });
    const body: unknown = await preview.json();
    if (
      !preview.ok ||
      !body ||
      typeof body !== 'object' ||
      !('quoteId' in body) ||
      typeof body.quoteId !== 'string'
    )
      throw new Error(
        `Checkout preview HTTP ${preview.status}: ${JSON.stringify(body)}`,
      );
    return {
      ...(orderId ? {} : selection),
      ...options,
      quoteId: body.quoteId,
      paymentToken: 'local-success-token',
    };
  }

  async function checkout(
    seat: string,
    useLoyaltyPoints: boolean,
    applyGoldUpgrade = false,
  ): Promise<string> {
    await redis.set(`lock:session:{${sessionId}}:${seat}`, userId, 'EX', 600);
    const request = await confirmedCheckout(
      seat,
      useLoyaltyPoints,
      applyGoldUpgrade,
    );
    const key = randomUUID();
    const response = await postOrder('', request, key);
    const body: unknown = await response.json();
    if (!response.ok || typeof body !== 'string')
      throw new Error(
        `Checkout HTTP ${response.status}: ${JSON.stringify(body)}`,
      );
    const replay = await postOrder('', request, key);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toBe(body);
    for (const changed of [
      { quoteId: randomUUID() },
      { useLoyaltyPoints: !useLoyaltyPoints },
    ]) {
      const conflict = await postOrder('', { ...request, ...changed }, key);
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toMatchObject({
        code: 'Order.IdempotencyConflict',
      });
    }
    await eventually(
      async () =>
        (
          await loyalty.query(
            'SELECT event_id FROM processed_events WHERE event_id = $1',
            [body],
          )
        ).rowCount === 1,
      'TicketPurchased committed',
    );
    const composition = await loyalty.query(
      'SELECT session_id, ticket_count FROM purchase_composition_facts WHERE order_id = $1 AND user_id = $2',
      [body, userId],
    );
    expect(composition.rows).toEqual([
      { session_id: sessionId, ticket_count: 1 },
    ]);
    return body;
  }

  async function intents(orderId: string): Promise<number> {
    const result = await loyalty.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM achievement_dispatch_intents WHERE event_id = $1 AND action_type = 'TICKET_PURCHASED'`,
      [orderId],
    );
    return result.rows[0].count;
  }

  async function profile() {
    return (
      await loyalty.query<{
        balance: number;
        lifetime_points: number;
        year_points: number;
        year_visits: number;
        tier: string;
      }>(
        'SELECT balance, lifetime_points, year_points, year_visits, tier FROM loyalty_profiles WHERE user_id = $1',
        [userId],
      )
    ).rows[0];
  }

  it('HTTP checkout uses real gRPC deduction and saves achievement intent through RabbitMQ', async () => {
    firstOrder = await checkout(seats[0], true);
    expect(
      (
        await monolith.query<{ status: number }>(
          'SELECT status FROM orders WHERE id = $1',
          [firstOrder],
        )
      ).rows[0].status,
    ).toBe(OrderStatus.Paid);
    expect(
      (
        await loyalty.query<{ points: number }>(
          'SELECT points FROM points_transactions WHERE order_id = $1 AND type = $2',
          [firstOrder, 'BURN_DISCOUNT'],
        )
      ).rows,
    ).toEqual([{ points: -200 }]);
    await eventually(
      async () =>
        (
          await loyalty.query<{ current: number }>(
            'SELECT current FROM user_achievements WHERE user_id = $1',
            [userId],
          )
        ).rows[0]?.current === 1,
      'first achievement job processed',
    );
    expect(await intents(firstOrder)).toBe(1);
    expect(await profile()).toEqual({
      balance: 300,
      lifetime_points: 0,
      year_points: 0,
      year_visits: 1,
      tier: 'BRONZE',
    });
  });

  it('saves purchase and achievement intent while loyalty Redis is unavailable', async () => {
    compose('stop', 'loyalty-redis');
    secondOrder = await checkout(seats[1], false);
    expect(
      (
        await loyalty.query<{ year_visits: number }>(
          'SELECT year_visits FROM loyalty_profiles WHERE user_id = $1',
          [userId],
        )
      ).rows[0].year_visits,
    ).toBe(2);
    expect(await intents(secondOrder)).toBe(1);
    await eventually(
      async () =>
        (
          await loyalty.query<{ attempts: number; delivered_at: Date | null }>(
            'SELECT attempts, delivered_at FROM achievement_dispatch_intents WHERE event_id = $1',
            [secondOrder],
          )
        ).rows.some((row) => row.attempts > 0 && row.delivered_at === null),
      'failed Redis delivery remains pending',
    );
    expect(await profile()).toEqual({
      balance: 700,
      lifetime_points: 400,
      year_points: 400,
      year_visits: 2,
      tier: 'BRONZE',
    });
  });

  it('recovers persisted work after Redis returns, including a loyalty process restart', async () => {
    // A restart distinguishes durable delivery from an in-memory pending Redis promise.
    compose('stop', 'loyalty-service');
    compose('start', 'loyalty-redis', 'loyalty-service');
    await eventually(
      async () =>
        (
          await loyalty.query<{ current: number }>(
            'SELECT current FROM user_achievements WHERE user_id = $1',
            [userId],
          )
        ).rows[0]?.current === 2,
      'second achievement job recovered',
    );
    expect(
      (
        await loyalty.query(
          'SELECT id FROM points_transactions WHERE user_id = $1 AND type = $2',
          [userId, 'EARN_ACHIEVEMENT'],
        )
      ).rowCount,
    ).toBe(1);
    expect(await profile()).toEqual({
      balance: 730,
      lifetime_points: 430,
      year_points: 400,
      year_visits: 2,
      tier: 'BRONZE',
    });
    await eventually(
      async () =>
        (
          await loyalty.query(
            'SELECT id FROM achievement_dispatch_intents WHERE user_id = $1 AND delivered_at IS NOT NULL',
            [userId],
          )
        ).rowCount === 2,
      'both intents delivered',
    );
  });

  it('compensates the actual checkout debit when the monolith payment is declined', async () => {
    const before = await profile();
    await redis.set(
      `lock:session:{${sessionId}}:${seats[2]}`,
      userId,
      'EX',
      600,
    );
    await prepareDemoPaymentDecline('INSUFFICIENT_FUNDS');
    const request = await confirmedCheckout(seats[2], true, false);
    const key = randomUUID();
    const response = await postOrder(
      '',
      { ...request, paymentToken: 'demo_opaque_token' },
      key,
    );
    expect(response.ok).toBe(false);
    await response.text();
    const compensation = await loyalty.query<{
      order_id: string;
      debit: number;
      refund: number;
    }>(
      `SELECT d.order_id, d.points AS debit, r.points AS refund FROM checkout_debits c
       JOIN points_transactions d ON d.id=c.debit_id
       JOIN points_transactions r ON r.id=c.refund_id
       WHERE d.user_id=$1`,
      [userId],
    );
    expect(compensation.rows).toHaveLength(1);
    expect(compensation.rows[0]).toMatchObject({ debit: -200, refund: 200 });
    expect(await profile()).toEqual(before);
    expect(await intents(compensation.rows[0].order_id)).toBe(0);
  });

  it('quarantines changed purchase facts after Platform checkout without repeating rewards', async () => {
    expect(firstOrder).toBeDefined();
    const profileBefore = await profile();
    const ledgerBefore = (
      await loyalty.query(
        'SELECT id, points, balance_after FROM points_transactions WHERE user_id = $1 ORDER BY id',
        [userId],
      )
    ).rows;
    const before = (
      await loyalty.query(
        'SELECT current, is_unlocked FROM user_achievements WHERE user_id = $1',
        [userId],
      )
    ).rows;
    const connection = await connect(required('E2E_RABBIT_URL'));
    const channel = await connection.createConfirmChannel();
    const queueUrl =
      required('E2E_RABBIT_HTTP') + '/api/queues/%2F/loyalty_ticket_purchased';
    const queueState = async (): Promise<{ ack: number; messages: number }> => {
      const response = await fetch(queueUrl, {
        headers: {
          Authorization:
            'Basic ' + Buffer.from('guest:guest').toString('base64'),
        },
      });
      const state: unknown = await response.json();
      if (
        typeof state !== 'object' ||
        state === null ||
        !('message_stats' in state) ||
        !('messages' in state)
      )
        return { ack: 0, messages: -1 };
      const stats = state.message_stats;
      return {
        ack:
          typeof stats === 'object' &&
          stats !== null &&
          'ack' in stats &&
          typeof stats.ack === 'number'
            ? stats.ack
            : 0,
        messages: typeof state.messages === 'number' ? state.messages : -1,
      };
    };
    try {
      const original = await queueState();
      channel.sendToQueue(
        'loyalty_ticket_purchased',
        Buffer.from(
          JSON.stringify({
            pattern: 'TicketPurchased',
            data: {
              eventId: firstOrder,
              orderId: firstOrder,
              userId,
              totalAmount: 400,
              ticketAmount: 400,
              foodAmount: 0,
              paidAmount: 201,
              pointsUsed: 199,
              eventType: 'STANDARD',
              purchasedAt: new Date().toISOString(),
            },
          }),
        ),
        { persistent: true },
      );
      await channel.waitForConfirms();
      await eventually(async () => {
        const state = await queueState();
        return state.ack > original.ack && state.messages === 0;
      }, 'RabbitMQ redelivery acknowledged');
      const conflicts = await loyalty.query(
        `SELECT id FROM inbound_deliveries
         WHERE operation = 'TicketPurchased'
           AND error_code = 'PURCHASE_IDEMPOTENCY_CONFLICT'
           AND quarantined_at IS NOT NULL`,
      );
      expect(conflicts.rowCount).toBe(1);
      expect(
        (
          await loyalty.query(
            'SELECT current, is_unlocked FROM user_achievements WHERE user_id = $1',
            [userId],
          )
        ).rows,
      ).toEqual(before);
      expect(await intents(firstOrder)).toBe(1);
      expect(await profile()).toEqual(profileBefore);
      expect(
        (
          await loyalty.query(
            'SELECT id, points, balance_after FROM points_transactions WHERE user_id = $1 ORDER BY id',
            [userId],
          )
        ).rows,
      ).toEqual(ledgerBefore);
      expect(
        (
          await loyalty.query(
            'SELECT id FROM points_transactions WHERE user_id = $1 AND type = $2',
            [userId, 'EARN_ACHIEVEMENT'],
          )
        ).rowCount,
      ).toBe(1);
    } finally {
      await channel.close();
      await connection.close();
    }
  });
  it('releases the GOLD owner, restores prices and makes the seat available after declined payment', async () => {
    await loyalty.query(
      `UPDATE loyalty_profiles SET tier='GOLD' WHERE user_id=$1`,
      [userId],
    );
    const before = await profile();
    await redis.set(
      `lock:session:{${sessionId}}:${seats[3]}`,
      userId,
      'EX',
      600,
    );
    await prepareDemoPaymentDecline('CARD_DECLINED');
    const request = await confirmedCheckout(seats[3], false, true);
    const key = randomUUID();
    const response = await postOrder(
      '',
      { ...request, paymentToken: 'demo_opaque_token' },
      key,
    );
    expect(response.ok).toBe(false);
    const failureBody: unknown = await response.json();
    expect(failureBody).toMatchObject({ code: 'Payment.Failed' });
    const reservations = await loyalty.query<{
      order_id: string;
      released_at: Date | null;
    }>(
      `SELECT order_id, released_at FROM gold_upgrade_reservations WHERE user_id=$1`,
      [userId],
    );
    expect(reservations.rows).toHaveLength(1);
    expect(reservations.rows[0].released_at).not.toBeNull();
    expect(
      (
        await loyalty.query<{ gold_upgrade_used_month: string | null }>(
          `SELECT gold_upgrade_used_month FROM loyalty_profiles WHERE user_id=$1`,
          [userId],
        )
      ).rows[0].gold_upgrade_used_month,
    ).toBeNull();
    expect(await profile()).toEqual(before);
    const orderId = reservations.rows[0].order_id;
    declinedGoldOrder = orderId;
    const failed = await monolith.query<{ ticket_id: string }>(
      `SELECT o.id AS order_id, t.order_id AS ticket_order_id, o.gold_ticket_id AS journal_ticket_id,
       t.id AS ticket_id, t.seat_id, o.status, o.total_amount::float8, o.paid_amount::float8,
       o.gold_checkout_state, o.gold_use_confirmed, o.gold_payment_outcome_unknown,
       o.gold_original_total::float8, o.gold_original_ticket_price::float8,
       t.price_snapshot::float8, t.is_gold_upgraded, t.ticket_status
       FROM orders o JOIN tickets t ON t.order_id=o.id
       WHERE o.id=$1 AND o.user_id=$2 AND o.session_id=$3`,
      [orderId, userId, sessionId],
    );
    expect(failed.rows).toHaveLength(1);
    expect(failed.rows[0]).toMatchObject({
      order_id: orderId,
      ticket_order_id: orderId,
      journal_ticket_id: failed.rows[0].ticket_id,
      seat_id: seats[3],
      status: OrderStatus.Failed,
      total_amount: 600,
      paid_amount: 600,
      gold_checkout_state: 5, // Compensated
      gold_use_confirmed: true,
      gold_payment_outcome_unknown: false,
      gold_original_total: 600,
      gold_original_ticket_price: 600,
      price_snapshot: 600,
      is_gold_upgraded: false,
      ticket_status: TicketStatus.Released,
    });
    const ledger = await loyalty.query(
      'SELECT order_id, type, points FROM points_transactions WHERE user_id=$1 AND order_id=$2',
      [userId, orderId],
    );
    expect(ledger.rows).toEqual([]);
    const availabilityResponse = await fetch(
      required('E2E_MONOLITH_URL') + `/api/sessions/${sessionId}/seats`,
      { signal: AbortSignal.timeout(5000) },
    );
    expect(availabilityResponse.ok).toBe(true);
    const availability: unknown = await availabilityResponse.json();
    expect(availability).toMatchObject({
      seats: expect.arrayContaining([
        expect.objectContaining({
          id: seats[3],
          isAvailable: true,
          isSold: false,
          isLocked: false,
        }),
      ]),
    });
    // Failed checkout responses expose a code/traceId, not an orderId. Join the
    // unique seeded user/session/seat to the loyalty reservation instead.
    evidence.push({
      scenario: 'declined-gold',
      httpStatus: response.status,
      httpBody: failureBody,
      orderId,
      userId,
      sessionId,
      order: failed.rows[0],
      reservation: reservations.rows[0],
      ledger: ledger.rows,
      availability,
    });
    expect(await intents(orderId)).toBe(0);
  });
  it('pays a new GOLD order on the released seat and correlates the HTTP id with both databases', async () => {
    const orderId = await checkout(seats[3], false, true);
    paidGoldOrder = orderId;
    expect(orderId).not.toBe(declinedGoldOrder);
    const paid = await monolith.query<{ ticket_id: string }>(
      `SELECT o.id AS order_id, t.order_id AS ticket_order_id, o.gold_ticket_id AS journal_ticket_id,
       t.id AS ticket_id, t.seat_id, o.status, o.total_amount::float8, o.paid_amount::float8,
       o.gold_checkout_state, o.gold_payment_outcome_unknown, t.price_snapshot::float8,
       t.is_gold_upgraded, t.ticket_status FROM orders o JOIN tickets t ON t.order_id=o.id
       WHERE o.id=$1 AND o.user_id=$2 AND o.session_id=$3`,
      [orderId, userId, sessionId],
    );
    expect(paid.rows).toHaveLength(1);
    expect(paid.rows[0]).toMatchObject({
      order_id: orderId,
      ticket_order_id: orderId,
      journal_ticket_id: paid.rows[0].ticket_id,
      seat_id: seats[3],
      status: OrderStatus.Paid,
      total_amount: 400,
      paid_amount: 400,
      gold_checkout_state: 4,
      gold_payment_outcome_unknown: false,
      price_snapshot: 400,
      is_gold_upgraded: true,
      ticket_status: TicketStatus.Valid,
    });
    const reservation = await loyalty.query(
      'SELECT order_id, released_at FROM gold_upgrade_reservations WHERE user_id=$1 AND order_id=$2',
      [userId, orderId],
    );
    expect(reservation.rows).toEqual([
      { order_id: orderId, released_at: null },
    ]);
    const ledger = await loyalty.query<{
      order_id: string;
      type: string;
      points: number;
    }>(
      'SELECT order_id, type, points FROM points_transactions WHERE user_id=$1 AND order_id=$2',
      [userId, orderId],
    );
    expect(ledger.rows).toHaveLength(1);
    expect(ledger.rows[0].order_id).toBe(orderId);
    expect(ledger.rows[0].points).toBeGreaterThan(0);
    evidence.push({
      scenario: 'paid-gold',
      httpOrderId: orderId,
      orderId,
      userId,
      sessionId,
      order: paid.rows[0],
      reservation: reservation.rows[0],
      ledger: ledger.rows,
    });
  });

  it('keeps Refunded for a paid GOLD purchase after confirmed payment refund', async () => {
    const ledgerBefore = await loyalty.query(
      'SELECT id, type, points FROM points_transactions WHERE order_id=$1 ORDER BY id',
      [paidGoldOrder],
    );
    const response = await fetch(
      required('E2E_MONOLITH_URL') + `/api/orders/${paidGoldOrder}/cancel`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(20000),
      },
    );
    expect(response.ok).toBe(true);
    await eventually(
      async () =>
        (
          await loyalty.query(
            'SELECT order_id FROM refund_confirmed_facts WHERE order_id = $1 AND user_id = $2 AND session_id = $3',
            [paidGoldOrder, userId, sessionId],
          )
        ).rowCount === 1,
      'RefundConfirmed persisted once in Loyalty',
    );
    const refunded = await monolith.query<{
      status: number;
      ticket_status: number;
    }>(
      'SELECT o.status, t.ticket_status FROM orders o JOIN tickets t ON t.order_id=o.id WHERE o.id=$1',
      [paidGoldOrder],
    );
    expect(refunded.rows).toEqual([
      { status: OrderStatus.Cancelled, ticket_status: TicketStatus.Refunded },
    ]);
    expect(
      (
        await loyalty.query<{ released_at: Date | null }>(
          'SELECT released_at FROM gold_upgrade_reservations WHERE user_id=$1 AND order_id=$2',
          [userId, paidGoldOrder],
        )
      ).rows[0].released_at,
    ).not.toBeNull();
    expect(
      (
        await loyalty.query(
          'SELECT id, type, points FROM points_transactions WHERE order_id=$1 ORDER BY id',
          [paidGoldOrder],
        )
      ).rows,
    ).toEqual(ledgerBefore.rows);
  });

  it('retains a Reserved ticket when payment confirmation needs reconciliation', async () => {
    const before = await profile();
    await redis.set(
      `lock:session:{${sessionId}}:${seats[4]}`,
      userId,
      'EX',
      600,
    );
    const requestId = randomUUID();
    const reserve = (seat: string) =>
      fetch(required('E2E_MONOLITH_URL') + '/api/orders/reservations', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'Idempotency-Key': requestId,
        },
        body: JSON.stringify({ sessionId, seatIds: [seat] }),
        signal: AbortSignal.timeout(20000),
      });
    const reservation = await reserve(seats[4]);
    expect(reservation.ok).toBe(true);
    const reserved: unknown = await reservation.json();
    expect(reserved).toMatchObject({ totalAmount: 400, status: 'Pending' });
    if (
      typeof reserved !== 'object' ||
      reserved === null ||
      !('id' in reserved) ||
      typeof reserved.id !== 'string' ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(reserved.id)
    )
      throw new Error('Reservation did not return an order ID');
    const orderId = reserved.id;
    await redis.del(`lock:session:{${sessionId}}:${seats[4]}`);
    const replay = await reserve(seats[4]);
    expect(replay.ok).toBe(true);
    expect(await replay.json()).toEqual(reserved);
    const conflict = await reserve(seats[3]);
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({
      code: 'Order.IdempotencyConflict',
    });
    const state = async () =>
      (
        await monolith.query<{ status: number; ticket_status: number }>(
          'SELECT o.status, t.ticket_status FROM orders o JOIN tickets t ON t.order_id=o.id WHERE o.id=$1',
          [orderId],
        )
      ).rows;
    expect(await state()).toEqual([
      { status: OrderStatus.Pending, ticket_status: TicketStatus.Reserved },
    ]);

    // Fail the actual Paid transition after the mock provider accepted payment.
    // This exercises the reconciliation branch without adding a production token.
    await monolith.query(
      `CREATE FUNCTION reject_checkout_confirmation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected checkout confirmation failure'; END $$`,
    );
    try {
      await monolith.query(
        `CREATE TRIGGER reject_checkout_confirmation BEFORE UPDATE OF status ON orders FOR EACH ROW WHEN (NEW.id='${orderId}'::uuid AND NEW.status=${OrderStatus.Paid}) EXECUTE FUNCTION reject_checkout_confirmation()`,
      );
      const request = await confirmedCheckout(seats[4], false, false, orderId);
      const response = await postOrder(
        `/${orderId}/checkout`,
        request,
        randomUUID(),
      );
      expect(response.ok).toBe(false);
      expect(await response.json()).toMatchObject({
        code: 'Payment.OutcomeUnknown',
      });
      const unknownState = [
        {
          status: OrderStatus.PaymentOutcomeUnknown,
          ticket_status: TicketStatus.Reserved,
        },
      ];
      expect(await state()).toEqual(unknownState);
      const cancellation = await fetch(
        required('E2E_MONOLITH_URL') + `/api/orders/${orderId}/cancel`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(5000),
        },
      );
      expect(cancellation.ok).toBe(false);
      expect(await cancellation.json()).toMatchObject({
        code: 'Order.InvalidState',
      });
      expect(await state()).toEqual(unknownState);
      expect(await intents(orderId)).toBe(0);
      expect(
        (
          await loyalty.query(
            'SELECT id FROM points_transactions WHERE order_id=$1',
            [orderId],
          )
        ).rows,
      ).toEqual([]);
      expect(await profile()).toEqual(before);
      await redis.set(
        `lock:session:{${sessionId}}:${seats[4]}`,
        userId,
        'EX',
        600,
      );
      const resale = await postOrder(
        '/reservations',
        { sessionId, seatIds: [seats[4]] },
        randomUUID(),
      );
      expect(resale.ok).toBe(false);
      expect(await resale.json()).toMatchObject({ code: 'Order.SeatsSold' });
      expect(await state()).toEqual(unknownState);
      const availability = await fetch(
        required('E2E_MONOLITH_URL') + `/api/sessions/${sessionId}/seats`,
        { signal: AbortSignal.timeout(5000) },
      );
      expect(availability.ok).toBe(true);
      const availableSeats: unknown = await availability.json();
      evidence.push({
        scenario: 'unknown-payment',
        orderId,
        state: unknownState,
        availability: availableSeats,
        age: availability.headers.get('age'),
      });
      expect(availableSeats).toMatchObject({
        seats: expect.arrayContaining([
          expect.objectContaining({
            id: seats[4],
            isAvailable: false,
            isSold: true,
          }),
        ]),
      });
    } finally {
      await monolith.query(
        'DROP TRIGGER IF EXISTS reject_checkout_confirmation ON orders',
      );
      await monolith.query('DROP FUNCTION reject_checkout_confirmation()');
    }
  });
  it.each([
    EventPatternType.TICKET_PURCHASED,
    EventPatternType.USER_DATE_OF_BIRTH_SET,
  ])(
    'durably quarantines malformed %s in the production Nest consumer without blocking later events',
    async (pattern) => {
      const invalidUserId = randomUUID();
      const eventId = randomUUID();
      const payload =
        pattern === EventPatternType.TICKET_PURCHASED
          ? {
              eventId,
              orderId: eventId,
              userId: invalidUserId,
              totalAmount: 'PRIVATE_INVALID_AMOUNT',
            }
          : {
              userId: invalidUserId,
              dateOfBirth: 42,
              email: 'private@example.invalid',
            };
      const envelope = Buffer.from(JSON.stringify({ pattern, data: payload }));
      const deliveryId = inboundDeliveryId(
        'loyalty_ticket_purchased',
        envelope,
      );
      const connection = await connect(required('E2E_RABBIT_URL'));
      const channel = await connection.createConfirmChannel();
      const queueState = async () => {
        const response = await fetch(
          required('E2E_RABBIT_HTTP') +
            '/api/queues/%2F/loyalty_ticket_purchased',
          {
            headers: {
              Authorization:
                'Basic ' + Buffer.from('guest:guest').toString('base64'),
            },
          },
        );
        if (!response.ok) throw new Error('Disposable queue inspection failed');
        const state: unknown = await response.json();
        if (typeof state !== 'object' || state === null)
          throw new Error('Invalid queue state');
        const stats: unknown =
          'message_stats' in state ? state.message_stats : undefined;
        return {
          ack:
            typeof stats === 'object' &&
            stats !== null &&
            'ack' in stats &&
            typeof stats.ack === 'number'
              ? stats.ack
              : 0,
          ready:
            'messages_ready' in state &&
            typeof state.messages_ready === 'number'
              ? state.messages_ready
              : -1,
          unacked:
            'messages_unacknowledged' in state &&
            typeof state.messages_unacknowledged === 'number'
              ? state.messages_unacknowledged
              : -1,
        };
      };
      const beforeAck = (await queueState()).ack;
      try {
        channel.sendToQueue('loyalty_ticket_purchased', envelope, {
          persistent: true,
          messageId: eventId,
        });
        await channel.waitForConfirms();
        await eventually(
          async () =>
            (
              await loyalty.query(
                'SELECT id FROM inbound_deliveries WHERE id=$1 AND quarantined_at IS NOT NULL',
                [deliveryId],
              )
            ).rowCount === 1,
          'permanent payload quarantined by production consumer',
        );
        const state = await loyalty.query(
          'SELECT attempts, error_code, completed_at, original_body FROM inbound_deliveries WHERE id=$1',
          [deliveryId],
        );
        expect(state.rows[0]).toMatchObject({
          attempts: 1,
          completed_at: null,
          error_code:
            pattern === EventPatternType.TICKET_PURCHASED
              ? 'INVALID_PURCHASE_PAYLOAD'
              : 'INVALID_DOB_PAYLOAD',
          original_body: envelope,
        });
        for (const table of [
          'loyalty_profiles',
          'points_transactions',
          'achievement_dispatch_intents',
        ])
          expect(
            (
              await loyalty.query(
                `SELECT user_id FROM ${table} WHERE user_id=$1`,
                [invalidUserId],
              )
            ).rowCount,
          ).toBe(0);
        expect(
          (
            await loyalty.query(
              'SELECT event_id FROM processed_events WHERE event_id=$1',
              [eventId],
            )
          ).rowCount,
        ).toBe(0);
        expect(
          (
            await loyalty.query(
              'SELECT id FROM outbox_events WHERE aggregate_id=$1',
              [invalidUserId],
            )
          ).rowCount,
        ).toBe(0);

        // A separate user's valid event continues through the same running Nest/RMQ
        // boundary; no metadata stripping, poison-message loop or process restart.
        const healthyUserId = randomUUID();
        const healthyOrderId = randomUUID();
        if (pattern === EventPatternType.USER_DATE_OF_BIRTH_SET) {
          const dateOfBirth = new Date(
            Date.UTC(2000, (new Date().getUTCMonth() + 6) % 12, 15),
          )
            .toISOString()
            .slice(0, 10);
          const dobEnvelope = Buffer.from(
            JSON.stringify({
              pattern: EventPatternType.USER_DATE_OF_BIRTH_SET,
              data: {
                userId: healthyUserId,
                dateOfBirth,
                occurredAtUtc: new Date().toISOString(),
              },
            }),
          );
          channel.sendToQueue('loyalty_ticket_purchased', dobEnvelope, {
            persistent: true,
          });
          await channel.waitForConfirms();
          await eventually(
            async () =>
              (
                await loyalty.query(
                  'SELECT id FROM inbound_deliveries WHERE id=$1 AND completed_at IS NOT NULL',
                  [inboundDeliveryId('loyalty_ticket_purchased', dobEnvelope)],
                )
              ).rowCount === 1,
            'valid canonical DOB event commits',
          );
          expect(
            (
              await loyalty.query(
                'SELECT birthday_date::text FROM loyalty_profiles WHERE user_id=$1',
                [healthyUserId],
              )
            ).rows[0],
          ).toEqual({ birthday_date: dateOfBirth });
        }
        const healthy = Buffer.from(
          JSON.stringify({
            pattern: 'TicketPurchased',
            data: {
              eventId: healthyOrderId,
              orderId: healthyOrderId,
              userId: healthyUserId,
              totalAmount: 200,
              ticketAmount: 200,
              foodAmount: 0,
              paidAmount: 200,
              pointsUsed: 0,
              eventType: 'STANDARD',
              purchasedAt: new Date().toISOString(),
              email: 'compatible-extra-metadata@example.invalid',
            },
          }),
        );
        channel.sendToQueue('loyalty_ticket_purchased', healthy, {
          persistent: true,
        });
        await channel.waitForConfirms();
        await eventually(
          async () =>
            (
              await loyalty.query(
                'SELECT event_id FROM processed_events WHERE event_id=$1',
                [healthyOrderId],
              )
            ).rowCount === 1,
          'valid event after malformed payload commits',
        );
        expect(
          (
            await loyalty.query(
              'SELECT balance, year_visits FROM loyalty_profiles WHERE user_id=$1',
              [healthyUserId],
            )
          ).rows[0],
        ).toEqual({ balance: 200, year_visits: 1 });
        expect(
          (
            await loyalty.query(
              'SELECT points FROM points_transactions WHERE user_id=$1',
              [healthyUserId],
            )
          ).rows,
        ).toEqual([{ points: 200 }]);
        await eventually(async () => {
          const state = await queueState();
          return (
            state.ack >=
              beforeAck +
                (pattern === EventPatternType.USER_DATE_OF_BIRTH_SET ? 3 : 2) &&
            state.unacked === 0 &&
            state.ready === 0
          );
        }, 'production consumer ACKs malformed quarantined and valid committed events');
      } finally {
        await channel.close();
        await connection.close();
      }
    },
  );
  // The legacy checkout fixtures have balances without sources. Switch only after they finish.
  describe('S14 source accounting', () => {
    beforeAll(() => {
      compose(
        'up',
        '--detach',
        '--no-deps',
        '--force-recreate',
        '--wait',
        '--wait-timeout',
        '90',
        'loyalty-service',
        'monolith-api',
      );
    }, 120000);
    it.each([false, true])(
      'S14 checks the next deadline through RabbitMQ and Mailpit, spent=%s',
      async (spent) => {
        const recipient = randomUUID();
        const email = recipient + '@demo.example';
        const mailbox = required('E2E_MAILPIT_URL') + '/api/v1';
        await monolith.query(
          `INSERT INTO "AspNetUsers" (id,email,user_name,first_name,last_name,email_confirmed,phone_number_confirmed,two_factor_enabled,lockout_enabled,access_failed_count)
      VALUES ($1,$2,$2,'Local','Test',true,false,false,false,0)`,
          [recipient, email],
        );
        const db = new PrismaService(
          new ConfigService({
            DATABASE_URL: required('E2E_LOYALTY_DATABASE_URL'),
          }),
        );
        try {
          const now = Date.now();
          const expiry = (days: number) => new Date(now + days * 86400000);
          await db.loyaltyProfile.create({
            data: {
              userId: recipient,
              balance: 300,
              tier: 'SILVER',
              balanceExpiresAt: expiry(1),
            },
          });
          await db.$transaction(async (tx) => {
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
                userId: recipient,
                sourceId,
                sourceRef: sourceId,
                amount,
                issuedAt: new Date(now),
                originalExpiresAt: expiry(days),
              });
            }
          });
          const worker = new LoyaltyExpirationService(
            db,
            new SourceAccounting(),
          );
          if (spent) compose('pause', 'monolith-api');
          try {
            await worker.notifyExpiringUsers();
            await worker.notifyExpiringUsers();
            if (spent) {
              const debit = await db.$transaction((tx) =>
                debitCheckoutPoints(
                  tx,
                  {
                    userId: recipient,
                    amount: 40,
                    orderId: randomUUID(),
                    idempotencyKey: randomUUID(),
                  },
                  new SourceAccounting(),
                ),
              );
              expect(debit).toMatchObject({ success: true, balanceAfter: 260 });
            }
          } finally {
            if (spent) compose('unpause', 'monolith-api');
          }
          const events = await db.outboxEvent.findMany({
            where: { aggregateId: recipient, type: 'loyalty.points_expiring' },
          });
          expect(events).toHaveLength(1);
          const inbox = z.object({
            messages: z.array(
              z.object({
                ID: z.string(),
                To: z.array(z.object({ Address: z.string() })),
              }),
            ),
          });
          await eventually(
            async () => {
              const list = inbox.parse(
                await (await fetch(mailbox + '/messages')).json(),
              );
              const letters = list.messages.filter((m) =>
                m.To.some((t) => t.Address === email),
              );
              if (spent) {
                const skipped = await monolith.query<{ last_error: string }>(
                  'SELECT last_error FROM notification_deliveries WHERE user_id=$1 AND notification_id=$2 AND status=4',
                  [recipient, events[0].id],
                );
                if (!skipped.rows.length) return false;
                expect(skipped.rows).toHaveLength(1);
                expect(skipped.rows[0].last_error).toBe(
                  'Expiring points source group changed.',
                );
                expect(letters).toHaveLength(0);
                const profile = await db.loyaltyProfile.findUniqueOrThrow({
                  where: { userId: recipient },
                });
                expect(profile.balance).toBe(260);
                evidence.push({
                  stale: {
                    balance: profile.balance,
                    skipped: skipped.rows.length,
                    letters: letters.length,
                    notificationId: events[0].id,
                  },
                });
                return true;
              }
              if (!letters.length) return false;
              expect(letters).toHaveLength(1);
              const letter = z
                .object({ Text: z.string() })
                .parse(
                  await (
                    await fetch(mailbox + '/message/' + letters[0].ID)
                  ).json(),
                );
              expect(letter.Text).toContain('40 бонусних балів');
              expect(letter.Text).toContain('Local');
              expect(letter.Text).toContain(
                'https://cinema.demo.example/sessions',
              );
              expect(letter.Text).toContain('Баланс: 300');
              const deliveries = await monolith.query<{
                delivered_at_utc: Date | null;
              }>(
                'SELECT delivered_at_utc FROM notification_deliveries WHERE user_id=$1 AND notification_id=$2',
                [recipient, events[0].id],
              );
              if (!deliveries.rows[0]?.delivered_at_utc) return false;
              expect(deliveries.rows).toHaveLength(1);
              evidence.push({
                balance: 300,
                intents: events.length,
                delivered: deliveries.rows.length,
                notificationId: events[0].id,
                mailpitId: letters[0].ID,
                points: 40,
              });
              return true;
            },
            'S14 local Mailpit message',
            45000,
          );
        } finally {
          await db.$disconnect();
        }
      },
    );
  });
});
