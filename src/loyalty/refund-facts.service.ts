import { PurchaseRewardService } from './purchase-reward.service';
import { Injectable, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { withTransactionRetry } from '../prisma/profile-transaction';
import { PermanentMessageError } from './consumers/message-failure';
import { parseRefundConfirmedV1 } from './dto/refund-confirmed.dto';

@Injectable()
export class RefundFactsService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly rewards?: PurchaseRewardService,
  ) {}

  async ingest(input: unknown): Promise<void> {
    const fact = parseRefundConfirmedV1(input);

    await withTransactionRetry(this.prisma, async (tx) => {
      // Passive receipt (T018): does NOT mutate loyalty_profiles, points_transactions,
      // or gold_upgrade_reservations. Check whether the purchase is already known.
      const purchaseSeen = await tx.processedEvent.findUnique({
        where: { eventId: fact.purchaseId },
        select: { eventId: true },
      });
      const compositionSeen = purchaseSeen
        ? true
        : (await tx.purchaseCompositionFact.findUnique({
            where: { orderId: fact.orderId },
            select: { orderId: true },
          })) !== null;

      const inserted = await tx.refundConfirmedFact.createMany({
        data: {
          eventId: fact.eventId,
          refundOperationId: fact.refundOperationId,
          orderId: fact.orderId,
          purchaseId: fact.purchaseId,
          userId: fact.userId,
          sessionId: fact.sessionId,
          schemaVersion: fact.schemaVersion,
          paidAmount: fact.paidAmount,
          currency: fact.currency,
          confirmedAtUtc: fact.confirmedAtUtc,
          fingerprint: fact.fingerprint,
          purchaseKnown: compositionSeen,
        },
        skipDuplicates: true,
      });
      if (inserted.count === 1) return;

      const existing = await tx.refundConfirmedFact.findMany({
        where: {
          OR: [
            { eventId: fact.eventId },
            { refundOperationId: fact.refundOperationId },
          ],
        },
      });
      if (existing.length === 0) {
        throw new Error('REFUND_RECEIPT_UNAVAILABLE');
      }
      if (
        existing.length !== 1 ||
        existing[0].fingerprint !== fact.fingerprint
      ) {
        throw new PermanentMessageError('REFUND_IDEMPOTENCY_CONFLICT');
      }
    });
    await this.rewards?.reconcile(fact.userId);
  }
}
