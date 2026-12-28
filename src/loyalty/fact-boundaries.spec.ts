import { expect, it } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { parseRefundConfirmedV1 } from './dto/refund-confirmed.dto';
import { addYears } from './profile-expiry';

const fact = {
  schemaVersion: 1,
  eventId: randomUUID(),
  refundOperationId: randomUUID(),
  orderId: randomUUID(),
  userId: randomUUID(),
  sessionId: randomUUID(),
  currency: 'UAH',
  confirmedAtUtc: new Date().toISOString(),
};

function parse(paidAmount: string | number) {
  return parseRefundConfirmedV1({
    ...fact,
    purchaseId: fact.orderId,
    paidAmount,
  });
}

it.each([0.001, '0.001', 1e16, '10000000000000000'])(
  'rejects unrepresentable refund %s',
  (amount) => {
    expect(() => parse(amount)).toThrow();
  },
);

it('normalizes decimal strings without floating point conversion', () => {
  expect(parse(12.3)).toEqual(parse('012.30'));
  expect(parse('9999999999999999.99').paidAmount).toBe('9999999999999999.99');
});

it('clamps leap day at UTC midnight regardless of the local date', () => {
  expect(addYears(new Date('2024-02-29T00:30:00Z'), 1).toISOString()).toBe(
    '2025-02-28T00:30:00.000Z',
  );
  expect(addYears(new Date('2024-03-01T00:30:00Z'), 1).toISOString()).toBe(
    '2025-03-01T00:30:00.000Z',
  );
});
