import { addYears } from './profile-expiry';
import { Injectable } from '@nestjs/common';
import { Tier } from 'src/generated/prisma/enums';
import { EventType } from './enums/event-type.enum';
import { PointsTransactionType } from './events/points-transaction-type.enum';
import {
  LOYALTY_RULES,
  TIER_ORDER,
  TIME_CONSTANTS,
} from './constants/loyalty.constants';
import { LoyaltyProfileSnapshot } from './interfaces/loyalty-profile.inteface';
import { toUtcLocalDate } from './utils/utc-local-date.util';

export const TARGET_ECONOMY_RATES_BPS: Record<Tier, number> = {
  [Tier.BRONZE]: 300,
  [Tier.SILVER]: 400,
  [Tier.GOLD]: 500,
};

export const TARGET_ECONOMY_MIN_DEDUCTION = 25;
export const TARGET_ECONOMY_MAX_PURCHASE_REWARD = 200;

export interface PointsRedemptionEvaluation {
  isAllowed: boolean;
  minPoints: number;
  maxPoints: number;
  pointsToDeduct: number;
  amountToPay: number;
  reason?: string;
}

@Injectable()
export class LoyaltyCalculatorService {
  public resolveMultiplier(
    profile: LoyaltyProfileSnapshot,
    eventType: EventType,
  ): number {
    let multiplier = LOYALTY_RULES.TIER_MULTIPLIERS[profile.tier];

    if (this.isBirthdayWeek(profile.birthdayDate)) {
      multiplier *= LOYALTY_RULES.BIRTHDAY_MULTIPLIERS[profile.tier];
    }

    if (eventType === EventType.SPECIAL || eventType === EventType.PREMIERE) {
      multiplier *= LOYALTY_RULES.SPECIAL_EVENT_MULTIPLIER;
    }

    return multiplier;
  }

  public resolveNewTier(
    currentTier: Tier,
    visits: number,
    points: number,
  ): Tier {
    const calculatedTier = this.calculateTierByMetrics(visits, points);

    return TIER_ORDER[calculatedTier] > TIER_ORDER[currentTier]
      ? calculatedTier
      : currentTier;
  }

  public resolveTransactionType(eventType: EventType): PointsTransactionType {
    if (eventType === EventType.SPECIAL || eventType === EventType.PREMIERE) {
      return PointsTransactionType.EARN_SPECIAL;
    }
    return PointsTransactionType.EARN_TICKET;
  }

  public addYears(date: Date, years: number): Date {
    return addYears(date, years);
  }

  public isBirthdayWeek(birthdayDate: Date | null): boolean {
    if (!birthdayDate) return false;

    const today = toUtcLocalDate(new Date());
    const birthday = toUtcLocalDate(new Date(birthdayDate));

    const candidates = [-1, 0, 1].map((yearOffset) => {
      const candidate = toUtcLocalDate(birthday);
      candidate.setUTCFullYear(today.getUTCFullYear() + yearOffset);
      return candidate;
    });

    return candidates.some((candidate) => {
      const diffMs = Math.abs(today.getTime() - candidate.getTime());
      const diffDays = diffMs / TIME_CONSTANTS.MS_IN_A_DAY;
      return diffDays <= LOYALTY_RULES.BIRTHDAY_WEEK_RADIUS_DAYS;
    });
  }

  public calculateTargetPurchaseReward(
    cashAmountUah: number,
    tier: Tier,
    eventType: EventType,
    extraMultiplierBps = 10000,
  ): number {
    if (!Number.isFinite(cashAmountUah) || cashAmountUah <= 0) return 0;
    const cashMinor = BigInt(Math.round(cashAmountUah * 100));
    if (cashMinor <= 0n) return 0;
    const rateBps = BigInt(TARGET_ECONOMY_RATES_BPS[tier]);
    const promoBps = eventType === EventType.STANDARD ? 10000 : 15000;
    const effectiveMultiplierBps = BigInt(
      Math.max(promoBps, Math.trunc(extraMultiplierBps)),
    );
    const raw = (cashMinor * rateBps * effectiveMultiplierBps) / 10000000000n;
    return Math.min(TARGET_ECONOMY_MAX_PURCHASE_REWARD, Number(raw));
  }

  public evaluatePointsRedemption(
    amountAfterGoldUah: number,
    availableBalance: number,
    options?: {
      isLoyaltyPaymentAllowed?: boolean;
      targetEconomy?: boolean;
      requestedPoints?: number | null;
    },
  ): PointsRedemptionEvaluation {
    const normalizedAmount = Math.max(
      0,
      Math.round(amountAfterGoldUah * 100) / 100,
    );
    const minPoints = options?.targetEconomy
      ? TARGET_ECONOMY_MIN_DEDUCTION
      : LOYALTY_RULES.MINIMUM_DEDUCTION;

    if (options?.isLoyaltyPaymentAllowed === false) {
      return {
        isAllowed: false,
        minPoints,
        maxPoints: 0,
        pointsToDeduct: 0,
        amountToPay: normalizedAmount,
        reason: 'LOYALTY_NOT_ALLOWED_FOR_SESSION',
      };
    }

    const maxByOrder = Math.floor(
      normalizedAmount * LOYALTY_RULES.MAX_DISCOUNT_FRACTION,
    );
    const usableBalance = Math.max(0, Math.floor(availableBalance));
    const maxPoints = Math.min(usableBalance, Math.max(0, maxByOrder));

    const requested = options?.requestedPoints;
    if (requested === 0) {
      return {
        isAllowed: true,
        minPoints,
        maxPoints: maxPoints >= minPoints ? maxPoints : 0,
        pointsToDeduct: 0,
        amountToPay: normalizedAmount,
      };
    }

    if (maxPoints < minPoints) {
      return {
        isAllowed: false,
        minPoints,
        maxPoints: 0,
        pointsToDeduct: 0,
        amountToPay: normalizedAmount,
        reason: 'BELOW_MINIMUM_REDEMPTION',
      };
    }

    if (requested != null) {
      if (!Number.isInteger(requested) || requested < 0) {
        return {
          isAllowed: false,
          minPoints,
          maxPoints,
          pointsToDeduct: 0,
          amountToPay: normalizedAmount,
          reason: 'INVALID_POINTS_VALUE',
        };
      }
      if (requested < minPoints) {
        return {
          isAllowed: false,
          minPoints,
          maxPoints,
          pointsToDeduct: 0,
          amountToPay: normalizedAmount,
          reason: 'BELOW_MINIMUM_REDEMPTION',
        };
      }
      if (requested > maxPoints) {
        return {
          isAllowed: false,
          minPoints,
          maxPoints,
          pointsToDeduct: 0,
          amountToPay: normalizedAmount,
          reason: 'EXCEEDS_MAX_REDEMPTION',
        };
      }
      const due = Math.round((normalizedAmount - requested) * 100) / 100;
      return {
        isAllowed: true,
        minPoints,
        maxPoints,
        pointsToDeduct: requested,
        amountToPay: due,
      };
    }

    const due = Math.round((normalizedAmount - maxPoints) * 100) / 100;
    return {
      isAllowed: true,
      minPoints,
      maxPoints,
      pointsToDeduct: maxPoints,
      amountToPay: due,
    };
  }

  private calculateTierByMetrics(visits: number, points: number): Tier {
    const { GOLD, SILVER } = LOYALTY_RULES.TIER_THRESHOLDS;

    if (visits >= GOLD.visits || points >= GOLD.points) return Tier.GOLD;
    if (visits >= SILVER.visits || points >= SILVER.points) return Tier.SILVER;

    return Tier.BRONZE;
  }
}
