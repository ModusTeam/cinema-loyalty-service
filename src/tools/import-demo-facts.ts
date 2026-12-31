import 'reflect-metadata';
import { readFile } from 'node:fs/promises';
import { ConsoleLogger, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { z } from 'zod';
import { demoFactsConfig } from '../config/app.config';
import { CustomerFactsService } from '../loyalty/customer-facts.service';
import {
  customerFactIdSchema,
  parseCustomerFact,
} from '../loyalty/dto/customer-facts-changed.dto';
import { parseSessionCompleted } from '../loyalty/dto/session-completed.dto';
import { SessionCompletionService } from '../loyalty/session-completion.service';
import { PrismaService } from '../prisma/prisma.service';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      ignoreEnvFile: true,
      skipProcessEnv: true,
      load: [demoFactsConfig],
    }),
  ],
  providers: [PrismaService, CustomerFactsService, SessionCompletionService],
})
class DemoFactsModule {}

const logger = new ConsoleLogger('DemoFacts');
const exportSchema = z.object({
  customerEvents: z.array(z.unknown()).length(180),
  completedSessions: z
    .array(
      z.object({
        sessionId: z.string(),
        eventId: z.string(),
        completedAtUtc: z.string(),
      }),
    )
    .length(700),
  cancelledSessionIds: z.array(customerFactIdSchema).length(25),
});

export async function importDemoFacts(args: string[]): Promise<void> {
  const [flag, file, ...extra] = args;
  if (flag !== '--facts' || !file || extra.length)
    throw new Error('EXPECTED_FACTS_FILE');
  const app = await NestFactory.createApplicationContext(DemoFactsModule, {
    logger: false,
    abortOnError: false,
  });
  try {
    const data = exportSchema.parse(JSON.parse(await readFile(file, 'utf8')));
    const events = data.customerEvents.map(parseCustomerFact);
    const sessions = data.completedSessions.map((session) =>
      parseSessionCompleted({ ...session, revision: 1, schemaVersion: 1 }),
    );
    const registered = new Set(
      events.filter((e) => e.kind === 'Registered').map((e) => e.userId),
    );
    const dates = events.filter(
      (e) => e.kind === 'DateOfBirthSet' && e.revision === 2,
    );
    const cancelled = new Set(data.cancelledSessionIds);
    if (
      cancelled.size !== 25 ||
      registered.size !== 100 ||
      new Set(dates.map((e) => e.userId)).size !== 80 ||
      dates.some((e) => !registered.has(e.userId)) ||
      new Set(events.map((e) => e.eventId)).size !== events.length ||
      new Set(sessions.map((s) => s.sessionId)).size !== sessions.length ||
      new Set(sessions.map((s) => s.eventId)).size !== sessions.length ||
      sessions.some((s) => cancelled.has(s.sessionId))
    ) {
      throw new Error('INVALID_DEMO_FACTS');
    }

    const customers = app.get(CustomerFactsService);
    const completions = app.get(SessionCompletionService);
    for (const event of events) await customers.ingest(event);
    for (const session of sessions) await completions.ingest(session);
    const applied = await app.get(PrismaService).customerFactReceipt.count({
      where: {
        eventId: { in: events.map((e) => e.eventId) },
        state: 'APPLIED',
      },
    });
    if (applied !== events.length) throw new Error('INCOMPLETE_CUSTOMER_FACTS');
    logger.log({ applied, completedSessions: sessions.length });
  } finally {
    await app.close();
  }
}

if (require.main === module)
  void importDemoFacts(process.argv.slice(2)).catch(() => {
    logger.error('DEMO_FACT_IMPORT_FAILED');
    process.exitCode = 1;
  });
