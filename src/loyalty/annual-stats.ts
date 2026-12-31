import type { Prisma } from 'src/generated/prisma/client';

// Writers and the annual job call this only under the same profile row lock.
export async function advanceStatsYear(
  tx: Prisma.TransactionClient,
  userId: string,
  year: number,
): Promise<boolean> {
  const result = await tx.loyaltyProfile.updateMany({
    where: { userId, statsYear: { lt: year } },
    data: { statsYear: year, yearPoints: 0, yearVisits: 0 },
  });
  return result.count === 1;
}

export async function currentStatsProfile(
  tx: Prisma.TransactionClient,
  userId: string,
) {
  const year = new Date().getUTCFullYear();
  const profile = await tx.loyaltyProfile.findUniqueOrThrow({
    where: { userId },
  });
  if (profile.statsYear === year) return profile;
  if (profile.statsYear === null || profile.statsYear > year)
    throw new Error('Annual stats period requires reconciliation');
  await advanceStatsYear(tx, userId, year);
  return { ...profile, statsYear: year, yearPoints: 0, yearVisits: 0 };
}
