import {
  IsNumber,
  IsInt,
  IsEnum,
  IsDateString,
  IsUUID,
  Min,
  IsOptional,
  IsString,
} from 'class-validator';
import { EventType } from '../enums/event-type.enum';

export class TicketPurchasedDto {
  @IsOptional()
  @IsInt()
  schemaVersion?: number;

  @IsUUID()
  eventId!: string;

  @IsUUID()
  userId!: string;

  @IsUUID()
  orderId!: string;

  @IsOptional()
  @IsUUID()
  sessionId?: string;

  @IsOptional()
  @IsUUID()
  rewardSnapshotId?: string;

  @IsNumber()
  @Min(0)
  totalAmount!: number;

  @IsNumber()
  @Min(0)
  ticketAmount!: number;

  @IsNumber()
  @Min(0)
  foodAmount!: number;

  @IsEnum(EventType)
  eventType!: EventType;

  @IsDateString()
  purchasedAt!: string;

  @IsOptional()
  @IsDateString()
  paidAt?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  paidAmount?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  pointsUsed?: number;

  @IsOptional()
  @IsString()
  seatClass?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  ticketCount?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  vipTicketCount?: number;
}
