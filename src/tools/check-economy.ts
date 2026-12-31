import 'reflect-metadata';
import { ConfigService } from '@nestjs/config';
import { customerFactsMaintenanceConfig } from '../config/app.config';
import { SourceAccounting } from '../loyalty/points-allocation';
import { PrismaService } from '../prisma/prisma.service';
import { withTransactionRetry } from '../prisma/profile-transaction';

// Run while writers are paused. Reuse the same projection checks as checkout.
export async function checkEconomy() {
  const db = new PrismaService(
    new ConfigService(customerFactsMaintenanceConfig()),
  );
  const sources = new SourceAccounting();
  let cursor: string | undefined;
  let checked = 0;
  try {
    for (;;) {
      const profiles = await db.loyaltyProfile.findMany({
        where: cursor ? { userId: { gt: cursor } } : {},
        select: { userId: true, statsYear: true },
        orderBy: { userId: 'asc' },
        take: 100,
      });
      if (!profiles.length) break;
      for (const profile of profiles) {
        if (
          profile.statsYear === null ||
          profile.statsYear > new Date().getUTCFullYear()
        )
          throw new Error('Annual stats period requires reconciliation');
        await withTransactionRetry(
          db,
          (tx) => sources.available(tx, profile.userId),
          sources.transactionOptions,
        );
        checked++;
        cursor = profile.userId;
      }
    }
    process.stdout.write('Verified profiles: ' + checked + '\n');
  } finally {
    await db.$disconnect();
  }
}
if (require.main === module)
  void checkEconomy().catch(() => {
    process.stderr.write(
      'Economy preflight failed. Check database access, annual periods and source reconciliation before activation.\n',
    );
    process.exitCode = 1;
  });
