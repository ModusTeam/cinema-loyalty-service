import { Tier } from 'src/generated/prisma/enums';

export const BATCH_SIZE = 500;
export const NOTIFY_DAYS_BEFORE = 30;

export const TIME_CONSTANTS = {
  MS_IN_A_DAY: 1000 * 60 * 60 * 24,
};

export const TIER_ORDER: Record<Tier, number> = {
  [Tier.BRONZE]: 0,
  [Tier.SILVER]: 1,
  [Tier.GOLD]: 2,
};

export const LOYALTY_RULES = {
  BIRTHDAY_BONUS_POINTS: 100,
  BIRTHDAY_WEEK_RADIUS_DAYS: 3,
  SPECIAL_EVENT_MULTIPLIER: 2.0,

  MINIMUM_DEDUCTION: 75,
  MAX_DISCOUNT_FRACTION: 0.5,

  TIER_THRESHOLDS: {
    [Tier.GOLD]: { visits: 20, points: 5000 },
    [Tier.SILVER]: { visits: 8, points: 2000 },
  },

  TIER_MULTIPLIERS: {
    [Tier.GOLD]: 2.0,
    [Tier.SILVER]: 1.5,
    [Tier.BRONZE]: 1.0,
  },

  BIRTHDAY_MULTIPLIERS: {
    [Tier.GOLD]: 5,
    [Tier.SILVER]: 3,
    [Tier.BRONZE]: 2,
  },
};

export const LOYALTY_JOBS_QUEUE_NAME = 'loyalty-queue';
export const LOYALTY_EVENTS_QUEUE_NAME = 'loyalty.events';
export const LOYALTY_PUBLISHER_NAME = 'LOYALTY_PUBLISHER';
export const GRANT_BIRTHDAY_BONUSES_JOB = 'grant-birthday-bonuses';
export const EVERY_DAY_00_10_CRON = '10 0 * * *';

export const LOYALTY_JOBS = {
  EXPIRE_POINTS: 'expire-points',
  NOTIFY_EXPIRING: 'notify-expiring',
  ANNUAL_STATS_RESET: 'annual-stats-reset',
  LEGACY_ANNUAL_RESET: 'annual-reset',
  GOLD_RESET: 'gold-reset',
  GRANT_BIRTHDAY_BONUSES: GRANT_BIRTHDAY_BONUSES_JOB,
} as const;

export const CRON_SCHEDULES = {
  EVERY_5_SECONDS: '*/5 * * * * *',
  EVERY_DAY_00_10: EVERY_DAY_00_10_CRON,
  EVERY_NIGHT_03_00: '0 3 * * *',
  EVERY_NIGHT_04_00: '0 4 * * *',
  FIRST_OF_JAN_00_05: '5 0 1 1 *',
  FIRST_OF_MONTH_01_00: '0 1 1 * *',
} as const;

export const INJECTION_TOKENS = {
  RABBITMQ_LOYALTY_CLIENT: 'LOYALTY_PUBLISHER',
} as const;

export const RABBITMQ_EVENTS = {
  POINTS_EXPIRING: 'loyalty.points_expiring',
  TIER_UPGRADED: 'loyalty.tier_upgraded',
} as const;

export const ERROR_MESSAGES = {
  PROFILE_NOT_FOUND: 'Loyalty profile not found for user',
  INSUFFICIENT_POINTS: 'Insufficient points balance',
  INTERNAL_ERROR: 'Internal server error processing loyalty points',
  NOT_GOLD_TIER: 'User is not in Gold tier',
  GOLD_QUOTA_EXCEEDED: 'Gold upgrade quota already used for this month',
  GOLD_RESERVATION_RELEASED:
    'Gold upgrade reservation for this order was released',
  GOLD_RESERVATION_NOT_FOUND:
    'No Gold upgrade reservation for this user and order',
  GOLD_LEGACY_RECONCILIATION:
    'Gold upgrade quota has an unknown owner; reconciliation required',
  INTERNAL_GOLD_UPGRADE: 'Failed to process gold upgrade',
  INTERNAL_GOLD_ROLLBACK: 'Failed to rollback gold upgrade',
  INTERNAL_REFUND: 'Failed to process refund',
  REFUND_DEBIT_NOT_FOUND:
    'No successful checkout debit for this user and order',
  REFUND_AMOUNT_MISMATCH: 'Refund must equal the full checkout debit amount',
  REFUND_ALREADY_COMPENSATED: 'Checkout debit has already been compensated',
  REFUND_RECONCILIATION: 'Checkout debit requires reconciliation before refund',
  INVALID_POINT_COMMAND:
    'Invalid point command: UUID user/order, positive int32 amount and a non-empty key of at most 128 characters are required',
  IDEMPOTENCY_CONFLICT:
    'Idempotency key is already used for a different request',
  LEGACY_IDEMPOTENCY:
    'Idempotency key belongs to a legacy or different event; reconciliation required',
  DEBIT_CLOSED: 'Checkout debit was closed without deducting points',
  DEBIT_UNRESOLVED:
    'Checkout debit status is unresolved and requires reconciliation',
} as const;

export const TRANSACTION_DESCRIPTIONS = {
  POINTS_EXPIRED: 'Points expired',
} as const;
