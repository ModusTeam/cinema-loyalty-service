import { describe, expect, it } from '@jest/globals';
import { parseCustomerFact } from './dto/customer-facts-changed.dto';

describe('S6 Customer Facts PII Minimization & UUID Stability (T038)', () => {
  it('accepts strictly minimal customer facts without email, password, name, or phone', () => {
    const userId = '11111111-1111-4111-8111-111111111111';
    const eventId = '22222222-2222-4222-8222-222222222222';
    const parsed = parseCustomerFact({
      eventId,
      schemaVersion: 1,
      userId,
      revision: 1,
      kind: 'Registered',
      occurredAtUtc: '2026-01-15T10:00:00.000Z',
      registeredAtUtc: '2026-01-15T10:00:00.000Z',
      dateOfBirth: null,
      dobFirstSetAtUtc: null,
      previousDateOfBirth: null,
      correctionOperationId: null,
    });

    expect(parsed.userId).toBe(userId);
    expect(parsed.revision).toBe(1);
    expect(Object.keys(parsed)).not.toContain('email');
    expect(Object.keys(parsed)).not.toContain('password');
    expect(Object.keys(parsed)).not.toContain('firstName');
    expect(Object.keys(parsed)).not.toContain('phoneNumber');
  });

  it('strips extraneous personal data fields if injected into CustomerFacts payload', () => {
    const parsed = parseCustomerFact({
      eventId: '22222222-2222-4222-8222-222222222222',
      schemaVersion: 1,
      userId: '11111111-1111-4111-8111-111111111111',
      revision: 1,
      kind: 'Registered',
      occurredAtUtc: '2026-01-15T10:00:00.000Z',
      registeredAtUtc: '2026-01-15T10:00:00.000Z',
      dateOfBirth: null,
      dobFirstSetAtUtc: null,
      previousDateOfBirth: null,
      correctionOperationId: null,
      email: 'pii@leak.example',
      password: 'secret',
      firstName: 'Test',
      phoneNumber: '+380000000000',
    });

    expect(Object.keys(parsed)).not.toContain('email');
    expect(Object.keys(parsed)).not.toContain('password');
    expect(Object.keys(parsed)).not.toContain('firstName');
    expect(Object.keys(parsed)).not.toContain('phoneNumber');
  });
});
