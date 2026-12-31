import { Injectable, Logger, Inject } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { ClientProxy, RmqRecordBuilder } from '@nestjs/microservices';
import { lastValueFrom } from 'rxjs';
import type { OutboxDeliveryContext } from '../interfaces/outbox-delivery-context.interface';
import {
  INJECTION_TOKENS,
  RABBITMQ_EVENTS,
} from '../constants/loyalty.constants';

export interface PointsExpiringOutboxPayload {
  notificationId?: string;
  userId: string;
  points: number;
  expiresAt: string;
  window?: string;
  expirySourceKey?: string;
}

@Injectable()
export class PointsExpiringListener {
  private readonly logger = new Logger(PointsExpiringListener.name);

  constructor(
    @Inject(INJECTION_TOKENS.RABBITMQ_LOYALTY_CLIENT)
    private readonly client: ClientProxy,
  ) {}

  @OnEvent(RABBITMQ_EVENTS.POINTS_EXPIRING, { suppressErrors: false })
  async handle(
    payload: PointsExpiringOutboxPayload,
    context: OutboxDeliveryContext,
  ): Promise<void> {
    const notificationId = payload.notificationId ?? context.eventId;
    this.logger.log(
      `Publishing points expiring notification ${notificationId} for user ${payload.userId}`,
    );

    try {
      await lastValueFrom(
        this.client.emit(
          RABBITMQ_EVENTS.POINTS_EXPIRING,
          new RmqRecordBuilder({
            notificationId,
            userId: payload.userId,
            points: payload.points,
            expiresAt: payload.expiresAt,
            window: payload.window ?? '30d',
            expirySourceKey: payload.expirySourceKey,
          })
            .setOptions({ messageId: notificationId, persistent: true })
            .build(),
        ),
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Failed to publish PointsExpiringEvent: ${msg}`);
      throw err;
    }
  }
}
