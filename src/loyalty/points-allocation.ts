import { z } from 'zod';
import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from 'src/generated/prisma/client';
import { lockLoyaltyProfile } from 'src/prisma/profile-transaction';
import {
  claimPointCommand,
  parsePointCommand,
  PointCommandResult,
  replayPointCommand,
} from './point-command-idempotency';
import { ERROR_MESSAGES, LOYALTY_RULES } from './constants/loyalty.constants';
import { PointsTransactionType } from './events/points-transaction-type.enum';

const uuid = z.uuid().transform((value) => value.toLowerCase());
const amount = z.number().int().positive().max(2147483647);
const sourceSchema = z
  .object({
    userId: uuid,
    sourceId: uuid,
    sourceRef: z.string().min(1).max(128),
    amount,
    issuedAt: z.date(),
    originalExpiresAt: z.date(),
  })
  .refine((value) => value.originalExpiresAt > value.issuedAt);
const redemptionSchema = z.object({
  userId: uuid,
  redemptionId: uuid,
  debitRef: uuid,
  amount,
});
const restorationSchema = z.object({
  userId: uuid,
  restorationId: uuid,
  redemptionId: uuid,
});
const AVAILABILITY_BATCH_SIZE = 100;
const availabilitySchema = z.object({ userId: uuid });
const availabilityPageSchema = availabilitySchema.extend({
  afterSourceId: uuid.optional(),
  limit: z
    .number()
    .int()
    .min(1)
    .max(AVAILABILITY_BATCH_SIZE)
    .default(AVAILABILITY_BATCH_SIZE),
});
export type GetPointsAvailability = z.input<typeof availabilitySchema>;
export type GetPointsAvailabilityPage = z.input<typeof availabilityPageSchema>;
export interface PointsAvailability {
  decisionAt: Date;
  accountingRemainder: bigint;
  spendable: bigint;
  unavailable: bigint;
  originalAvailable: bigint;
  extendedAvailable: bigint;
  nextExpiry: Date | null;
}
export interface PointsSourceAvailability {
  sourceId: string;
  sourceRef: string;
  issuedAt: Date;
  originalExpiresAt: Date;
  extensionDeadline: Date | null;
  remaining: number;
  originalAvailable: number;
  extendedAvailable: number;
  unavailable: number;
  available: number;
  effectiveExpiry: Date | null;
}
export interface PointsAvailabilityPage {
  decisionAt: Date;
  sources: PointsSourceAvailability[];
  nextSourceId: string | null;
}
export type IssuePointsSource = z.input<typeof sourceSchema>;
export type RedeemPoints = z.input<typeof redemptionSchema>;
export type RestorePoints = z.input<typeof restorationSchema>;
export interface RedemptionResult {
  funding: Array<{ sourceId: string; amount: number }>;
}
export interface RestorationResult {
  amount: number;
  restoredAt: Date;
  funding: Array<{ sourceId: string; amount: number; expiresAt: Date }>;
}

type SourceRow = {
  sourceId: string;
  sourceRef: string;
  granted: number;
  remaining: number;
  issuedAt: Date;
  originalExpiresAt: Date;
};
type RedemptionRow = { debitRef: string; amount: number };

// Standalone source operations leave the legacy projection untouched. The
// explicit checkout orchestrator below also writes the projection and ledger.
/** Requires a live caller transaction so the profile lock survives subsequent writes. */
async function lockProfile(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<void> {
  if (!(await lockLoyaltyProfile(tx, userId)))
    throw new Error('Loyalty profile not found');
  const [context] = await tx.$queryRaw<
    Array<{ active: boolean }>
  >`SELECT txid_current_if_assigned() IS NOT NULL AS active`;
  if (!context.active) throw new Error('Interactive transaction required');
}

/** Locks against cooperating writers and rejects snapshots established before that lock. */
async function availabilityDecisionTime(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<Date> {
  await lockProfile(tx, userId);
  await requireReadCommitted(tx);
  return readDecisionTime(tx);
}

async function readDecisionTime(tx: Prisma.TransactionClient): Promise<Date> {
  const [clock] = await tx.$queryRaw<
    Array<{ decisionAt: Date }>
  >`SELECT points_decision_time() AS "decisionAt"`;
  return clock.decisionAt;
}

/** Avoids decisions from snapshots established before the profile lock. */
async function requireReadCommitted(
  tx: Prisma.TransactionClient,
): Promise<void> {
  const [context] = await tx.$queryRaw<
    Array<{ isolation: string }>
  >`SELECT current_setting('transaction_isolation') AS isolation`;
  if (context.isolation !== 'read committed')
    throw new Error('Read committed transaction required');
}

/** Shared SQL policy for redemption and reads; windowing bounds every projection read. */
function sourceAvailabilitySql(
  userId: string | Prisma.Sql,
  decisionAt: Date | Prisma.Sql,
  window?: { afterSourceId?: string; limit: number },
): Prisma.Sql {
  return Prisma.sql`WITH buckets AS (
    SELECT s.source_id AS "sourceId", s.source_ref AS "sourceRef", s.issued_at AS "issuedAt",
      s.original_expires_at AS "originalExpiresAt", e.expires_at AS "extensionDeadline", s.remaining,
      CASE WHEN s.issued_at <= ${decisionAt} AND s.original_expires_at > ${decisionAt}
        THEN s.remaining - s.extended_remaining ELSE 0 END AS "originalAvailable",
      CASE WHEN s.issued_at <= ${decisionAt} AND s.original_expires_at <= ${decisionAt}
        AND e.opened_at <= ${decisionAt} AND e.expires_at > ${decisionAt}
        THEN s.extended_remaining ELSE 0 END AS "extendedAvailable"
    FROM point_sources s
    LEFT JOIN point_source_extensions e ON e.user_id = s.user_id AND e.source_id = s.source_id
    WHERE s.user_id = ${userId}::uuid
      ${window?.afterSourceId ? Prisma.sql`AND s.source_id > ${window.afterSourceId}::uuid` : Prisma.empty}
    ${window ? Prisma.sql`ORDER BY s.source_id LIMIT ${window.limit}` : Prisma.empty}
  ) SELECT *, "originalAvailable" + "extendedAvailable" AS available,
    remaining - "originalAvailable" - "extendedAvailable" AS unavailable,
    CASE WHEN "originalAvailable" > 0 THEN "originalExpiresAt"
      WHEN "extendedAvailable" > 0 THEN "extensionDeadline" ELSE NULL END AS "effectiveExpiry"
    FROM buckets
    ${window ? Prisma.sql`ORDER BY "sourceId"` : Prisma.empty}`;
}

/**
 * Returns exact internal bigint totals as of one database decision time after
 * locking the existing profile. Requires a caller-owned READ COMMITTED
 * interactive transaction; scans UUID keyset batches without retaining sources.
 * This observation does not reserve funds for a later redemption.
 */
export async function getPointsAvailability(
  tx: Prisma.TransactionClient,
  input: GetPointsAvailability,
): Promise<PointsAvailability> {
  const command = availabilitySchema.parse(input);
  const decisionAt = await availabilityDecisionTime(tx, command.userId);
  const { expiring, ...availability } = await pointsAvailabilityAt(
    tx,
    command.userId,
    decisionAt,
  );
  if (BigInt(expiring) > availability.spendable)
    throw new Error('Expiry exceeds available balance');
  return availability;
}

async function pointsAvailabilityAt(
  tx: Prisma.TransactionClient,
  userId: string,
  decisionAt: Date,
  sourceGroup?: { key: string },
) {
  let groupHash = sourceGroup ? createHash('sha256') : null;
  const result: PointsAvailability & { expiring: number } = {
    expiring: 0,
    decisionAt,
    accountingRemainder: 0n,
    spendable: 0n,
    unavailable: 0n,
    originalAvailable: 0n,
    extendedAvailable: 0n,
    nextExpiry: null,
  };
  let afterSourceId: string | undefined;
  for (;;) {
    const sources = await tx.$queryRaw<PointsSourceAvailability[]>(
      sourceAvailabilitySql(userId, decisionAt, {
        afterSourceId,
        limit: AVAILABILITY_BATCH_SIZE,
      }),
    );
    for (const source of sources) {
      result.accountingRemainder += BigInt(source.remaining);
      result.spendable += BigInt(source.available);
      result.unavailable += BigInt(source.unavailable);
      result.originalAvailable += BigInt(source.originalAvailable);
      result.extendedAvailable += BigInt(source.extendedAvailable);
      if (
        source.effectiveExpiry &&
        (!result.nextExpiry || source.effectiveExpiry < result.nextExpiry)
      ) {
        result.nextExpiry = source.effectiveExpiry;
        result.expiring = 0;
        if (sourceGroup) groupHash = createHash('sha256');
      }
      if (
        source.effectiveExpiry &&
        source.effectiveExpiry.getTime() === result.nextExpiry?.getTime()
      ) {
        result.expiring += source.available;
        if (source.available > 0) groupHash?.update(source.sourceId);
      }
    }
    if (sources.length < AVAILABILITY_BATCH_SIZE) {
      if (sourceGroup && groupHash && result.expiring > 0)
        sourceGroup.key = groupHash.digest('hex');
      return result;
    }
    afterSourceId = sources[sources.length - 1].sourceId;
  }
}

/**
 * Returns at most 100 source observations in UUID order. The optional cursor is
 * a lexical UUID bound and need not identify an existing source. Each call has
 * its own post-lock database decision time; pages across requests do not promise
 * a shared snapshot. Requires an existing profile and READ COMMITTED caller tx.
 */
export async function getPointsAvailabilityPage(
  tx: Prisma.TransactionClient,
  input: GetPointsAvailabilityPage,
): Promise<PointsAvailabilityPage> {
  const command = availabilityPageSchema.parse(input);
  const decisionAt = await availabilityDecisionTime(tx, command.userId);
  const rows = await tx.$queryRaw<PointsSourceAvailability[]>(
    sourceAvailabilitySql(command.userId, decisionAt, {
      afterSourceId: command.afterSourceId,
      limit: command.limit + 1,
    }),
  );
  const sources = rows.slice(0, command.limit);
  return {
    decisionAt,
    sources,
    nextSourceId:
      rows.length > command.limit ? sources[sources.length - 1].sourceId : null,
  };
}

/**
 * Registers trusted issuance facts in the caller transaction without deriving
 * historical provenance or recalculating expiry. Reusing an identity requires
 * the same original source facts, even after that source has been spent.
 */
export async function issuePointsSource(
  tx: Prisma.TransactionClient,
  input: IssuePointsSource,
): Promise<void> {
  const command = sourceSchema.parse(input);
  await lockProfile(tx, command.userId);
  const existing = await tx.$queryRaw<
    SourceRow[]
  >`SELECT source_id AS "sourceId", source_ref AS "sourceRef", granted, remaining,
      issued_at AS "issuedAt", original_expires_at AS "originalExpiresAt"
    FROM point_sources
    WHERE user_id = ${command.userId}::uuid
      AND (source_id = ${command.sourceId}::uuid OR source_ref = ${command.sourceRef})`;
  if (existing.length) {
    const row = existing[0];
    if (
      existing.length !== 1 ||
      row.sourceId !== command.sourceId ||
      row.sourceRef !== command.sourceRef ||
      row.granted !== command.amount ||
      row.issuedAt.getTime() !== command.issuedAt.getTime() ||
      row.originalExpiresAt.getTime() !== command.originalExpiresAt.getTime()
    )
      throw new Error('Point source identity conflict');
    return;
  }
  await tx.$executeRaw`INSERT INTO point_sources
    (user_id, source_id, source_ref, granted, remaining, issued_at, original_expires_at)
    VALUES (${command.userId}::uuid, ${command.sourceId}::uuid, ${command.sourceRef},
      ${command.amount}, ${command.amount}, ${command.issuedAt}, ${command.originalExpiresAt})`;
}

/**
 * Spends currently eligible source buckets in effective-expiry/UUID order.
 * Requires the caller interactive transaction; decision time is read after the
 * profile lock. Exact replay returns saved funding even after its expiry.
 */
export async function redeemPoints(
  tx: Prisma.TransactionClient,
  input: RedeemPoints,
): Promise<RedemptionResult> {
  const command = redemptionSchema.parse(input);
  await lockProfile(tx, command.userId);
  return redeemPointsAt(tx, command);
}

async function redeemPointsAt(
  tx: Prisma.TransactionClient,
  command: RedeemPoints,
  decisionAt?: Date,
  binding?: { checkoutDebitId: string; commandEventId: string },
  revokedSource?: string,
): Promise<RedemptionResult> {
  const existing = await tx.$queryRaw<
    RedemptionRow[]
  >`SELECT debit_ref AS "debitRef", amount FROM point_redemptions
    WHERE user_id = ${command.userId}::uuid AND redemption_id = ${command.redemptionId}::uuid`;
  if (existing.length) {
    const row = existing[0];
    if (row.debitRef !== command.debitRef || row.amount !== command.amount)
      throw new Error('Point redemption identity conflict');
    return {
      funding: await tx.$queryRaw<
        Array<{ sourceId: string; amount: number }>
      >`SELECT f.source_id AS "sourceId", f.amount FROM point_funding f
        JOIN point_sources s ON s.user_id = f.user_id AND s.source_id = f.source_id
        JOIN point_redemptions r ON r.user_id = f.user_id AND r.redemption_id = f.redemption_id
        LEFT JOIN point_source_extensions e ON e.user_id = s.user_id AND e.source_id = s.source_id
        WHERE f.user_id = ${command.userId}::uuid AND f.redemption_id = ${command.redemptionId}::uuid
        ORDER BY CASE WHEN r.spent_at < s.original_expires_at THEN s.original_expires_at ELSE e.expires_at END, s.source_id`,
    };
  }
  const duplicateDebit = await tx.$queryRaw<
    Array<{ redemptionId: string }>
  >`SELECT redemption_id AS "redemptionId" FROM point_redemptions
    WHERE user_id = ${command.userId}::uuid AND debit_ref = ${command.debitRef}::uuid`;
  if (duplicateDebit.length)
    throw new Error('Point redemption identity conflict');
  const spentAt =
    decisionAt ??
    (
      await tx.$queryRaw<Array<{ spentAt: Date }>>`
    SELECT points_decision_time() AS "spentAt"`
    )[0].spentAt;
  const sources = await tx.$queryRaw<
    Array<{ sourceId: string; available: number; extended: boolean }>
  >(Prisma.sql`SELECT "sourceId", available, "extendedAvailable" > 0 AS extended
    FROM (${sourceAvailabilitySql(command.userId, spentAt)}) availability
    WHERE available > 0 ${revokedSource ? Prisma.sql`AND "sourceId"=${revokedSource}::uuid` : Prisma.empty} ORDER BY "effectiveExpiry", "sourceId"`);
  let needed = command.amount;
  const funding: Array<{
    sourceId: string;
    amount: number;
    extendedAmount: number;
  }> = [];
  for (const source of sources) {
    const consumed = Math.min(source.available, needed);
    funding.push({
      sourceId: source.sourceId,
      amount: consumed,
      extendedAmount: source.extended ? consumed : 0,
    });
    needed -= consumed;
    if (needed === 0) break;
  }
  if (needed > 0) throw new Error('Insufficient allocated points');
  await tx.$executeRaw`INSERT INTO point_redemptions
      (user_id, redemption_id, debit_ref, amount, spent_at, checkout_debit_id, command_event_id)
    VALUES (${command.userId}::uuid, ${command.redemptionId}::uuid,
      ${command.debitRef}::uuid, ${command.amount}, ${spentAt},
      ${binding?.checkoutDebitId ?? null}::uuid, ${binding?.commandEventId ?? null})`;
  for (const split of funding) {
    await tx.$executeRaw`UPDATE point_sources SET remaining = remaining - ${split.amount},
      extended_remaining = extended_remaining - ${split.extendedAmount}
      WHERE user_id = ${command.userId}::uuid AND source_id = ${split.sourceId}::uuid`;
    await tx.$executeRaw`INSERT INTO point_funding (user_id, redemption_id, source_id, amount, extended_amount)
      VALUES (${command.userId}::uuid, ${command.redemptionId}::uuid, ${split.sourceId}::uuid, ${split.amount}, ${split.extendedAmount})`;
  }
  return {
    funding: funding.map(({ sourceId, amount }) => ({ sourceId, amount })),
  };
}

/**
 * Restores the full persisted debit in the caller interactive transaction.
 * Original funding stays immutable; one saved source extension governs all
 * post-expiry returns. Replay returns the original snapshot without recrediting
 * points or recomputing deadlines, including deadlines that have now expired.
 */
export async function restorePoints(
  tx: Prisma.TransactionClient,
  input: RestorePoints,
): Promise<RestorationResult> {
  return restorePointsAt(tx, input);
}

async function restorePointsAt(
  tx: Prisma.TransactionClient,
  input: RestorePoints,
  decisionAt?: Date,
  binding?: { refundLedgerId: string; commandEventId: string },
): Promise<RestorationResult> {
  const command = restorationSchema.parse(input);
  await lockProfile(tx, command.userId);
  const existing = await tx.$queryRaw<
    Array<{
      restorationId: string;
      redemptionId: string;
      amount: number;
      restoredAt: Date;
    }>
  >`
    SELECT restoration_id AS "restorationId", redemption_id AS "redemptionId", amount, restored_at AS "restoredAt"
    FROM point_restorations WHERE user_id = ${command.userId}::uuid
      AND (restoration_id = ${command.restorationId}::uuid OR redemption_id = ${command.redemptionId}::uuid)`;
  if (existing.length) {
    const saved = existing[0];
    if (
      existing.length !== 1 ||
      saved.restorationId !== command.restorationId ||
      saved.redemptionId !== command.redemptionId
    )
      throw new Error('Point restoration identity conflict');
    return restorationSnapshot(tx, command, saved.amount, saved.restoredAt);
  }
  const [redemption] = await tx.$queryRaw<Array<{ amount: number }>>`
    SELECT amount FROM point_redemptions WHERE user_id = ${command.userId}::uuid AND redemption_id = ${command.redemptionId}::uuid`;
  if (!redemption) throw new Error('Point redemption not found');
  const [clock] = decisionAt
    ? [{ restoredAt: decisionAt }]
    : await tx.$queryRaw<
        Array<{ restoredAt: Date }>
      >`SELECT points_decision_time() AS "restoredAt"`;
  await tx.$executeRaw`INSERT INTO point_restorations (user_id, restoration_id, redemption_id, amount, restored_at, refund_ledger_id, command_event_id)
    VALUES (${command.userId}::uuid, ${command.restorationId}::uuid, ${command.redemptionId}::uuid, ${redemption.amount}, ${clock.restoredAt}, ${binding?.refundLedgerId ?? null}::uuid, ${binding?.commandEventId ?? null})`;
  const funding = await tx.$queryRaw<
    Array<{ sourceId: string; amount: number; originalExpiresAt: Date }>
  >`
    SELECT f.source_id AS "sourceId", f.amount, s.original_expires_at AS "originalExpiresAt"
    FROM point_funding f JOIN point_sources s USING (user_id, source_id)
    WHERE f.user_id = ${command.userId}::uuid AND f.redemption_id = ${command.redemptionId}::uuid
    ORDER BY s.source_id`;
  for (const split of funding) {
    const afterExpiry = clock.restoredAt >= split.originalExpiresAt;
    let expiresAt = split.originalExpiresAt;
    if (afterExpiry) {
      await tx.$executeRaw`INSERT INTO point_source_extensions (user_id, source_id, restoration_id, opened_at, expires_at)
        VALUES (${command.userId}::uuid, ${split.sourceId}::uuid, ${command.restorationId}::uuid,
          ${clock.restoredAt}, point_extension_deadline(${clock.restoredAt}::timestamptz))
        ON CONFLICT (user_id, source_id) DO NOTHING`;
      const [extension] = await tx.$queryRaw<Array<{ expiresAt: Date }>>`
        SELECT expires_at AS "expiresAt" FROM point_source_extensions
        WHERE user_id = ${command.userId}::uuid AND source_id = ${split.sourceId}::uuid`;
      expiresAt = extension.expiresAt;
    }
    await tx.$executeRaw`UPDATE point_sources SET remaining = remaining + ${split.amount},
      extended_remaining = extended_remaining + ${afterExpiry ? split.amount : 0}
      WHERE user_id = ${command.userId}::uuid AND source_id = ${split.sourceId}::uuid`;
    await tx.$executeRaw`INSERT INTO point_restoration_splits (user_id, restoration_id, redemption_id, source_id, amount, expires_at)
      VALUES (${command.userId}::uuid, ${command.restorationId}::uuid, ${command.redemptionId}::uuid,
        ${split.sourceId}::uuid, ${split.amount}, ${expiresAt})`;
  }
  return restorationSnapshot(tx, command, redemption.amount, clock.restoredAt);
}

/** Returns immutable replay facts; an expired deadline is not renewed here. */
async function restorationSnapshot(
  tx: Prisma.TransactionClient,
  command: RestorePoints,
  amount: number,
  restoredAt: Date,
): Promise<RestorationResult> {
  const funding = await tx.$queryRaw<RestorationResult['funding']>`
    SELECT source_id AS "sourceId", amount, expires_at AS "expiresAt" FROM point_restoration_splits
    WHERE user_id = ${command.userId}::uuid AND restoration_id = ${command.restorationId}::uuid
    ORDER BY expires_at, source_id`;
  return { amount, restoredAt, funding };
}

const expirySchema = z
  .object({ userId: uuid, operationId: uuid, sourceId: uuid })
  .strict();
const expiryBatchSchema = z
  .object({
    userId: uuid,
    afterSourceId: uuid.optional(),
    limit: z.number().int().min(1).max(500).default(500),
  })
  .strict();
export type ExpireSourcePoints = z.input<typeof expirySchema>;
export type ExpirePointsBatch = z.input<typeof expiryBatchSchema>;
export interface PointExpiryEntry {
  id: string;
  bucket: 'ORIGINAL' | 'EXTENDED';
  amount: number;
  deadline: Date;
  creditWatermark: bigint;
}
export interface PointExpiryResult {
  operationId: string;
  sourceId: string;
  decisionAt: Date;
  amount: number;
  entries: PointExpiryEntry[];
}
export interface PointExpiryBatchResult {
  decisionAt: Date;
  operations: PointExpiryResult[];
  nextSourceId: string | null;
}

/** Reads only saved evidence, including a saved zero decision, for exact replay. */
async function expirySnapshot(
  tx: Prisma.TransactionClient,
  userId: string,
  operationId: string,
): Promise<PointExpiryResult | null> {
  const [header] = await tx.$queryRaw<
    Array<Omit<PointExpiryResult, 'entries'>>
  >`
    SELECT operation_id AS "operationId", source_id AS "sourceId", decision_at AS "decisionAt", amount
    FROM point_expiry_operations WHERE user_id = ${userId}::uuid AND operation_id = ${operationId}::uuid`;
  if (!header) return null;
  const entries = await tx.$queryRaw<PointExpiryEntry[]>`
    SELECT id, bucket, amount, deadline, credit_watermark AS "creditWatermark"
    FROM point_expiry_entries WHERE user_id = ${userId}::uuid AND operation_id = ${operationId}::uuid ORDER BY bucket`;
  return { ...header, entries };
}

/** Locks fresh bucket quantities; entry triggers atomically retire and protect their totals. */
async function expireAt(
  tx: Prisma.TransactionClient,
  command: ExpireSourcePoints,
  decisionAt: Date,
): Promise<PointExpiryResult> {
  const [source] = await tx.$queryRaw<
    Array<{
      remaining: number;
      extendedRemaining: number;
      originalExpiresAt: Date;
      originalWatermark: bigint;
      extendedWatermark: bigint;
    }>
  >`SELECT remaining, extended_remaining AS "extendedRemaining", original_expires_at AS "originalExpiresAt",
      restored - extended_restored AS "originalWatermark", extended_restored AS "extendedWatermark"
    FROM point_sources WHERE user_id = ${command.userId}::uuid AND source_id = ${command.sourceId}::uuid FOR UPDATE`;
  if (!source) throw new Error('Point expiry source not found');
  const [extension] = await tx.$queryRaw<Array<{ deadline: Date }>>`
    SELECT expires_at AS deadline FROM point_source_extensions WHERE user_id = ${command.userId}::uuid AND source_id = ${command.sourceId}::uuid`;
  const entries: PointExpiryEntry[] = [];
  if (
    source.originalExpiresAt <= decisionAt &&
    source.remaining > source.extendedRemaining
  )
    entries.push({
      id: randomUUID(),
      bucket: 'ORIGINAL',
      amount: source.remaining - source.extendedRemaining,
      deadline: source.originalExpiresAt,
      creditWatermark: source.originalWatermark,
    });
  if (
    extension &&
    extension.deadline <= decisionAt &&
    source.extendedRemaining > 0
  )
    entries.push({
      id: randomUUID(),
      bucket: 'EXTENDED',
      amount: source.extendedRemaining,
      deadline: extension.deadline,
      creditWatermark: source.extendedWatermark,
    });
  const amount = entries.reduce((sum, entry) => sum + entry.amount, 0);
  await tx.$executeRaw`INSERT INTO point_expiry_operations(user_id,operation_id,source_id,decision_at,amount)
    VALUES (${command.userId}::uuid,${command.operationId}::uuid,${command.sourceId}::uuid,${decisionAt},${amount})`;
  for (const entry of entries) {
    await tx.$executeRaw`INSERT INTO point_expiry_entries(id,user_id,operation_id,source_id,bucket,amount,deadline,credit_watermark)
      VALUES (${entry.id}::uuid,${command.userId}::uuid,${command.operationId}::uuid,${command.sourceId}::uuid,
        ${entry.bucket},${entry.amount},${entry.deadline},${entry.creditWatermark})`;
  }
  return {
    operationId: command.operationId,
    sourceId: command.sourceId,
    decisionAt,
    amount,
    entries: entries.sort((a, b) => a.bucket.localeCompare(b.bucket)),
  };
}

/**
 * Retires full currently due buckets without accepting an amount or changing
 * deadlines. Requires a caller-owned READ COMMITTED transaction and profile.
 * Exact replay returns the original evidence before reading a new clock, even
 * when a later restoration has credited additional already expired points.
 */
export async function expireSourcePoints(
  tx: Prisma.TransactionClient,
  input: ExpireSourcePoints,
): Promise<PointExpiryResult> {
  const command = expirySchema.parse(input);
  await lockProfile(tx, command.userId);
  await requireReadCommitted(tx);
  const saved = await expirySnapshot(tx, command.userId, command.operationId);
  if (saved) {
    if (saved.sourceId !== command.sourceId)
      throw new Error('Point expiry identity conflict');
    return saved;
  }
  const [clock] = await tx.$queryRaw<Array<{ decisionAt: Date }>>`
    SELECT points_decision_time() AS "decisionAt"`;
  return expireAt(tx, command, clock.decisionAt);
}

/** Builds one bounded portion of the circular due-source UUID scan. */
function expiryCandidates(
  userId: string,
  decisionAt: Date,
  bound: Prisma.Sql,
  limit: number,
): Prisma.Sql {
  return Prisma.sql`SELECT s.source_id AS "sourceId" FROM point_sources s
    LEFT JOIN point_source_extensions e USING (user_id, source_id)
    WHERE s.user_id = ${userId}::uuid AND ${bound}
      AND ((s.original_expires_at <= ${decisionAt} AND s.remaining > s.extended_remaining)
        OR (e.expires_at <= ${decisionAt} AND s.extended_remaining > 0))
    ORDER BY s.source_id LIMIT ${limit}`;
}

/**
 * Retires at most 500 sources for one profile in the caller's transaction.
 * A circular UUID scan uses at most two bounded candidate queries and one
 * post-lock decision time. Lookahead includes due credits behind the cursor;
 * no source is processed twice within a call. The cursor is progress, not a
 * batch idempotency key: restart may advance other sources, while persisted
 * bucket watermarks prevent retiring a credited quantity twice.
 */
export async function expirePointsBatch(
  tx: Prisma.TransactionClient,
  input: ExpirePointsBatch,
): Promise<PointExpiryBatchResult> {
  const command = expiryBatchSchema.parse(input);
  const decisionAt = await availabilityDecisionTime(tx, command.userId);
  const rows = await tx.$queryRaw<Array<{ sourceId: string }>>(
    expiryCandidates(
      command.userId,
      decisionAt,
      command.afterSourceId
        ? Prisma.sql`s.source_id > ${command.afterSourceId}::uuid`
        : Prisma.sql`true`,
      command.limit + 1,
    ),
  );
  if (command.afterSourceId && rows.length < command.limit + 1) {
    rows.push(
      ...(await tx.$queryRaw<Array<{ sourceId: string }>>(
        expiryCandidates(
          command.userId,
          decisionAt,
          Prisma.sql`s.source_id <= ${command.afterSourceId}::uuid`,
          command.limit + 1 - rows.length,
        ),
      )),
    );
  }
  const operations: PointExpiryResult[] = [];
  for (const row of rows.slice(0, command.limit))
    operations.push(
      await expireAt(
        tx,
        {
          userId: command.userId,
          sourceId: row.sourceId,
          operationId: randomUUID(),
        },
        decisionAt,
      ),
    );
  return {
    decisionAt,
    operations,
    nextSourceId:
      rows.length > command.limit
        ? operations[operations.length - 1].sourceId
        : null,
  };
}

export interface PointExpiryLedgerEntry extends PointExpiryEntry {
  profileDebit: number;
  balanceAfter: number;
}
export interface PointExpiryLedgerResult extends PointExpiryResult {
  balanceBefore: number;
  balanceAfter: number;
  entries: PointExpiryLedgerEntry[];
}
export interface PointExpiryLedgerBatchResult {
  decisionAt: Date;
  operations: PointExpiryLedgerResult[];
  nextSourceId: string | null;
}

const EXPIRY_RECONCILIATION =
  'Source expiry reconciliation required: unsupported projection basis';

/** Reads historical application results without consulting current projection or time. */
async function expiryLedgerSnapshot(
  tx: Prisma.TransactionClient,
  saved: PointExpiryResult,
  userId: string,
): Promise<PointExpiryLedgerResult> {
  const [application] = await tx.$queryRaw<
    Array<{ balanceBefore: number; balanceAfter: number }>
  >`SELECT balance_before AS "balanceBefore", balance_after AS "balanceAfter"
    FROM point_expiry_applications WHERE user_id=${userId}::uuid AND operation_id=${saved.operationId}::uuid`;
  if (!application) throw new Error(EXPIRY_RECONCILIATION);
  const bindings = await tx.$queryRaw<
    Array<{ id: string; profileDebit: number; balanceAfter: number }>
  >`SELECT entry_id AS id, profile_debit AS "profileDebit", balance_after AS "balanceAfter"
    FROM point_expiry_entry_applications WHERE user_id=${userId}::uuid AND operation_id=${saved.operationId}::uuid`;
  const entries = saved.entries.map((entry) => {
    const binding = bindings.find((row) => row.id === entry.id);
    if (!binding) throw new Error(EXPIRY_RECONCILIATION);
    return {
      ...entry,
      profileDebit: binding.profileDebit,
      balanceAfter: binding.balanceAfter,
    };
  });
  return { ...saved, ...application, entries };
}

/**
 * The caller supplies a trusted source-backed context, never a legacy balance
 * imported as sources. A pending credited expiry remains in this projection.
 * Only bound refunds after their saved deadline create permanently unavailable
 * credits that were never added to the profile. Previous applications remove
 * exactly those credits from this cumulative quantity when retiring them.
 */
async function expiryProjectionBasis(
  tx: Prisma.TransactionClient,
  userId: string,
  decisionAt: Date,
  sourceIds: string[],
): Promise<{ balance: number; uncredited: Record<string, string> }> {
  const selected = sourceIds.length
    ? Prisma.sql`s.source_id IN (${Prisma.join(sourceIds.map((id) => Prisma.sql`${id}::uuid`))})`
    : Prisma.sql`false`;
  const [basis] = await tx.$queryRaw<
    Array<{
      projected: bigint;
      invalid: boolean;
      future: boolean;
      unsupported: boolean;
      uncredited: Record<string, string>;
    }>
  >`WITH late AS (
    SELECT f.source_id, sum(f.amount::bigint) AS amount
    FROM point_restoration_splits f JOIN point_restorations h USING(user_id,restoration_id)
    WHERE f.user_id=${userId}::uuid AND h.refund_ledger_id IS NOT NULL AND h.restored_at>=f.expires_at
    GROUP BY f.source_id
  ), retired AS (
    SELECT e.source_id, sum(e.amount::bigint-a.profile_debit::bigint) AS amount
    FROM point_expiry_entries e JOIN point_expiry_entry_applications a ON a.entry_id=e.id
    WHERE e.user_id=${userId}::uuid AND e.bucket='EXTENDED' GROUP BY e.source_id
  ), state AS (
    SELECT s.source_id, s.remaining, s.extended_remaining, s.issued_at,
      coalesce(l.amount,0)-coalesce(r.amount,0) AS uncredited
    FROM point_sources s LEFT JOIN late l USING(source_id) LEFT JOIN retired r USING(source_id)
    WHERE s.user_id=${userId}::uuid
  ) SELECT coalesce(sum(s.remaining::bigint-s.uncredited),0)::bigint AS projected,
    coalesce(bool_or(s.uncredited<0 OR s.uncredited>s.extended_remaining),false) AS invalid,
    coalesce(bool_or(s.issued_at>${decisionAt}),false) AS future,
    coalesce(jsonb_object_agg(s.source_id::text,s.uncredited::text) FILTER (WHERE ${selected}),'{}'::jsonb) AS uncredited,
    (EXISTS(SELECT 1 FROM point_expiry_operations h LEFT JOIN point_expiry_applications a USING(user_id,operation_id)
      WHERE h.user_id=${userId}::uuid AND h.amount>0 AND a.operation_id IS NULL)
    OR EXISTS(SELECT 1 FROM point_redemptions d WHERE d.user_id=${userId}::uuid AND d.checkout_debit_id IS NULL
      AND NOT EXISTS(SELECT 1 FROM points_transactions t WHERE t.id=d.debit_ref AND t.user_id=d.user_id
         AND t.points=-d.amount AND t.type IN ('ADMIN_DEDUCTION','DEBT_SETTLEMENT','REWARD_REVERSAL')))
    OR EXISTS(SELECT 1 FROM point_restorations h WHERE h.user_id=${userId}::uuid AND h.refund_ledger_id IS NULL
      AND NOT EXISTS(SELECT FROM points_transactions t WHERE t.id=h.restoration_id AND t.user_id=h.user_id
        AND t.type='REWARD_RESTORE' AND t.points=h.amount))) AS unsupported
    FROM state s`;
  const profile = await tx.loyaltyProfile.findUniqueOrThrow({
    where: { userId },
  });
  if (
    basis.invalid ||
    basis.future ||
    basis.unsupported ||
    basis.projected < 0n ||
    basis.projected > 2147483647n ||
    BigInt(profile.balance) !== basis.projected
  )
    throw new Error(EXPIRY_RECONCILIATION);
  return { balance: profile.balance, uncredited: basis.uncredited };
}

/** Applies full nominal ledger quantities and only their still-credited projection share. */
async function applyExpiryLedger(
  tx: Prisma.TransactionClient,
  userId: string,
  saved: PointExpiryResult,
  balanceBefore: number,
  uncredited: bigint,
): Promise<PointExpiryLedgerResult> {
  let balanceAfter = balanceBefore;
  const entries = saved.entries.map((entry) => {
    const debit =
      BigInt(entry.amount) - (entry.bucket === 'EXTENDED' ? uncredited : 0n);
    if (
      debit < 0n ||
      debit > BigInt(entry.amount) ||
      debit > BigInt(balanceAfter)
    )
      throw new Error(EXPIRY_RECONCILIATION);
    const profileDebit = Number(debit);
    balanceAfter -= profileDebit;
    return { ...entry, profileDebit, balanceAfter };
  });
  await tx.$executeRaw`INSERT INTO point_expiry_applications(user_id,operation_id,balance_before,balance_after)
    VALUES (${userId}::uuid,${saved.operationId}::uuid,${balanceBefore},${balanceAfter})`;
  for (const entry of entries) {
    // The evidence UUID was reserved for this ledger. A collision is an error,
    // never permission to choose a different identity or attach another row.
    await tx.pointsTransaction.create({
      data: {
        id: entry.id,
        sourceExpiryEntryId: entry.id,
        userId,
        type: PointsTransactionType.EXPIRE,
        createdAt: saved.decisionAt,
        points: -entry.amount,
        balanceAfter: entry.balanceAfter,
        description: `Expired ${entry.amount} pts from source ${saved.sourceId} (${entry.bucket})`,
      },
    });
    await tx.$executeRaw`INSERT INTO point_expiry_entry_applications(entry_id,user_id,operation_id,profile_debit,balance_after)
      VALUES (${entry.id}::uuid,${userId}::uuid,${saved.operationId}::uuid,${entry.profileDebit},${entry.balanceAfter})`;
  }
  if (entries.length)
    await tx.loyaltyProfile.update({
      where: { userId },
      data: { balance: balanceAfter },
    });
  return { ...saved, balanceBefore, balanceAfter, entries };
}

/**
 * Dormant, caller-owned READ COMMITTED operation. Errors must roll back the
 * caller transaction. Exact replay precedes fresh clock/projection validation;
 * old standalone decisions cannot be assigned fabricated financial history.
 */
export async function expireSourcePointsWithLedger(
  tx: Prisma.TransactionClient,
  input: ExpireSourcePoints,
): Promise<PointExpiryLedgerResult> {
  const command = expirySchema.parse(input);
  await lockProfile(tx, command.userId);
  await requireReadCommitted(tx);
  const saved = await expirySnapshot(tx, command.userId, command.operationId);
  if (saved) {
    if (saved.sourceId !== command.sourceId)
      throw new Error('Point expiry identity conflict');
    return expiryLedgerSnapshot(tx, saved, command.userId);
  }
  const [clock] = await tx.$queryRaw<
    Array<{ decisionAt: Date }>
  >`SELECT points_decision_time() AS "decisionAt"`;
  const basis = await expiryProjectionBasis(
    tx,
    command.userId,
    clock.decisionAt,
    [command.sourceId],
  );
  const retired = await expireAt(tx, command, clock.decisionAt);
  return applyExpiryLedger(
    tx,
    command.userId,
    retired,
    basis.balance,
    BigInt(basis.uncredited[command.sourceId] ?? '0'),
  );
}

/**
 * At most 500 sources, one post-lock decision time and one basis aggregate per
 * page. The circular source UUID cursor is progress, not a batch identity.
 * Unselected due credited quantities remain pending in the profile; availability
 * excludes them immediately and fresh checkout operations continue to fail closed.
 */
export async function expirePointsBatchWithLedger(
  tx: Prisma.TransactionClient,
  input: ExpirePointsBatch,
): Promise<PointExpiryLedgerBatchResult> {
  const command = expiryBatchSchema.parse(input);
  const decisionAt = await availabilityDecisionTime(tx, command.userId);
  return expireBatchAt(tx, command, decisionAt);
}
async function expireBatchAt(
  tx: Prisma.TransactionClient,
  command: z.output<typeof expiryBatchSchema>,
  decisionAt: Date,
) {
  const rows = await tx.$queryRaw<Array<{ sourceId: string }>>(
    expiryCandidates(
      command.userId,
      decisionAt,
      command.afterSourceId
        ? Prisma.sql`s.source_id > ${command.afterSourceId}::uuid`
        : Prisma.sql`true`,
      command.limit + 1,
    ),
  );
  if (command.afterSourceId && rows.length < command.limit + 1)
    rows.push(
      ...(await tx.$queryRaw<Array<{ sourceId: string }>>(
        expiryCandidates(
          command.userId,
          decisionAt,
          Prisma.sql`s.source_id <= ${command.afterSourceId}::uuid`,
          command.limit + 1 - rows.length,
        ),
      )),
    );
  const selected = rows.slice(0, command.limit);
  const basis = await expiryProjectionBasis(
    tx,
    command.userId,
    decisionAt,
    selected.map((row) => row.sourceId),
  );
  const operations: PointExpiryLedgerResult[] = [];
  let balance = basis.balance;
  for (const row of selected) {
    const retired = await expireAt(
      tx,
      {
        userId: command.userId,
        sourceId: row.sourceId,
        operationId: randomUUID(),
      },
      decisionAt,
    );
    const applied = await applyExpiryLedger(
      tx,
      command.userId,
      retired,
      balance,
      BigInt(basis.uncredited[row.sourceId] ?? '0'),
    );
    operations.push(applied);
    balance = applied.balanceAfter;
  }
  return {
    decisionAt,
    operations,
    nextSourceId:
      rows.length > command.limit
        ? operations[operations.length - 1].sourceId
        : null,
  };
}

export interface CheckoutPointsDebit {
  userId: string;
  orderId: string;
  amount: number;
  idempotencyKey: string;
}

/**
 * Dormant checkout orchestration in a caller-owned READ COMMITTED transaction.
 * A fresh command requires an already reconciled profile: balance must equal
 * currently spendable sources. It never backfills or repairs historic data.
 * Replay returns the saved legacy result before consulting today's sources,
 * including old successes without an accounting binding. The trusted caller
 * owns order eligibility and purchase caps; this primitive has no price input.
 * Errors propagate: the caller must roll back the entire transaction.
 */
export async function debitCheckoutPoints(
  tx: Prisma.TransactionClient,
  input: CheckoutPointsDebit,
  sources?: SourceAccounting,
): Promise<PointCommandResult> {
  const command = parsePointCommand({ ...input, operation: 'DEDUCT' });
  if (!command)
    return {
      success: false,
      balanceAfter: 0,
      errorMessage: ERROR_MESSAGES.INVALID_POINT_COMMAND,
    };
  await lockProfile(tx, command.userId);
  await requireReadCommitted(tx);
  const replay = await replayPointCommand(tx, command);
  if (replay) return replay;
  const minimum = sources?.minimum ?? LOYALTY_RULES.MINIMUM_DEDUCTION;
  if (command.amount < minimum)
    return {
      success: false,
      balanceAfter: 0,
      errorMessage: `Minimum deduction is ${minimum} points`,
    };

  const clock = {
    decisionAt: await (sources?.decisionTime(tx) ?? readDecisionTime(tx)),
  };
  if (sources) await settleAt(tx, command.userId, clock.decisionAt);
  const availability = await pointsAvailabilityAt(
    tx,
    command.userId,
    clock.decisionAt,
  );
  const profile = await tx.loyaltyProfile.findUniqueOrThrow({
    where: { userId: command.userId },
  });
  if (BigInt(profile.balance) !== availability.spendable)
    throw new Error('Source balance projection mismatch');
  if (profile.balance < command.amount)
    return {
      success: false,
      balanceAfter: profile.balance,
      errorMessage: ERROR_MESSAGES.INSUFFICIENT_POINTS,
    };

  const balanceAfter = profile.balance - command.amount;
  const racedReplay = await claimPointCommand(tx, command, balanceAfter);
  if (racedReplay) return racedReplay;
  const debit = await tx.pointsTransaction.create({
    data: {
      userId: command.userId,
      type: PointsTransactionType.BURN_DISCOUNT,
      createdAt: clock.decisionAt,
      points: -command.amount,
      balanceAfter,
      orderId: command.orderId,
      description: `Redeemed ${command.amount} pts for order ${command.orderId}`,
    },
  });
  await tx.checkoutDebit.create({ data: { debitId: debit.id } });
  await redeemPointsAt(
    tx,
    {
      userId: command.userId,
      redemptionId: randomUUID(),
      debitRef: debit.id,
      amount: command.amount,
    },
    clock.decisionAt,
    { checkoutDebitId: debit.id, commandEventId: command.idempotencyKey },
  );
  await tx.loyaltyProfile.update({
    where: { userId: command.userId },
    data: {
      balance: balanceAfter,
      lastActivityAt: clock.decisionAt,
    },
  });
  if (sources) await sources.updateExpiry(tx, command.userId, clock.decisionAt);
  return { success: true, balanceAfter, errorMessage: '' };
}

/** Dormant full checkout compensation. Errors require caller transaction rollback. */
export async function refundCheckoutPoints(
  tx: Prisma.TransactionClient,
  input: CheckoutPointsDebit,
  sources?: SourceAccounting,
): Promise<PointCommandResult> {
  const command = parsePointCommand({ ...input, operation: 'REFUND' });
  const reject = (errorMessage: string): PointCommandResult => ({
    success: false,
    balanceAfter: 0,
    errorMessage,
  });
  if (!command) return reject(ERROR_MESSAGES.INVALID_POINT_COMMAND);
  await lockProfile(tx, command.userId);
  await requireReadCommitted(tx);
  const replay = await replayPointCommand(tx, command);
  if (replay) return replay;
  const debits = await tx.pointsTransaction.findMany({
    where: {
      userId: command.userId,
      orderId: command.orderId,
      type: PointsTransactionType.BURN_DISCOUNT,
      points: { lt: 0 },
    },
    take: 2,
  });
  if (!debits.length) return reject(ERROR_MESSAGES.REFUND_DEBIT_NOT_FOUND);
  if (debits.length !== 1) return reject(ERROR_MESSAGES.REFUND_RECONCILIATION);
  const debit = debits[0];
  const checkout = await tx.checkoutDebit.findUnique({
    where: { debitId: debit.id },
  });
  const priorRefund = await tx.pointsTransaction.findFirst({
    where: {
      userId: command.userId,
      orderId: command.orderId,
      type: PointsTransactionType.REFUND,
    },
  });
  if (priorRefund || checkout?.refundId)
    return reject(ERROR_MESSAGES.REFUND_ALREADY_COMPENSATED);
  if (command.amount !== -debit.points)
    return reject(ERROR_MESSAGES.REFUND_AMOUNT_MISMATCH);
  const redemption = await tx.pointRedemption.findUnique({
    where: { checkoutDebitId: debit.id },
    include: { restoration: true },
  });
  if (
    !checkout ||
    !redemption ||
    redemption.userId !== command.userId ||
    redemption.debitRef !== debit.id ||
    redemption.amount !== command.amount ||
    !redemption.commandEventId
  )
    return reject(ERROR_MESSAGES.REFUND_RECONCILIATION);
  if (redemption.restoration)
    return reject(ERROR_MESSAGES.REFUND_ALREADY_COMPENSATED);
  const clock = {
    decisionAt: await (sources?.decisionTime(tx) ?? readDecisionTime(tx)),
  };
  if (sources) await settleAt(tx, command.userId, clock.decisionAt);
  const before = await pointsAvailabilityAt(
    tx,
    command.userId,
    clock.decisionAt,
  );
  const profile = await tx.loyaltyProfile.findUniqueOrThrow({
    where: { userId: command.userId },
  });
  if (BigInt(profile.balance) !== before.spendable)
    throw new Error('Source balance projection mismatch');
  // Predict using the same policy and clock as restoration, before claiming a
  // globally shared key. A lost claim must return without any financial writes.
  const [projection] = await tx.$queryRaw<Array<{ delta: bigint }>>`
    SELECT coalesce(sum(CASE WHEN s.original_expires_at > ${clock.decisionAt}
      OR coalesce(e.expires_at, point_extension_deadline(${clock.decisionAt}::timestamptz)) > ${clock.decisionAt}
      THEN f.amount::bigint ELSE 0 END),0)::bigint AS delta
    FROM point_funding f JOIN point_sources s USING (user_id, source_id)
    LEFT JOIN point_source_extensions e USING (user_id, source_id)
    WHERE f.user_id = ${command.userId}::uuid AND f.redemption_id = ${redemption.redemptionId}::uuid`;
  const projected = before.spendable + projection.delta;
  if (projected < 0n || projected > 2147483647n)
    throw new Error('Source balance exceeds int32');
  const debtPayment = sources
    ? await sources.debtPayment(tx, command.userId, Number(projection.delta))
    : 0;
  const balanceAfter = Number(projected) - debtPayment;
  // The refund ledger precedes debt settlement. Replays return the final balance.
  const racedReplay = await claimPointCommand(
    tx,
    command,
    Number(projected),
    debtPayment ? balanceAfter : undefined,
  );
  if (racedReplay) return racedReplay;
  const refund = await tx.pointsTransaction.create({
    data: {
      userId: command.userId,
      orderId: command.orderId,
      type: PointsTransactionType.REFUND,
      createdAt: clock.decisionAt,
      points: command.amount,
      balanceAfter: Number(projected),
      description: `Refund for failed order ${command.orderId}`,
    },
  });
  const linked = await tx.checkoutDebit.updateMany({
    where: { debitId: debit.id, refundId: null },
    data: { refundId: refund.id },
  });
  if (linked.count !== 1)
    throw new Error('Checkout compensation ownership changed');
  await restorePointsAt(
    tx,
    {
      userId: command.userId,
      redemptionId: redemption.redemptionId,
      restorationId: randomUUID(),
    },
    clock.decisionAt,
    { refundLedgerId: refund.id, commandEventId: command.idempotencyKey },
  );
  const after = await pointsAvailabilityAt(
    tx,
    command.userId,
    clock.decisionAt,
  );
  if (sources)
    await sources.repay(
      tx,
      command.userId,
      clock.decisionAt,
      debtPayment,
      balanceAfter,
    );
  if (after.spendable !== projected)
    throw new Error('Restoration projection mismatch');
  await tx.loyaltyProfile.update({
    where: { userId: command.userId },
    data: { balance: balanceAfter },
  });
  if (sources) await sources.updateExpiry(tx, command.userId, clock.decisionAt);
  return { success: true, balanceAfter, errorMessage: '' };
}

// Registered only in the isolated target economy. Legacy profiles have no source provenance.
export class SourceAccounting {
  async decisionTime(tx: Prisma.TransactionClient): Promise<Date> {
    return readDecisionTime(tx);
  }

  // Expiry can write several linked ledger rows per source under the profile lock.
  readonly transactionOptions = { timeout: 30_000 };

  async balances(tx: Prisma.TransactionClient, userIds: string[]) {
    if (!userIds.length) return new Map<string, number>();
    const availability = sourceAvailabilitySql(
      Prisma.sql`p.id`,
      Prisma.sql`clock.at_time`,
    );
    const rows = await tx.$queryRaw<{ userId: string; balance: number }[]>`
      WITH clock AS MATERIALIZED (SELECT points_decision_time() AS at_time)
      SELECT p.id AS "userId", coalesce(sum(a.available),0)::int AS balance
      FROM unnest(ARRAY[${Prisma.join(userIds)}]::uuid[]) p(id)
      CROSS JOIN clock LEFT JOIN LATERAL (${availability}) a ON true
      GROUP BY p.id`;
    return new Map(rows.map((row) => [row.userId, row.balance]));
  }

  readonly minimum = 25;
  async debtPayment(
    tx: Prisma.TransactionClient,
    userId: string,
    credit: number,
  ) {
    const [row] = await tx.$queryRaw<{ amount: bigint }[]>`
      SELECT least(coalesce(sum(amount-settled),0),${credit}::bigint)::bigint AS amount
      FROM point_debts WHERE user_id=${userId}::uuid AND settled<amount`;
    return Number(row.amount);
  }

  async repay(
    tx: Prisma.TransactionClient,
    userId: string,
    at: Date,
    amount: number,
    balance: number,
  ) {
    if (!amount) return;

    let left = amount;
    while (left > 0) {
      const debts = await tx.pointDebt.findMany({
        where: { userId, settled: { lt: tx.pointDebt.fields.amount } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: 100,
      });
      if (!debts.length) throw new Error('Debt settlement mismatch');
      for (const debt of debts) {
        const paid = Math.min(left, debt.amount - debt.settled);
        // Each settlement can be reversed independently if its entitlement returns.
        const payment = await tx.pointsTransaction.create({
          data: {
            userId,
            type: 'DEBT_SETTLEMENT',
            points: -paid,
            balanceAfter: balance + left - paid,
            createdAt: at,
          },
        });
        await redeemPointsAt(
          tx,
          {
            userId,
            amount: paid,
            redemptionId: payment.id,
            debitRef: payment.id,
          },
          at,
        );
        await tx.pointDebt.update({
          where: { id: debt.id },
          data: { settled: { increment: paid } },
        });
        await tx.pointDebtSettlement.create({
          data: { debtId: debt.id, transactionId: payment.id, amount: paid },
        });
        left -= paid;
        if (!left) break;
      }
    }
    await tx.loyaltyProfile.update({ where: { userId }, data: { balance } });
  }

  async revoke(
    tx: Prisma.TransactionClient,
    userId: string,
    key: string,
    at: Date,
  ) {
    const [grant] = await tx.$queryRaw<
      {
        amount: number;
        sourceId: string | null;
        remaining: number;
        expired: bigint;
      }[]
    >`
 SELECT e.amount,e.source_id AS "sourceId",coalesce(s.remaining,0) AS remaining,coalesce(s.expired,0)+coalesce(s.extended_expired,0) AS expired
 FROM reward_entitlements e LEFT JOIN point_sources s ON s.user_id=e.user_id AND s.source_id=e.source_id
 WHERE e.user_id=${userId}::uuid AND e.entitlement=${key} AND e.revoked_at IS NULL`;
    if (!grant) return;
    const id = randomUUID();
    const missing = grant.amount - grant.remaining - Number(grant.expired);
    if (missing < 0 || (!grant.sourceId && grant.amount))
      throw new Error('Invalid reward source');
    const profile = await tx.loyaltyProfile.update({
      where: { userId },
      data: {
        balance: { decrement: grant.remaining },
        lifetimePoints: { decrement: grant.amount },
      },
    });
    let debitId: string | null = null;
    if (grant.remaining && grant.sourceId) {
      const debit = await tx.pointsTransaction.create({
        data: {
          userId,
          points: -grant.remaining,
          balanceAfter: profile.balance,
          type: 'REWARD_REVERSAL',
          description: key,
          createdAt: at,
        },
      });
      debitId = debit.id;
      await redeemPointsAt(
        tx,
        {
          userId,
          amount: grant.remaining,
          redemptionId: debit.id,
          debitRef: debit.id,
        },
        at,
        undefined,
        grant.sourceId,
      );
    }
    const debt = missing
      ? await tx.pointDebt.create({
          data: { userId, originRef: id, amount: missing, createdAt: at },
        })
      : null;
    await tx.$executeRaw`INSERT INTO reward_reversals(id,user_id,entitlement,debit_id,debt_id,revoked_at)
 VALUES (${id}::uuid,${userId}::uuid,${key},${debitId}::uuid,${debt?.id ?? null}::uuid,${at})`;
    await tx.$executeRaw`UPDATE reward_entitlements SET revoked_at=${at} WHERE user_id=${userId}::uuid AND entitlement=${key}`;
    const payment = await this.debtPayment(tx, userId, profile.balance);
    await this.repay(tx, userId, at, payment, profile.balance - payment);
    await this.updateExpiry(tx, userId, at);
  }

  async reinstate(
    tx: Prisma.TransactionClient,
    userId: string,
    key: string,
    at: Date,
  ) {
    const [row] = await tx.$queryRaw<
      {
        id: string;
        debitId: string | null;
        debtId: string | null;
        amount: number;
      }[]
    >`
 SELECT r.id,r.debit_id AS "debitId",r.debt_id AS "debtId",e.amount
 FROM reward_reversals r JOIN reward_entitlements e USING(user_id,entitlement)
 WHERE r.user_id=${userId}::uuid AND r.entitlement=${key} AND r.restored_at IS NULL`;
    if (!row) return;
    const redemptions = row.debitId ? [row.debitId] : [];
    let cancelled = 0;
    if (row.debtId) {
      const debt = await tx.pointDebt.findUniqueOrThrow({
        where: { id: row.debtId },
        include: { settlements: true },
      });
      cancelled = debt.amount - debt.settled;
      await tx.pointDebt.update({
        where: { id: debt.id },
        data: { settled: debt.amount },
      });
      for (const settlement of debt.settlements)
        redemptions.push(settlement.transactionId);
    }
    await tx.loyaltyProfile.update({
      where: { userId },
      data: { lifetimePoints: { increment: row.amount } },
    });
    for (const redemptionId of redemptions) {
      const restorationId = randomUUID();
      const restored = await restorePointsAt(
        tx,
        { userId, restorationId, redemptionId },
        at,
      );
      const profile = await tx.loyaltyProfile.update({
        where: { userId },
        data: { balance: { increment: restored.amount } },
      });
      await tx.pointsTransaction.create({
        data: {
          id: restorationId,
          userId,
          type: 'REWARD_RESTORE',
          points: restored.amount,
          balanceAfter: profile.balance,
          description: key,
          createdAt: at,
        },
      });
    }
    await tx.$executeRaw`UPDATE reward_reversals SET restored_at=${at},debt_cancelled=${cancelled} WHERE id=${row.id}::uuid`;
    await tx.$executeRaw`UPDATE reward_entitlements SET revoked_at=NULL WHERE user_id=${userId}::uuid AND entitlement=${key}`;
    await settleAt(tx, userId, at);
    const profile = await tx.loyaltyProfile.findUniqueOrThrow({
      where: { userId },
    });
    const payment = await this.debtPayment(tx, userId, profile.balance);
    await this.repay(tx, userId, at, payment, profile.balance - payment);
    await this.updateExpiry(tx, userId, at);
  }
  async record(
    tx: Prisma.TransactionClient,
    ledger: {
      id: string;
      userId: string;
      points: number;
      balanceAfter: number;
    },
    at: Date,
  ) {
    const { userId, id, points, balanceAfter } = ledger;
    let balance = balanceAfter;
    if (points > 0) {
      const [expiry] = await tx.$queryRaw<{ deadline: Date }[]>`
        SELECT ((${at}::timestamptz AT TIME ZONE 'Europe/Kyiv') + interval '12 months')
        AT TIME ZONE 'Europe/Kyiv' AS deadline`;
      await issuePointsSource(tx, {
        userId,
        sourceId: id,
        sourceRef: id,
        amount: points,
        issuedAt: at,
        originalExpiresAt: expiry.deadline,
      });
      const paid = await this.debtPayment(tx, userId, points);
      balance -= paid;
      await this.repay(tx, userId, at, paid, balance);
    } else if (points < 0) {
      await redeemPointsAt(
        tx,
        { userId, amount: -points, redemptionId: id, debitRef: id },
        at,
      );
    }
    await this.updateExpiry(tx, userId, at);
    return balance;
  }

  async available(tx: Prisma.TransactionClient, userId: string) {
    const decisionAt = await availabilityDecisionTime(tx, userId);
    await expiryProjectionBasis(tx, userId, decisionAt, []);
    const sourceGroup = { key: '' };
    const projection = await pointsAvailabilityAt(
      tx,
      userId,
      decisionAt,
      sourceGroup,
    );
    return {
      expirySourceKey: sourceGroup.key,
      balance: Number(projection.spendable),
      expiry: projection.nextExpiry,
      expiring: projection.expiring,
    };
  }

  async settle(tx: Prisma.TransactionClient, userId: string) {
    await lockProfile(tx, userId);
    await requireReadCommitted(tx);
    const decisionAt = await this.decisionTime(tx);
    await settleAt(tx, userId, decisionAt);
    return decisionAt;
  }

  async updateExpiry(
    tx: Prisma.TransactionClient,
    userId: string,
    decisionAt: Date,
  ) {
    const projection = await pointsAvailabilityAt(tx, userId, decisionAt);
    const profile = await tx.loyaltyProfile.findUniqueOrThrow({
      where: { userId },
    });
    if (BigInt(profile.balance) !== projection.spendable)
      throw new Error('Source balance projection mismatch');
    await tx.loyaltyProfile.update({
      where: { userId },
      data: { balanceExpiresAt: projection.nextExpiry },
    });
  }

  async expire(tx: Prisma.TransactionClient, userId: string) {
    const result = await expirePointsBatchWithLedger(tx, { userId });
    if (!result.nextSourceId)
      await this.updateExpiry(tx, userId, result.decisionAt);
    return result.operations.length > 0;
  }
}

async function settleAt(
  tx: Prisma.TransactionClient,
  userId: string,
  decisionAt: Date,
) {
  const input = expiryBatchSchema.parse({ userId });
  let more: boolean;
  do {
    const batch = await expireBatchAt(tx, input, decisionAt);
    more = batch.nextSourceId !== null;
  } while (more);
}
