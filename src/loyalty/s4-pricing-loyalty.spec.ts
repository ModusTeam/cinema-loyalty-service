import { describe, expect, it } from '@jest/globals';
import { Tier } from 'src/generated/prisma/enums';
import { EventType } from './enums/event-type.enum';
import { LoyaltyCalculatorService } from './loyalty-calculator.service';

describe('S4 Target Economy Reward & Redemption Calculator (T034)', () => {
  const calc = new LoyaltyCalculatorService();
  it.each([
    [200, Tier.BRONZE, EventType.STANDARD, 10000, 6],
    [300, Tier.SILVER, EventType.STANDARD, 10000, 12],
    [400, Tier.GOLD, EventType.STANDARD, 10000, 20],
    [300, Tier.BRONZE, EventType.PREMIERE, 10000, 13],
    [400, Tier.GOLD, EventType.PREMIERE, 10000, 30],
    [400, Tier.GOLD, EventType.STANDARD, 20000, 40],
  ] as const)(
    'S10 %i UAH %s %s with multiplier %i',
    (cash, tier, event, promo, expected) => {
      expect(calc.calculateTargetPurchaseReward(cash, tier, event, promo)).toBe(
        expected,
      );
    },
  );

  it('reproduces the S4 control scenario: 930 UAH cash gives 69 pts for GOLD Premiere and 46 pts without promo', () => {
    expect(
      calc.calculateTargetPurchaseReward(930, Tier.GOLD, EventType.PREMIERE),
    ).toBe(69);
    expect(
      calc.calculateTargetPurchaseReward(930, Tier.GOLD, EventType.STANDARD),
    ).toBe(46);
  });

  it('uses largest applicable multiplier (no stacking), single floor, and caps at 200', () => {
    // Birthday 2.0x vs Premiere 1.5x -> takes 2.0x (not 3.0x): floor(400 * 0.05 * 2.0) = 40
    expect(
      calc.calculateTargetPurchaseReward(
        400,
        Tier.GOLD,
        EventType.PREMIERE,
        20000,
      ),
    ).toBe(40);
    // Bronze 3%, Silver 4%, Gold 5%
    expect(
      calc.calculateTargetPurchaseReward(1000, Tier.BRONZE, EventType.STANDARD),
    ).toBe(30);
    expect(
      calc.calculateTargetPurchaseReward(1000, Tier.SILVER, EventType.STANDARD),
    ).toBe(40);
    expect(
      calc.calculateTargetPurchaseReward(1000, Tier.GOLD, EventType.STANDARD),
    ).toBe(50);
    // Cap at 200
    expect(
      calc.calculateTargetPurchaseReward(10000, Tier.GOLD, EventType.PREMIERE),
    ).toBe(200);
    // Zero cash => 0 points
    expect(
      calc.calculateTargetPurchaseReward(0, Tier.GOLD, EventType.PREMIERE),
    ).toBe(0);
  });

  it('enforces active D5 min=75 vs target D5 min=25, 50% cap, zero choice, and session flag', () => {
    // Active mode (min 75): 149 UAH -> max 74 < 75 => disallowed; 150 UAH with 75 bal -> 75 allowed
    expect(
      calc.evaluatePointsRedemption(149, 100, { targetEconomy: false }),
    ).toMatchObject({ isAllowed: false, pointsToDeduct: 0, amountToPay: 149 });
    expect(
      calc.evaluatePointsRedemption(150, 75, { targetEconomy: false }),
    ).toMatchObject({ isAllowed: true, pointsToDeduct: 75, amountToPay: 75 });

    // Target D5 mode (min 25): 49 UAH -> max 24 < 25 => disallowed; 50 UAH with 25 bal -> 25 allowed
    expect(
      calc.evaluatePointsRedemption(49, 100, { targetEconomy: true }),
    ).toMatchObject({ isAllowed: false, pointsToDeduct: 0, amountToPay: 49 });
    expect(
      calc.evaluatePointsRedemption(50, 25, { targetEconomy: true }),
    ).toMatchObject({ isAllowed: true, pointsToDeduct: 25, amountToPay: 25 });

    // S4 control example: 1530 after GOLD, 50% cap = 765, balance = 600, client picks 600 -> 930 cash
    expect(
      calc.evaluatePointsRedemption(1530, 600, {
        targetEconomy: true,
        requestedPoints: 600,
      }),
    ).toEqual({
      isAllowed: true,
      minPoints: 25,
      maxPoints: 600,
      pointsToDeduct: 600,
      amountToPay: 930,
    });

    // Zero points choice is always allowed
    expect(
      calc.evaluatePointsRedemption(1530, 600, {
        targetEconomy: true,
        requestedPoints: 0,
      }),
    ).toMatchObject({ isAllowed: true, pointsToDeduct: 0, amountToPay: 1530 });

    // Below min, above max, non-integer, and session-disallowed are rejected
    expect(
      calc.evaluatePointsRedemption(1530, 600, {
        targetEconomy: true,
        requestedPoints: 24,
      }),
    ).toMatchObject({ isAllowed: false, reason: 'BELOW_MINIMUM_REDEMPTION' });
    expect(
      calc.evaluatePointsRedemption(1530, 600, {
        targetEconomy: true,
        requestedPoints: 601,
      }),
    ).toMatchObject({ isAllowed: false, reason: 'EXCEEDS_MAX_REDEMPTION' });
    expect(
      calc.evaluatePointsRedemption(1530, 600, {
        targetEconomy: true,
        requestedPoints: 100.5,
      }),
    ).toMatchObject({ isAllowed: false, reason: 'INVALID_POINTS_VALUE' });
    expect(
      calc.evaluatePointsRedemption(1530, 600, {
        isLoyaltyPaymentAllowed: false,
        targetEconomy: true,
      }),
    ).toMatchObject({
      isAllowed: false,
      reason: 'LOYALTY_NOT_ALLOWED_FOR_SESSION',
    });
  });
});
