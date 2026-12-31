import { PurchaseRewardService } from './purchase-reward.service';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { SourceAccounting } from './points-allocation';
import { PrismaService } from '../prisma/prisma.service';
import {
  lockLoyaltyProfile,
  withTransactionRetry,
} from '../prisma/profile-transaction';
import { AdminTransactionType } from '../loyalty/constants/admin-loyalty.constants';
import { LoyaltyCalculatorService } from '../loyalty/loyalty-calculator.service';
import { OutboxEventType, AggregateType } from '../loyalty/enums/loyalty.enums';
import { RpcException } from '@nestjs/microservices';
import { GrpcStatus } from 'src/common/grpc-status';
import { Prisma, Tier } from 'src/generated/prisma/client';

import { currentStatsProfile } from './annual-stats';
import { availableBalance, expireLockedBalance } from './profile-expiry';

function adminPagination(limit = 50, skip = 0): { take: number; skip: number } {
  const take = limit === 0 ? 50 : limit;
  if (
    !Number.isSafeInteger(take) ||
    take < 1 ||
    take > 100 ||
    !Number.isSafeInteger(skip) ||
    skip < 0
  ) {
    throw new RpcException({
      code: GrpcStatus.INVALID_ARGUMENT,
      message:
        'Limit must be 0 (default 50) or 1 to 100; skip must be a non-negative integer.',
    });
  }
  return { take, skip };
}

@Injectable()
export class AdminLoyaltyService {
  private readonly logger = new Logger(AdminLoyaltyService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly calculator: LoyaltyCalculatorService,
    @Optional() private readonly sources?: SourceAccounting,
    @Optional() private readonly rewards?: PurchaseRewardService,
  ) {}

  async getUserBalanceGrpc(userId: string) {
    const profile = await this.prisma.loyaltyProfile.upsert({
      where: { userId },
      create: { userId },
      update: {},
      select: {
        balance: true,
        balanceExpiresAt: true,
        tier: true,
        lifetimePoints: true,
      },
    });

    return {
      balance: this.sources
        ? ((await this.sources.balances(this.prisma, [userId])).get(
            userId.toLowerCase(),
          ) ?? 0)
        : availableBalance(profile),
      lifetimePoints: profile.lifetimePoints,
      tier: profile.tier,
    };
  }

  async getTransactionHistoryGrpc(
    userId: string,
    limit: number = 50,
    skip: number = 0,
  ) {
    const pagination = adminPagination(limit, skip);
    const history = await this.prisma.pointsTransaction.findMany({
      where: { userId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      ...pagination,
    });

    const transactions = history.map((t) => ({
      id: t.id,
      type: t.type,
      points: t.points,
      balanceAfter: t.balanceAfter,
      orderId: t.orderId ?? '',
      description: t.description ?? '',
      createdAt: t.createdAt.toISOString(),
    }));

    return { transactions };
  }

  async modifyPointsGrpc(
    userId: string,
    adminId: string,
    points: number,
    reason: string,
    operationId?: string,
  ) {
    if (points === 0) {
      throw new RpcException({
        code: GrpcStatus.INVALID_ARGUMENT,
        message: 'Points modification value must be non-zero.',
      });
    }

    try {
      const result = await withTransactionRetry(
        this.prisma,
        async (tx) => {
          if (operationId) {
            // A key must also serialize attempts targeting different profiles.
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${operationId}, 0))`;
            const prior = await tx.adminAdjustment.findUnique({
              where: { operationId },
            });
            if (prior) {
              if (
                prior.userId !== userId.toLowerCase() ||
                prior.adminId !== adminId ||
                prior.points !== points ||
                prior.reason !== reason
              ) {
                throw new RpcException({
                  code: GrpcStatus.ALREADY_EXISTS,
                  message: 'Operation parameters conflict.',
                });
              }
              return prior;
            }
          }
          await lockLoyaltyProfile(tx, userId, true);
          const at = await this.sources?.settle(tx, userId);
          const profile = at
            ? await tx.loyaltyProfile.findUniqueOrThrow({ where: { userId } })
            : await currentStatsProfile(tx, userId);
          const expired = at ? false : await expireLockedBalance(tx, profile);
          if ((expired ? 0 : profile.balance) + points < 0) {
            throw new RpcException({
              code: GrpcStatus.INVALID_ARGUMENT,
              message: 'Insufficient points for deduction.',
            });
          }

          const lifetimeIncrement = points > 0 ? points : 0;
          const yearIncrement = !at && points > 0 ? points : 0;

          const newTier = at
            ? profile.tier
            : this.calculator.resolveNewTier(
                profile.tier,
                profile.yearVisits,
                profile.yearPoints + yearIncrement,
              );

          const updatedProfile = await tx.loyaltyProfile.update({
            where: { userId },
            data: {
              balance: { increment: points },
              lifetimePoints: { increment: lifetimeIncrement },
              yearPoints: { increment: yearIncrement },
              tier: newTier,
              lastActivityAt: new Date(),
              ...(points > 0 && {
                balanceExpiresAt: this.calculator.addYears(new Date(), 1),
              }),
            },
          });

          const transactionType =
            points > 0
              ? AdminTransactionType.ADDITION
              : AdminTransactionType.DEDUCTION;

          const movement = await tx.pointsTransaction.create({
            data: {
              userId,
              type: transactionType,
              points,
              balanceAfter: updatedProfile.balance,
              description: `[Admin: ${adminId}] Reason: ${reason}`,
            },
          });

          if (this.sources && at)
            updatedProfile.balance = await this.sources.record(
              tx,
              movement,
              at,
            );
          if (newTier !== profile.tier) {
            const upgradePayload = {
              userId,
              oldTier: profile.tier,
              newTier,
            };

            await tx.outboxEvent.create({
              data: {
                type: OutboxEventType.TIER_UPGRADED,
                payload: upgradePayload,
                aggregateType: AggregateType.LOYALTY_PROFILE,
                aggregateId: userId,
              },
            });

            this.logger.log(
              `[${userId}] Tier upgraded by admin: ${profile.tier} → ${newTier}. Event saved to Outbox.`,
            );
          }

          if (operationId) {
            await tx.adminAdjustment.create({
              data: {
                operationId,
                userId,
                adminId,
                points,
                reason,
                balance: updatedProfile.balance,
                tier: updatedProfile.tier,
              },
            });
          }
          return updatedProfile;
        },
        this.sources?.transactionOptions,
      );

      return {
        userId: result.userId,
        tier: result.tier,
        balance: result.balance,
        success: true,
      };
    } catch (error) {
      if (error instanceof RpcException) {
        throw error;
      }

      this.logger.error(
        `Failed to modify points for user ${userId} by admin ${adminId}: ${error}`,
      );
      throw new RpcException({
        code: GrpcStatus.INTERNAL,
        message: 'An error occurred while modifying points.',
      });
    }
  }

  async getUsersGrpc(
    limit: number = 50,
    skip: number = 0,
    tierFilter?: Tier | '',
    userIds?: string[],
  ) {
    const pagination = adminPagination(limit, skip);
    const whereClause: Prisma.LoyaltyProfileWhereInput = {};

    if (tierFilter) {
      whereClause.tier = tierFilter;
    }

    if (userIds && userIds.length > 0) {
      whereClause.userId = { in: userIds };
    }

    const [profiles, totalCount] = await Promise.all([
      this.prisma.loyaltyProfile.findMany({
        where: whereClause,
        orderBy: [{ lifetimePoints: 'desc' }, { userId: 'asc' }],
        ...pagination,
      }),
      this.prisma.loyaltyProfile.count({ where: whereClause }),
    ]);

    const balances = await this.sources?.balances(
      this.prisma,
      profiles.map((p) => p.userId),
    );
    return {
      profiles: profiles.map((p) => ({
        userId: p.userId,
        tier: p.tier,
        balance: balances?.get(p.userId) ?? availableBalance(p),
        lifetimePoints: p.lifetimePoints,
      })),
      totalCount,
    };
  }

  async grantVipStatusGrpc(userId: string, adminId: string, reason: string) {
    const updatedProfile = await withTransactionRetry(
      this.prisma,
      async (tx) => {
        await lockLoyaltyProfile(tx, userId, true);
        const at = await this.sources?.settle(tx, userId);
        if (at) await this.rewards?.refresh(tx, userId, at);
        const profile = await tx.loyaltyProfile.findUniqueOrThrow({
          where: { userId },
        });
        if (!this.sources) await expireLockedBalance(tx, profile);
        if (profile.tier === 'GOLD') {
          throw new RpcException({
            code: GrpcStatus.ALREADY_EXISTS,
            message: 'User is already a VIP (GOLD tier).',
          });
        }
        const updated = await tx.loyaltyProfile.update({
          where: { userId },
          data: {
            tier: 'GOLD',
            ...(this.sources
              ? { tierExpiresAt: this.calculator.addYears(new Date(), 1) }
              : {}),
          },
        });

        await tx.pointsTransaction.create({
          data: {
            userId,
            type: AdminTransactionType.ADDITION,
            points: 0,
            balanceAfter: updated.balance,
            description: `[Admin: ${adminId}] VIP Status Granted. Reason: ${reason}`,
          },
        });

        await tx.outboxEvent.create({
          data: {
            type: OutboxEventType.TIER_UPGRADED,
            payload: { userId, oldTier: profile.tier, newTier: 'GOLD' },
            aggregateType: AggregateType.LOYALTY_PROFILE,
            aggregateId: userId,
          },
        });

        return updated;
      },
      this.sources?.transactionOptions,
    );

    this.logger.log(`[${userId}] VIP Status granted by admin ${adminId}`);

    return {
      userId: updatedProfile.userId,
      newTier: updatedProfile.tier,
      success: true,
    };
  }

  async compensateGoldLossGrpc(
    compensationId: string,
    userId: string,
    orderId: string,
    adminId: string,
    points: number,
    reason: string,
  ) {
    if (!Number.isSafeInteger(points) || points <= 0) {
      throw new RpcException({
        code: GrpcStatus.INVALID_ARGUMENT,
        message: 'GOLD compensation points must be a positive integer.',
      });
    }

    const normalizedUserId = userId.toLowerCase();
    const normalizedOrderId = orderId.toLowerCase();

    try {
      const record = await withTransactionRetry(
        this.prisma,
        async (tx) => {
          // Global advisory lock on compensationId and orderId prevents concurrent double-payout.
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${compensationId}, 0))`;
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${normalizedOrderId}, 1))`;

          const existingById = await tx.goldCompensation.findUnique({
            where: { compensationId },
          });
          if (existingById) {
            if (
              existingById.userId.toLowerCase() !== normalizedUserId ||
              existingById.orderId.toLowerCase() !== normalizedOrderId ||
              existingById.adminId !== adminId ||
              existingById.points !== points ||
              existingById.reason !== reason
            ) {
              throw new RpcException({
                code: GrpcStatus.ALREADY_EXISTS,
                message: 'GOLD compensation parameters conflict.',
              });
            }
            return existingById;
          }

          const existingByOrder = await tx.goldCompensation.findUnique({
            where: { orderId: normalizedOrderId },
          });
          if (existingByOrder) {
            throw new RpcException({
              code: GrpcStatus.ALREADY_EXISTS,
              message: 'Order already has a recorded GOLD compensation.',
            });
          }

          await lockLoyaltyProfile(tx, normalizedUserId, true);
          const reservation = await tx.goldUpgradeReservation.findUnique({
            where: {
              userId_orderId: {
                userId: normalizedUserId,
                orderId: normalizedOrderId,
              },
            },
          });
          if (
            !reservation?.releasedAt ||
            reservation.releasedAt.toISOString().slice(0, 7) <=
              reservation.month ||
            (await tx.goldUpgradeReservation.findFirst({
              where: {
                userId: normalizedUserId,
                month: reservation.month,
                id: { not: reservation.id },
                releasedAt: null,
              },
            }))
          ) {
            throw new RpcException({
              code: GrpcStatus.FAILED_PRECONDITION,
              message: 'No verified loss of a closed GOLD month.',
            });
          }
          const at = await this.sources?.settle(tx, normalizedUserId);
          const profile = at
            ? await tx.loyaltyProfile.findUniqueOrThrow({
                where: { userId: normalizedUserId },
              })
            : await currentStatsProfile(tx, normalizedUserId);
          if (!at) await expireLockedBalance(tx, profile);

          const now = new Date();
          const updatedProfile = await tx.loyaltyProfile.update({
            where: { userId: normalizedUserId },
            data: {
              balance: { increment: points },
              lastActivityAt: now,
              balanceExpiresAt: this.calculator.addYears(now, 1),
            },
          });

          const txRow = await tx.pointsTransaction.create({
            data: {
              userId: normalizedUserId,
              type: 'GOLD_COMPENSATION',
              points,
              balanceAfter: updatedProfile.balance,
              orderId: normalizedOrderId,
              description: `[Admin: ${adminId}] GOLD compensation (${compensationId}): ${reason}`,
            },
          });

          if (this.sources && at)
            updatedProfile.balance = await this.sources.record(tx, txRow, at);
          // Deliberately does NOT modify gold_upgrade_reservations or checkout_debits (D8).
          return tx.goldCompensation.create({
            data: {
              compensationId,
              userId: normalizedUserId,
              orderId: normalizedOrderId,
              adminId,
              points,
              reason,
              balanceAfter: updatedProfile.balance,
              tier: updatedProfile.tier,
              pointsTransactionId: txRow.id,
            },
          });
        },
        this.sources?.transactionOptions,
      );

      return {
        compensationId: record.compensationId,
        userId: record.userId,
        orderId: record.orderId,
        points: record.points,
        balance: record.balanceAfter,
        tier: record.tier,
        success: true,
      };
    } catch (error) {
      if (error instanceof RpcException) throw error;
      this.logger.error(
        `Failed to record GOLD compensation ${compensationId} for order ${orderId}: ${error}`,
      );
      throw new RpcException({
        code: GrpcStatus.INTERNAL,
        message: 'An error occurred while recording GOLD compensation.',
      });
    }
  }
}
