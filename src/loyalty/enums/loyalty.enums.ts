export enum OutboxEventType {
  TIER_UPGRADED = 'loyalty.tier_upgraded',
  TIER_DOWNGRADED = 'loyalty.tier_downgraded',
  POINTS_EXPIRED = 'loyalty.points_expired',
  POINTS_EXPIRING = 'loyalty.points_expiring',
  POINTS_REFUNDED = 'loyalty.points_refunded',
  POINTS_EARNED = 'loyalty.points_earned',
  POINTS_DEDUCTED = 'loyalty.points_deducted',
}

export enum AggregateType {
  LOYALTY_PROFILE = 'LoyaltyProfile',
  POINTS_TRANSACTION = 'PointsTransaction',
  PROCESSED_EVENT = 'ProcessedEvent',
}

export enum EventPatternType {
  TICKET_PURCHASED = 'TicketPurchased',
  CUSTOMER_FACTS_CHANGED = 'CUSTOMER_FACTS_CHANGED',
  SESSION_COMPLETED = 'SESSION_COMPLETED',
  USER_DATE_OF_BIRTH_SET = 'USER_DATE_OF_BIRTH_SET',
  REFUND_CONFIRMED = 'RefundConfirmed',
}
