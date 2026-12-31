import { Controller } from '@nestjs/common';
import { Ctx, EventPattern, Payload, RmqContext } from '@nestjs/microservices';
import { EventPatternType } from '../enums/loyalty.enums';
import { RefundFactsService } from '../refund-facts.service';
import { RmqDeliveryService } from './rmq-delivery.service';

@Controller()
export class RefundConfirmedConsumer {
  constructor(
    private readonly refundFacts: RefundFactsService,
    private readonly deliveries: RmqDeliveryService,
  ) {}

  @EventPattern(EventPatternType.REFUND_CONFIRMED)
  async handle(
    @Payload() data: unknown,
    @Ctx() context: RmqContext,
  ): Promise<void> {
    await this.deliveries.handle('RefundConfirmed', data, context, async () => {
      await this.refundFacts.ingest(data);
    });
  }
}
