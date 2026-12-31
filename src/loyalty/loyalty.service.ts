import { isUUID } from 'class-validator';
import { createHash } from 'node:crypto';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { SourceAccounting, debitCheckoutPoints } from './points-allocation';
import { PrismaService } from '../prisma/prisma.service';
import {
  lockLoyaltyProfile,
  withTransactionRetry,
} from '../prisma/profile-transaction';
import { Tier } from 'src/generated/prisma/enums';
import { Prisma } from 'src/generated/prisma/client';
import { RewardSnapshotService } from './reward-snapshot.service';
import { PurchaseRewardService } from './purchase-reward.service';
import { TicketPurchasedDto } from './dto/ticked-purchased.dto';
import EventEmitter2 from 'eventemitter2';
import { RpcException } from '@nestjs/microservices';
import { GrpcStatus } from 'src/common/grpc-status';
import {
  CalculateDiscountResponse,
  DeductPointsResponse,
  GetBalanceResponse,
  GetFullProfileResponse,
  GrpcCheckoutDebitResolutionStatus,
  ResolveCheckoutDebitResponse,
  RollbackGoldUpgradeResponse,
  UseGoldUpgradeResponse,
} from './interfaces/loyalty-response.interface';
import { LoyaltyMapper } from 'src/utils/loyalty.mapper';
import { LoyaltyCalculatorService } from './loyalty-calculator.service';
import { currentStatsProfile } from './annual-stats';
import { availableBalance, expireLockedBalance } from './profile-expiry';
import { PointsTransactionType } from './events/points-transaction-type.enum';
import { AchievementsService } from 'src/achievements/achievements.service';
import { AchievementAction } from 'src/achievements/enums/achievement-action.enum';
import { OutboxEventType, AggregateType } from './enums/loyalty.enums';
import {
  BATCH_SIZE,
  ERROR_MESSAGES,
  LOYALTY_RULES,
} from './constants/loyalty.constants';
import { UserDateOfBirthSetEvent } from './interfaces/user-date-of-birth-set-event.interface';
import {
  assertAccountingInteger,
  classifyMessageFailure,
  PermanentMessageError,
} from './consumers/message-failure';
import {
  parsePointCommand,
  replayPointCommand,
  claimPointCommand,
  resolveCheckoutDebitCommand,
} from './point-command-idempotency';
import {
  getUtcLocalYear,
  getUtcMonthKey,
  isFutureUtcLocalDate,
  isSameUtcMonthDay,
  parseUtcLocalDate,
} from './utils/utc-local-date.util';

const BIRTHDAY_BONUS_GRANT_TYPE = 'BIRTHDAY';

const historyLabels = new Map<string, string>([
  ['EARN_PREMIERE', 'Нарахування за прем’єру'],
  ['ADMIN_ADDITION', 'Зарахування адміністратором'],
  ['ADMIN_DEDUCTION', 'Списання адміністратором'],
  ['EARN_TICKET', 'Нарахування за квитки'],
  ['EARN_PURCHASE', 'Нарахування за покупку'],
  ['EARN_FOOD', 'Нарахування за покупки в барі'],
  ['EARN_BIRTHDAY', 'Подарунок до дня народження'],
  ['EARN_ACHIEVEMENT', 'Винагорода за досягнення'],
  ['EARN_PROMO', 'Бонус за акцією'],
  ['EARN_SPECIAL', 'Спеціальна винагорода'],
  ['BURN_DISCOUNT', 'Знижка на квитки'],
  ['BURN_REWARD', 'Обмін балів на винагороду'],
  ['REFUND', 'Повернення використаних балів'],
  ['EXPIRE', 'Завершення строку дії балів'],
  ['REWARD_REVERSAL', 'Скасування нарахування'],
  ['DEBT_SETTLEMENT', 'Погашення бонусного боргу'],
  ['GOLD_COMPENSATION', 'Компенсація GOLD'],
]);

type LoyaltyTransactionClient = Parameters<
  Parameters<PrismaService['$transaction']>[0]
>[0];

type BirthdayGrantResult =
  | { status: 'granted'; points: number; balanceAfter: number }
  | { status: 'already_granted' }
  | { status: 'not_birthday' }
  | { status: 'profile_not_found' };

@Injectable()
export class LoyaltyService {
  private readonly logger = new Logger(LoyaltyService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly emitter: EventEmitter2,
    private readonly calculator: LoyaltyCalculatorService,
    private readonly achievementsService: AchievementsService,
    @Optional() private readonly sources?: SourceAccounting,
    @Optional() private readonly rewards?: PurchaseRewardService,
    @Optional() private readonly snapshots?: RewardSnapshotService,
  ) {}

  private async readProfile(userId: string) {
    const sources = this.sources;
    if (!sources) {
      const profile = await this.prisma.loyaltyProfile.upsert({
        where: { userId },
        create: { userId },
        update: {},
      });
      return { profile, source: null, qualification: undefined };
    }
    return withTransactionRetry(
      this.prisma,
      async (tx) => {
        await lockLoyaltyProfile(tx, userId, true);
        const qualification = await this.rewards?.refresh(
          tx,
          userId,
          await sources.decisionTime(tx),
        );
        const source = await sources.available(tx, userId);
        const profile = await tx.loyaltyProfile.findUniqueOrThrow({
          where: { userId },
        });
        return { profile, source, qualification };
      },
      sources.transactionOptions,
    );
  }

  async getBalance(userId: string): Promise<GetBalanceResponse> {
    const { profile, source } = await this.readProfile(userId);
    return {
      balance: source?.balance ?? availableBalance(profile),
      lifetimePoints: profile.lifetimePoints,
      yearPoints: profile.yearPoints,
      tier: LoyaltyMapper.toGrpcTier(profile.tier),
    };
  }

  async getFullProfile(userId: string): Promise<GetFullProfileResponse> {
    const { profile, source, qualification } = await this.readProfile(userId);
    const currentMonth = getUtcMonthKey();
    const activeReservations =
      await this.prisma.goldUpgradeReservation.findMany({
        where: { userId, releasedAt: null },
        select: { month: true, orderId: true },
        orderBy: { month: 'asc' },
      });
    const currentMonthReservation = activeReservations.find(
      (r) => r.month === currentMonth,
    );
    const previousMonthPendingGoldOrderIds = activeReservations
      .filter((r) => r.month < currentMonth && r.orderId !== null)
      .map((r) => r.orderId!);

    const goldUpgradeAvailable =
      profile.tier === Tier.GOLD &&
      currentMonthReservation === undefined &&
      profile.goldUpgradeUsedMonth !== currentMonth;

    let goldUpgradeStatusReason = 'not_eligible';
    if (profile.tier === Tier.GOLD) {
      if (goldUpgradeAvailable) {
        goldUpgradeStatusReason = 'available';
      } else if (currentMonthReservation?.orderId) {
        goldUpgradeStatusReason = 'reserved';
      } else if (profile.goldUpgradeUsedMonth === currentMonth) {
        goldUpgradeStatusReason = 'used';
      } else {
        goldUpgradeStatusReason = 'reconciliation_required';
      }
    }

    return {
      userId: profile.userId,
      tier: LoyaltyMapper.toGrpcTier(profile.tier),
      balance: source?.balance ?? availableBalance(profile),
      lifetimePoints: profile.lifetimePoints,
      yearPoints: profile.yearPoints,
      yearVisits: profile.yearVisits,
      tierExpiresAt:
        (qualification
          ? qualification.tierExpiresAt
          : profile.tierExpiresAt
        )?.toISOString() ?? '',
      ...(await this.snapshots?.birthdayStatus(userId)),
      expirySourceKey: source?.expirySourceKey ?? '',
      expiringPoints: source?.expiring ?? 0,
      balanceExpiresAt:
        (source ? source.expiry : profile.balanceExpiresAt)?.toISOString() ??
        '',
      isBirthdayWeek: this.calculator.isBirthdayWeek(profile.birthdayDate),
      goldUpgradeAvailable,
      goldUpgradeStatusReason,
      goldUpgradeOrderId: currentMonthReservation?.orderId ?? '',
      previousMonthPendingGoldOrderIds,
    };
  }

  async deductPoints(
    userId: string,
    amount: number,
    orderId: string,
    idempotencyKey: string,
  ): Promise<DeductPointsResponse> {
    const command = parsePointCommand({
      operation: 'DEDUCT',
      userId,
      amount,
      orderId,
      idempotencyKey,
    });
    if (!command)
      return {
        success: false,
        balanceAfter: 0,
        errorMessage: ERROR_MESSAGES.INVALID_POINT_COMMAND,
      };

    try {
      const result = await withTransactionRetry(
        this.prisma,
        async (trx) => {
          const profileLocked = await lockLoyaltyProfile(trx, command.userId);
          const replay = await replayPointCommand(trx, command);
          if (replay) return replay;
          if (this.sources && profileLocked)
            return debitCheckoutPoints(trx, command, this.sources);
          if (amount < LOYALTY_RULES.MINIMUM_DEDUCTION) {
            return {
              success: false,
              balanceAfter: 0,
              errorMessage: `Minimum deduction is ${LOYALTY_RULES.MINIMUM_DEDUCTION} points`,
            };
          }

          const profile = profileLocked
            ? await trx.loyaltyProfile.findUnique({ where: { userId } })
            : null;

          if (!profile) {
            throw new RpcException({
              code: GrpcStatus.NOT_FOUND,
              message: `${ERROR_MESSAGES.PROFILE_NOT_FOUND} ${userId}`,
            });
          }

          if (await expireLockedBalance(trx, profile)) {
            return {
              success: false,
              balanceAfter: 0,
              errorMessage: ERROR_MESSAGES.INSUFFICIENT_POINTS,
            };
          }
          if (profile.balance < amount) {
            return {
              success: false,
              balanceAfter: profile.balance,
              errorMessage: ERROR_MESSAGES.INSUFFICIENT_POINTS,
            };
          }

          const newBalance = profile.balance - amount;
          const racedReplay = await claimPointCommand(trx, command, newBalance);
          if (racedReplay) return racedReplay;

          await trx.loyaltyProfile.update({
            where: { id: profile.id },
            data: {
              balance: newBalance,
              lastActivityAt: new Date(),
            },
          });

          const debit = await trx.pointsTransaction.create({
            data: {
              userId,
              type: PointsTransactionType.BURN_DISCOUNT,
              points: -amount,
              balanceAfter: newBalance,
              orderId,
              description: `Redeemed ${amount} pts for order ${orderId}`,
            },
          });
          await trx.checkoutDebit.create({ data: { debitId: debit.id } });

          return { success: true, balanceAfter: newBalance, errorMessage: '' };
        },
        this.sources?.transactionOptions,
      );

      return result;
    } catch (error: unknown) {
      if (error instanceof RpcException) throw error;

      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`DeductPoints failed for user ${userId}: ${message}`);

      return {
        success: false,
        balanceAfter: 0,
        errorMessage: ERROR_MESSAGES.INTERNAL_ERROR,
      };
    }
  }

  async resolveCheckoutDebit(
    userId: string,
    orderId: string,
    amount: number,
    idempotencyKey: string,
    closeIfAbsent = false,
  ): Promise<ResolveCheckoutDebitResponse> {
    const command = parsePointCommand({
      operation: 'DEDUCT',
      userId,
      orderId,
      amount,
      idempotencyKey,
    });
    if (!command) {
      return {
        status: GrpcCheckoutDebitResolutionStatus.CONFLICT,
        balanceAfter: 0,
        errorMessage: ERROR_MESSAGES.INVALID_POINT_COMMAND,
      };
    }

    try {
      return await withTransactionRetry(this.prisma, async (trx) => {
        await lockLoyaltyProfile(trx, command.userId);
        return resolveCheckoutDebitCommand(trx, command, closeIfAbsent);
      });
    } catch (error: unknown) {
      if (error instanceof RpcException) throw error;

      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `ResolveCheckoutDebit failed for user ${userId}, order ${orderId}: ${message}`,
      );

      return {
        status: GrpcCheckoutDebitResolutionStatus.UNRESOLVED,
        balanceAfter: 0,
        errorMessage: ERROR_MESSAGES.INTERNAL_ERROR,
      };
    }
  }

  async useGoldUpgrade(
    userId: string,
    orderId: string,
  ): Promise<UseGoldUpgradeResponse> {
    try {
      return await withTransactionRetry(this.prisma, async (tx) => {
        if (!(await lockLoyaltyProfile(tx, userId))) {
          throw new RpcException({
            code: GrpcStatus.NOT_FOUND,
            message: `${ERROR_MESSAGES.PROFILE_NOT_FOUND} ${userId}`,
          });
        }
        const decisionAt = this.sources
          ? await this.sources.decisionTime(tx)
          : new Date();
        await this.rewards?.refresh(tx, userId, decisionAt);
        const profile = await tx.loyaltyProfile.findUniqueOrThrow({
          where: { userId },
        });
        const existing = await tx.goldUpgradeReservation.findUnique({
          where: { userId_orderId: { userId, orderId } },
        });
        if (existing)
          return existing.releasedAt
            ? {
                success: false,
                errorMessage: ERROR_MESSAGES.GOLD_RESERVATION_RELEASED,
              }
            : { success: true };
        if (profile.tier !== Tier.GOLD) {
          return { success: false, errorMessage: ERROR_MESSAGES.NOT_GOLD_TIER };
        }
        // Linearize the UTC month after acquiring the profile, including waits
        // which cross midnight. A replay never reserves a later month's quota.
        const currentMonth = getUtcMonthKey(decisionAt);
        const occupied = await tx.goldUpgradeReservation.findFirst({
          where: { userId, month: currentMonth, releasedAt: null },
          select: { orderId: true },
        });
        if (occupied || profile.goldUpgradeUsedMonth === currentMonth)
          return {
            success: false,
            errorMessage: occupied?.orderId
              ? ERROR_MESSAGES.GOLD_QUOTA_EXCEEDED
              : ERROR_MESSAGES.GOLD_LEGACY_RECONCILIATION,
          };
        await tx.goldUpgradeReservation.create({
          data: { userId, month: currentMonth, orderId },
        });
        await tx.loyaltyProfile.update({
          where: { userId },
          data: { goldUpgradeUsedMonth: currentMonth },
        });
        return { success: true };
      });
    } catch (error) {
      if (error instanceof RpcException) throw error;
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`useGoldUpgrade failed for ${userId}: ${message}`);
      throw new RpcException({
        code: GrpcStatus.INTERNAL,
        message: ERROR_MESSAGES.INTERNAL_GOLD_UPGRADE,
      });
    }
  }

  async processTicketPurchase(msg: TicketPurchasedDto): Promise<void> {
    const effectiveSchemaVersion = msg.schemaVersion ?? 1;
    if (effectiveSchemaVersion !== 1 && effectiveSchemaVersion !== 2) {
      throw new PermanentMessageError('INVALID_PURCHASE_PAYLOAD');
    }
    if (
      msg.rewardSnapshotId != null &&
      (effectiveSchemaVersion !== 2 || !isUUID(msg.rewardSnapshotId))
    )
      throw new PermanentMessageError('INVALID_PURCHASE_PAYLOAD');
    if (effectiveSchemaVersion === 2) {
      if (
        !isUUID(msg.sessionId) ||
        !Number.isFinite(Date.parse(msg.purchasedAt)) ||
        typeof msg.ticketCount !== 'number' ||
        !Number.isInteger(msg.ticketCount) ||
        msg.ticketCount <= 0 ||
        typeof msg.vipTicketCount !== 'number' ||
        !Number.isInteger(msg.vipTicketCount) ||
        msg.vipTicketCount < 0 ||
        msg.vipTicketCount > msg.ticketCount
      ) {
        throw new PermanentMessageError('INVALID_PURCHASE_PAYLOAD');
      }
    }

    // Bind only business facts. Delivery metadata and recipient details can change.
    // v1 fingerprint preserves exact legacy hash; v2 binds composition fields.
    const purchaseFingerprint = createHash('sha256')
      .update(
        JSON.stringify(
          effectiveSchemaVersion === 1
            ? [
                1,
                msg.userId.toLowerCase(),
                msg.orderId.toLowerCase(),
                msg.totalAmount,
                msg.ticketAmount,
                msg.foodAmount,
                msg.paidAmount,
                msg.pointsUsed,
                msg.eventType,
                msg.seatClass,
                msg.ticketCount,
                msg.purchasedAt,
              ]
            : [
                2,
                msg.userId.toLowerCase(),
                msg.orderId.toLowerCase(),
                msg.totalAmount,
                msg.ticketAmount,
                msg.foodAmount,
                msg.paidAmount,
                msg.pointsUsed,
                msg.eventType,
                null,
                msg.ticketCount,
                msg.vipTicketCount,
                msg.sessionId?.toLowerCase(),
                new Date(msg.purchasedAt).toISOString(),
                ...(msg.rewardSnapshotId
                  ? [msg.rewardSnapshotId.toLowerCase()]
                  : []),
              ],
        ),
      )
      .digest('hex');
    try {
      await withTransactionRetry(
        this.prisma,
        async (trx) => {
          await lockLoyaltyProfile(trx, msg.userId, true);
          const alreadyProcessed = await trx.processedEvent.findUnique({
            where: { eventId: msg.eventId },
          });

          if (alreadyProcessed) {
            // Older rows have no fingerprint. Preserve their original deduplication.
            if (
              alreadyProcessed.operation !== null ||
              (alreadyProcessed.purchaseFingerprint != null &&
                alreadyProcessed.purchaseFingerprint !== purchaseFingerprint)
            )
              throw new PermanentMessageError(
                'PURCHASE_IDEMPOTENCY_CONFLICT',
                ERROR_MESSAGES.IDEMPOTENCY_CONFLICT,
              );
            this.logger.warn(
              `Event ${msg.eventId} already processed. Skipping.`,
            );
            return;
          }

          if (
            this.rewards &&
            effectiveSchemaVersion === 2 &&
            (!msg.rewardSnapshotId || !Number.isInteger(msg.pointsUsed ?? 0))
          )
            throw new PermanentMessageError('INVALID_PURCHASE_PAYLOAD');

          const pointsUsed = await this.resolvePointsUsedForOrder(msg, trx);
          const snapshot = await trx.rewardSnapshot.findFirst({
            where: { orderId: msg.orderId, releasedAt: null },
          });
          if (snapshot || msg.rewardSnapshotId) {
            if (
              !snapshot ||
              !snapshot.startedAt ||
              snapshot.snapshotId !== msg.rewardSnapshotId?.toLowerCase() ||
              snapshot.userId !== msg.userId.toLowerCase() ||
              snapshot.sessionId !== msg.sessionId?.toLowerCase() ||
              snapshot.eventType !== String(msg.eventType) ||
              snapshot.pointsUsed !== pointsUsed ||
              msg.paidAmount == null ||
              !new Prisma.Decimal(msg.paidAmount)
                .times(100)
                .equals(snapshot.cashMinor.toString())
            ) {
              throw new PermanentMessageError('PURCHASE_IDEMPOTENCY_CONFLICT');
            }
          }
          await trx.processedEvent.create({
            data: { eventId: msg.eventId, purchaseFingerprint },
          });

          if (effectiveSchemaVersion === 2) {
            const existingComposition =
              await trx.purchaseCompositionFact.findUnique({
                where: { orderId: msg.orderId },
              });
            if (existingComposition) {
              const sameFact =
                existingComposition.eventId.toLowerCase() ===
                  msg.eventId.toLowerCase() &&
                existingComposition.userId.toLowerCase() ===
                  msg.userId.toLowerCase() &&
                existingComposition.sessionId?.toLowerCase() ===
                  msg.sessionId?.toLowerCase() &&
                existingComposition.ticketCount === msg.ticketCount &&
                existingComposition.vipTicketCount === msg.vipTicketCount;
              if (!sameFact) {
                throw new PermanentMessageError(
                  'PURCHASE_IDEMPOTENCY_CONFLICT',
                  ERROR_MESSAGES.IDEMPOTENCY_CONFLICT,
                );
              }
            } else {
              await trx.purchaseCompositionFact.create({
                data: {
                  eventId: msg.eventId,
                  orderId: msg.orderId,
                  userId: msg.userId,
                  sessionId: msg.sessionId ?? null,
                  schemaVersion: 2,
                  snapshotId: msg.rewardSnapshotId ?? null,
                  paidAmount: msg.paidAmount ?? null,
                  ticketCount: msg.ticketCount!,
                  vipTicketCount: msg.vipTicketCount!,
                  purchasedAt: new Date(msg.purchasedAt),
                },
              });
            }
          }

          if (this.rewards && effectiveSchemaVersion === 2) return;
          const at = await this.sources?.settle(trx, msg.userId);
          const profile = await currentStatsProfile(trx, msg.userId);
          const multiplier = this.calculator.resolveMultiplier(
            profile,
            msg.eventType,
          );
          const actualAmountToReward = msg.paidAmount ?? msg.totalAmount;
          const pointsEarned =
            pointsUsed > 0 ? 0 : Math.floor(actualAmountToReward * multiplier);

          const expired = at ? false : await expireLockedBalance(trx, profile);
          const newBalance = (expired ? 0 : profile.balance) + pointsEarned;
          const newLifetime = profile.lifetimePoints + pointsEarned;
          const newYearPoints = profile.yearPoints + pointsEarned;
          const newYearVisits = profile.yearVisits + 1;

          assertAccountingInteger(pointsEarned);
          assertAccountingInteger(newYearVisits);
          if (pointsEarned > 0) {
            assertAccountingInteger(newBalance);
            assertAccountingInteger(newLifetime);
            assertAccountingInteger(newYearPoints);
          }

          const newTier = this.calculator.resolveNewTier(
            profile.tier,
            newYearVisits,
            newYearPoints,
          );
          const now = new Date();

          await trx.loyaltyProfile.update({
            where: { id: profile.id },
            data: {
              yearVisits: newYearVisits,
              tier: newTier,
              lastActivityAt: now,
              ...(pointsEarned > 0
                ? {
                    balance: newBalance,
                    lifetimePoints: newLifetime,
                    yearPoints: newYearPoints,
                    balanceExpiresAt: this.calculator.addYears(now, 1),
                  }
                : {}),
            },
          });

          if (pointsEarned > 0) {
            const credit = await trx.pointsTransaction.create({
              data: {
                userId: msg.userId,
                type: this.calculator.resolveTransactionType(msg.eventType),
                points: pointsEarned,
                balanceAfter: newBalance,
                orderId: msg.orderId,
                description: `Earned ${pointsEarned} pts for order ${msg.orderId} (${msg.eventType})`,
              },
            });
            if (this.sources && at) await this.sources.record(trx, credit, at);
          }

          if (pointsEarned > 0) {
            this.logger.log(
              `[${msg.userId}] +${pointsEarned} pts | balance: ${newBalance} | tier: ${newTier}`,
            );
          } else {
            this.logger.log(
              `[${msg.userId}] No points earned for order ${msg.orderId} because ${pointsUsed} loyalty points were used | tier: ${newTier}`,
            );
          }

          if (newTier !== profile.tier) {
            const upgradePayload = {
              userId: msg.userId,
              oldTier: profile.tier,
              newTier,
            };

            await trx.outboxEvent.create({
              data: {
                type: OutboxEventType.TIER_UPGRADED,
                payload: upgradePayload,
                aggregateType: AggregateType.LOYALTY_PROFILE,
                aggregateId: msg.userId,
              },
            });

            this.logger.log(
              `[${msg.userId}] Tier upgraded: ${profile.tier} → ${newTier}. Event saved to Outbox.`,
            );
          }

          const metadata = {
            amount: msg.totalAmount,
            pointsUsed,
            ...(msg.paidAmount !== undefined
              ? { paidAmount: msg.paidAmount }
              : {}),
          };
          await this.achievementsService.saveDispatchIntents(trx, [
            {
              eventId: msg.orderId,
              userId: msg.userId,
              actionType: AchievementAction.TICKET_PURCHASED,
              metadata: {
                ...metadata,
                eventType: msg.eventType,
                ...(effectiveSchemaVersion === 1 && msg.seatClass !== undefined
                  ? { seatClass: msg.seatClass }
                  : {}),
              },
            },
            ...(effectiveSchemaVersion === 1 && msg.seatClass === 'VIP'
              ? [
                  {
                    eventId: `${msg.orderId}_vip`,
                    userId: msg.userId,
                    actionType: AchievementAction.VIP_SEAT_BOUGHT,
                    metadata,
                  },
                ]
              : []),
          ]);
        },
        this.sources?.transactionOptions,
      );
      if (effectiveSchemaVersion === 2)
        await this.rewards?.reconcile(msg.userId);
    } catch (error: unknown) {
      this.logger.error(
        `operation=TicketPurchased code=${classifyMessageFailure(error).code}`,
      );
      throw error;
    }
  }

  async processUserDateOfBirthSet(msg: UserDateOfBirthSetEvent): Promise<void> {
    const birthdayDate = parseUtcLocalDate(msg.dateOfBirth);
    const now = new Date();

    if (!birthdayDate || isFutureUtcLocalDate(birthdayDate, now)) {
      throw new PermanentMessageError('INVALID_DATE_OF_BIRTH');
    }

    const grantYear = getUtcLocalYear(now);
    const isBirthdayToday = isSameUtcMonthDay(birthdayDate, now);

    try {
      const result = await withTransactionRetry(
        this.prisma,
        async (trx) => {
          await lockLoyaltyProfile(trx, msg.userId, true);
          await trx.loyaltyProfile.update({
            where: { userId: msg.userId },
            data: {
              birthdayDate,
            },
          });

          if (this.rewards || !isBirthdayToday) {
            return { status: 'saved' as const };
          }

          return this.grantBirthdayBonusInTransaction(trx, msg.userId, now);
        },
        this.sources?.transactionOptions,
      );

      this.logBirthdayGrantResult(msg.userId, result, grantYear);
    } catch (error: unknown) {
      if (this.isUniqueConstraintError(error)) {
        this.logger.debug(
          `[${msg.userId}] Birthday bonus skipped: already granted for ${grantYear}`,
        );
        return;
      }

      throw error;
    }
  }

  async grantBirthdayBonuses(
    onProgress?: (processedTotal: number) => Promise<void>,
  ): Promise<void> {
    const now = new Date();
    // Target-economy gifts are settled only after a qualifying session completes.
    if (this.rewards) return;
    const grantYear = getUtcLocalYear(now);
    let cursor: string | undefined;
    let scanned = 0;
    let candidates = 0;
    let granted = 0;
    let skipped = 0;

    do {
      const batch = await this.prisma.loyaltyProfile.findMany({
        where: { birthdayDate: { not: null } },
        select: {
          id: true,
          userId: true,
          birthdayDate: true,
        },
        take: BATCH_SIZE,
        ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
        orderBy: { id: 'desc' },
      });

      if (batch.length === 0) break;

      cursor = batch[batch.length - 1]?.id;
      scanned += batch.length;

      for (const profile of batch) {
        if (
          !profile.birthdayDate ||
          !isSameUtcMonthDay(profile.birthdayDate, now)
        ) {
          continue;
        }

        candidates += 1;
        const result = await this.grantBirthdayBonusForUser(
          profile.userId,
          now,
        );

        if (result.status === 'granted') {
          granted += 1;
        } else {
          skipped += 1;
        }

        this.logBirthdayGrantResult(profile.userId, result, grantYear);
      }

      if (onProgress) await onProgress(scanned);
    } while (cursor);

    this.logger.log(
      `[birthday-bonus] Completed. scanned=${scanned}, candidates=${candidates}, granted=${granted}, skipped=${skipped}, year=${grantYear}`,
    );
  }

  async calculateDiscount(
    userId: string,
    orderAmount: number,
  ): Promise<CalculateDiscountResponse> {
    const profile = await this.prisma.loyaltyProfile.findUnique({
      where: { userId },
      select: { balance: true, balanceExpiresAt: true },
    });

    const sources = this.sources;
    const source =
      sources && profile
        ? await withTransactionRetry(this.prisma, (tx) =>
            sources.available(tx, userId),
          )
        : null;
    const pointsToDeduct = Math.floor(
      Math.min(
        profile ? (source?.balance ?? availableBalance(profile)) : 0,
        orderAmount * LOYALTY_RULES.MAX_DISCOUNT_FRACTION,
      ),
    );

    if (
      pointsToDeduct <
      (this.sources?.minimum ?? LOYALTY_RULES.MINIMUM_DEDUCTION)
    ) {
      return {
        isAllowed: false,
        pointsToDeduct: 0,
        amountToPay: orderAmount,
      };
    }

    const amountToPay = orderAmount - pointsToDeduct;

    return {
      isAllowed: true,
      pointsToDeduct,
      amountToPay,
    };
  }

  async rollbackGoldUpgrade(
    userId: string,
    orderId: string,
  ): Promise<RollbackGoldUpgradeResponse> {
    try {
      return await withTransactionRetry(this.prisma, async (tx) => {
        if (!(await lockLoyaltyProfile(tx, userId))) {
          return {
            success: false,
            errorMessage: `${ERROR_MESSAGES.PROFILE_NOT_FOUND} ${userId}`,
          };
        }
        const reservation = await tx.goldUpgradeReservation.findUnique({
          where: { userId_orderId: { userId, orderId } },
        });
        if (!reservation)
          return {
            success: false,
            errorMessage: ERROR_MESSAGES.GOLD_RESERVATION_NOT_FOUND,
          };
        if (reservation.releasedAt) return { success: true };
        await tx.goldUpgradeReservation.update({
          where: { id: reservation.id },
          data: { releasedAt: new Date() },
        });
        // Clearing the compatibility mirror is conditional on the owned period;
        // an old rollback must never clear a different month's active owner.
        await tx.loyaltyProfile.updateMany({
          where: { userId, goldUpgradeUsedMonth: reservation.month },
          data: { goldUpgradeUsedMonth: null },
        });
        return { success: true };
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`Rollback failed for ${userId}: ${message}`);

      return {
        success: false,
        errorMessage: ERROR_MESSAGES.INTERNAL_GOLD_ROLLBACK,
      };
    }
  }

  async getUserTransactions(
    userId: string,
    limit = 20,
    skip = 0,
  ): Promise<{
    transactions: Array<{
      id: string;
      type: string;
      points: number;
      balanceAfter: number;
      orderId: string;
      description: string;
      createdAt: string;
      expiresAt: string;
      category: string;
    }>;
    totalCount: number;
  }> {
    const take = Math.min(Math.max(limit || 20, 1), 100);
    const offset = Math.max(skip, 0);

    const [transactions, totalCount] = await this.prisma.$transaction([
      this.prisma.pointsTransaction.findMany({
        where: { userId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take,
        skip: offset,
      }),
      this.prisma.pointsTransaction.count({ where: { userId } }),
    ]);

    const orders = transactions.flatMap((t) =>
      t.type === 'EARN_TICKET' && t.orderId ? [t.orderId] : [],
    );
    const purchases = orders.length
      ? await this.prisma.$queryRaw<{ order_id: string; event_type: string }[]>`
      SELECT order_id,event_type FROM purchase_composition_facts
      JOIN reward_snapshots USING(snapshot_id,order_id,user_id,session_id)
      WHERE user_id=${userId}::uuid AND order_id=ANY(${orders}::uuid[])`
      : [];
    const events = new Map(purchases.map((p) => [p.order_id, p.event_type]));
    const credits = transactions.filter((t) => t.points > 0).map((t) => t.id);
    const sources = credits.length
      ? await this.prisma.pointSource.findMany({
          where: { userId, sourceId: { in: credits } },
          select: { sourceId: true, originalExpiresAt: true },
        })
      : [];
    const expiry = new Map(
      sources.map((s) => [s.sourceId, s.originalExpiresAt.toISOString()]),
    );
    return {
      transactions: transactions.map((t) => {
        const event = events.get(t.orderId ?? '');
        const category =
          t.type !== 'EARN_TICKET'
            ? t.type
            : event === 'PREMIERE'
              ? 'EARN_PREMIERE'
              : event === 'SPECIAL'
                ? 'EARN_SPECIAL'
                : 'EARN_PURCHASE';
        return {
          category,
          id: t.id,
          type: t.type,
          points: t.points,
          balanceAfter: t.balanceAfter,
          orderId: t.orderId ?? '',
          description:
            historyLabels.get(category) ??
            (t.points > 0 ? 'Зарахування балів' : 'Списання балів'),
          expiresAt: expiry.get(t.id) ?? '',
          createdAt: t.createdAt.toISOString(),
        };
      }),
      totalCount,
    };
  }

  // HELPERS

  private async grantBirthdayBonusForUser(
    userId: string,
    now: Date,
  ): Promise<BirthdayGrantResult> {
    try {
      return await withTransactionRetry(
        this.prisma,
        async (trx) => {
          if (!(await lockLoyaltyProfile(trx, userId))) {
            return { status: 'profile_not_found' as const };
          }
          return this.grantBirthdayBonusInTransaction(trx, userId, now);
        },
        this.sources?.transactionOptions,
      );
    } catch (error: unknown) {
      if (this.isUniqueConstraintError(error)) {
        return { status: 'already_granted' };
      }

      throw error;
    }
  }

  private async grantBirthdayBonusInTransaction(
    trx: LoyaltyTransactionClient,
    userId: string,
    now: Date,
  ): Promise<BirthdayGrantResult> {
    const grantYear = getUtcLocalYear(now);

    const alreadyGranted = await trx.userBonusGrant.findUnique({
      where: {
        userId_type_grantYear: {
          userId,
          type: BIRTHDAY_BONUS_GRANT_TYPE,
          grantYear,
        },
      },
    });

    if (alreadyGranted) {
      return { status: 'already_granted' };
    }

    const profile = await trx.loyaltyProfile.findUnique({
      where: { userId },
    });

    if (!profile) {
      return { status: 'profile_not_found' };
    }

    if (
      !profile.birthdayDate ||
      !isSameUtcMonthDay(profile.birthdayDate, now)
    ) {
      return { status: 'not_birthday' };
    }

    const at = await this.sources?.settle(trx, userId);
    const current = at ? profile : await currentStatsProfile(trx, userId);
    if (!at) await expireLockedBalance(trx, current);
    const points = LOYALTY_RULES.BIRTHDAY_BONUS_POINTS;
    const newYearPoints = current.yearPoints + points;
    const newTier = at
      ? current.tier
      : this.calculator.resolveNewTier(
          current.tier,
          current.yearVisits,
          newYearPoints,
        );

    const updatedProfile = await trx.loyaltyProfile.update({
      where: { id: profile.id },
      data: {
        balance: { increment: points },
        lifetimePoints: { increment: points },
        yearPoints: { increment: at ? 0 : points },
        tier: newTier,
        lastActivityAt: now,
        balanceExpiresAt: this.calculator.addYears(now, 1),
      },
    });

    const transaction = await trx.pointsTransaction.create({
      data: {
        userId,
        type: PointsTransactionType.EARN_BIRTHDAY,
        points,
        balanceAfter: updatedProfile.balance,
        description: `Birthday bonus for ${grantYear}`,
      },
    });

    if (this.sources && at)
      updatedProfile.balance = await this.sources.record(trx, transaction, at);
    await trx.userBonusGrant.create({
      data: {
        userId,
        type: BIRTHDAY_BONUS_GRANT_TYPE,
        grantYear,
        points,
        pointsTransactionId: transaction.id,
        grantedAt: now,
      },
    });

    if (newTier !== profile.tier) {
      await trx.outboxEvent.create({
        data: {
          type: OutboxEventType.TIER_UPGRADED,
          payload: {
            userId,
            oldTier: profile.tier,
            newTier,
          },
          aggregateType: AggregateType.LOYALTY_PROFILE,
          aggregateId: userId,
        },
      });
    }

    return {
      status: 'granted',
      points,
      balanceAfter: updatedProfile.balance,
    };
  }

  private logBirthdayGrantResult(
    userId: string,
    result: BirthdayGrantResult | { status: 'saved' },
    grantYear: number,
  ): void {
    if (result.status === 'granted') {
      this.logger.log(
        `[${userId}] Birthday bonus granted: +${result.points} pts | balance: ${result.balanceAfter} | year: ${grantYear}`,
      );
      return;
    }

    if (result.status === 'already_granted') {
      this.logger.debug(
        `[${userId}] Birthday bonus skipped: already granted for ${grantYear}`,
      );
      return;
    }

    if (result.status === 'profile_not_found') {
      this.logger.warn(
        `[${userId}] Birthday bonus skipped: loyalty profile not found`,
      );
    }
  }

  private async resolvePointsUsedForOrder(
    msg: TicketPurchasedDto,
    trx: LoyaltyTransactionClient,
  ): Promise<number> {
    if (msg.pointsUsed !== undefined) {
      return Math.trunc(msg.pointsUsed);
    }

    const discountTransaction = await trx.pointsTransaction.findFirst({
      where: {
        userId: msg.userId,
        orderId: msg.orderId,
        type: PointsTransactionType.BURN_DISCOUNT,
        points: { lt: 0 },
      },
      select: { points: true },
      orderBy: { createdAt: 'desc' },
    });

    return Math.abs(discountTransaction?.points ?? 0);
  }

  private isGoldUpgradeAvailable(
    tier: Tier,
    goldUpgradeUsedMonth: string | null,
  ): boolean {
    if (tier !== Tier.GOLD) {
      return false;
    }

    return goldUpgradeUsedMonth !== getUtcMonthKey();
  }

  private isUniqueConstraintError(error: unknown): boolean {
    return (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    );
  }
}
