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

function parsePaidAmount(value: unknown): string {
  const raw = typeof value === 'number' ? String(value) : value;
  if (typeof raw !== 'string' || !/^\d+(\.\d{1,2})?$/.test(raw.trim())) {
    throw new PermanentMessageError('INVALID_REFUND_PAYLOAD');
  }
  const [whole, fraction = ''] = raw.trim().split('.');
  const units = whole.replace(/^0+(?=\d)/, '');
  const cents = fraction.padEnd(2, '0');
  // Decimal(18,2). Larger exact amounts must arrive as strings.
  if (
    units.length > 16 ||
    (typeof value === 'number' && !Number.isSafeInteger(Number(units + cents)))
  ) {
    throw new PermanentMessageError('INVALID_REFUND_PAYLOAD');
  }
  return `${units}.${cents}`;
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

  const normalized = parsePaidAmount(raw.paidAmount);

  let currency: string | null;
  if (normalized === '0.00') {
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
