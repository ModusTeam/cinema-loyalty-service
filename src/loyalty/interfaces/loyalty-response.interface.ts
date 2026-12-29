export enum GrpcTier {
  TIER_UNSPECIFIED = 0,
  TIER_BRONZE = 1,
  TIER_SILVER = 2,
  TIER_GOLD = 3,
}

export interface GetBalanceResponse {
  balance: number;
  lifetimePoints: number;
  yearPoints: number;
  tier: GrpcTier;
}

export interface GetFullProfileResponse {
  userId: string;
  tier: GrpcTier;
  balance: number;
  lifetimePoints: number;
  yearPoints: number;
  yearVisits: number;
  tierExpiresAt: string;
  balanceExpiresAt: string;
  expiringPoints?: number;
  expirySourceKey?: string;
  birthdayGiftStatus?: string;
  birthdayRemaining?: number;
  isBirthdayWeek: boolean;
  goldUpgradeAvailable: boolean;
  goldUpgradeStatusReason: string;
  goldUpgradeOrderId: string;
  previousMonthPendingGoldOrderIds: string[];
}

export interface CompensateGoldLossResponse {
  compensationId: string;
  userId: string;
  orderId: string;
  points: number;
  balance: number;
  tier: string;
  success: boolean;
}

export interface DeductPointsResponse {
  success: boolean;
  balanceAfter: number;
  errorMessage?: string;
}

export enum GrpcCheckoutDebitResolutionStatus {
  UNSPECIFIED = 0,
  APPLIED = 1,
  CLOSED_WITHOUT_DEBIT = 2,
  UNRESOLVED = 3,
  CONFLICT = 4,
}

export interface ResolveCheckoutDebitResponse {
  status: GrpcCheckoutDebitResolutionStatus;
  balanceAfter: number;
  errorMessage?: string;
}

export interface UseGoldUpgradeResponse {
  success: boolean;
  errorMessage?: string;
}

export interface RefundPointsResponse {
  success: boolean;
  balanceAfter: number;
  errorMessage?: string;
}

export interface CalculateDiscountResponse {
  isAllowed: boolean;
  pointsToDeduct: number;
  amountToPay: number;
}

export interface RollbackGoldUpgradeResponse {
  success: boolean;
  errorMessage?: string;
}
