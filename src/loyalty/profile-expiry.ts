import type { Prisma } from 'src/generated/prisma/client';
import { TRANSACTION_DESCRIPTIONS } from './constants/loyalty.constants';
import { PointsTransactionType } from './events/points-transaction-type.enum';

type Balance = { balance: number; balanceExpiresAt: Date | null };

export function availableBalance(profile: Balance, now = new Date()): number {
  return profile.balanceExpiresAt && profile.balanceExpiresAt <= now
    ? 0
    : profile.balance;
}

// Caller holds the profile lock and has already checked command replay.
export async function expireLockedBalance(
  tx: Prisma.TransactionClient,
  profile: Balance & { id: string; userId: string },
  now = new Date(),
): Promise<boolean> {
  if (profile.balance <= 0 || availableBalance(profile, now) !== 0)
    return false;
  await tx.loyaltyProfile.update({
    where: { id: profile.id },
    data: { balance: 0 },
  });
  await tx.pointsTransaction.create({
    data: {
      userId: profile.userId,
      type: PointsTransactionType.EXPIRE,
      points: -profile.balance,
      balanceAfter: 0,
      description: TRANSACTION_DESCRIPTIONS.POINTS_EXPIRED,
    },
  });
  return true;
}

export function addYears(date: Date, years: number): Date {
  const result = new Date(date);
  const month = result.getUTCMonth();
  result.setUTCFullYear(result.getUTCFullYear() + years);
  if (result.getUTCMonth() !== month) result.setUTCDate(0);
  return result;
}
