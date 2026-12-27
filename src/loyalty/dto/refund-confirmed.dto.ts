import { createHash } from 'node:crypto';
import { PermanentMessageError } from '../consumers/message-failure';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CURRENCY_RE = /^[A-Z]{3}$/;

export interface ParsedRefundConfirmedFact {
  schemaVersion: 1;
  eventId: string;
  refundOperationId: string;
  orderId: string;
  purchaseId: string;
  userId: string;
  sessionId: string;
  paidAmount: string;
  currency: string | null;
  confirmedAtUtc: Date;
  fingerprint: string;
}

function requireUuid(value: unknown): string {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    throw new PermanentMessageError('INVALID_REFUND_PAYLOAD');
  }
  return value.toLowerCase();
}

function parsePaidAmount(value: unknown): {
  numeric: number;
  normalized: string;
} {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) {
      throw new PermanentMessageError('INVALID_REFUND_PAYLOAD');
    }
    return { numeric: value, normalized: value.toFixed(2) };
  }
  if (typeof value === 'string' && /^\d+(\.\d{1,2})?$/.test(value.trim())) {
    const parsed = Number(value.trim());
    if (!Number.isFinite(parsed) || parsed < 0) {
      throw new PermanentMessageError('INVALID_REFUND_PAYLOAD');
    }
    return { numeric: parsed, normalized: parsed.toFixed(2) };
  }
  throw new PermanentMessageError('INVALID_REFUND_PAYLOAD');
}

export function parseRefundConfirmedV1(
  input: unknown,
): ParsedRefundConfirmedFact {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new PermanentMessageError('INVALID_REFUND_PAYLOAD');
  }
  const raw = input as Record<string, unknown>;
  if (raw.schemaVersion !== 1) {
    throw new PermanentMessageError('INVALID_REFUND_PAYLOAD');
  }

  const eventId = requireUuid(raw.eventId);
  const refundOperationId = requireUuid(raw.refundOperationId);
  const orderId = requireUuid(raw.orderId);
  const purchaseId = requireUuid(raw.purchaseId);
  const userId = requireUuid(raw.userId);
  const sessionId = requireUuid(raw.sessionId);

  const { numeric, normalized } = parsePaidAmount(raw.paidAmount);

  let currency: string | null;
  if (numeric === 0) {
    if (raw.currency !== null && raw.currency !== undefined) {
      throw new PermanentMessageError('INVALID_REFUND_PAYLOAD');
    }
    currency = null;
  } else {
    if (typeof raw.currency !== 'string' || !CURRENCY_RE.test(raw.currency)) {
      throw new PermanentMessageError('INVALID_REFUND_PAYLOAD');
    }
    currency = raw.currency;
  }

  if (typeof raw.confirmedAtUtc !== 'string') {
    throw new PermanentMessageError('INVALID_REFUND_PAYLOAD');
  }
  const confirmedAtUtc = new Date(raw.confirmedAtUtc);
  if (Number.isNaN(confirmedAtUtc.getTime())) {
    throw new PermanentMessageError('INVALID_REFUND_PAYLOAD');
  }

  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify([
        1,
        eventId,
        refundOperationId,
        orderId,
        purchaseId,
        userId,
        sessionId,
        normalized,
        currency,
        confirmedAtUtc.toISOString(),
      ]),
    )
    .digest('hex');

  return {
    schemaVersion: 1,
    eventId,
    refundOperationId,
    orderId,
    purchaseId,
    userId,
    sessionId,
    paidAmount: normalized,
    currency,
    confirmedAtUtc,
    fingerprint,
  };
}
