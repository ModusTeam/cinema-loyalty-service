import { PipeTransform } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { z } from 'zod';
import { GrpcStatus } from './grpc-status';

// Validate only gaps at the transport boundary. Preserve proto defaults and all
// other fields for existing service validators, calculations and response rules.
export const userRequestSchema = z.looseObject({ userId: z.guid() });
export const adminAdjustmentSchema = userRequestSchema.extend({
  adminId: z.string().trim().min(1),
  operationId: z
    .string()
    .regex(/^[!-~]{1,128}$/)
    .optional(),
});
export const goldCompensationSchema = userRequestSchema.extend({
  compensationId: z.string().regex(/^[!-~]{1,128}$/),
  orderId: z.guid(),
  adminId: z.string().trim().min(1),
  points: z.number().int().positive(),
  reason: z.string().trim().min(1),
});
export const goldRequestSchema = userRequestSchema.extend({
  orderId: z.guid(),
});
export const discountRequestSchema = userRequestSchema.extend({
  orderAmount: z.number().finite().default(0),
});
export const achievementIdSchema = z.looseObject({ id: z.guid() });
export const adminUsersRequestSchema = z.looseObject({
  tierFilter: z.enum(['', 'BRONZE', 'SILVER', 'GOLD']).optional(),
  userIds: z.array(z.guid()).max(500).optional(),
});

export type AdminUsersRequest = z.infer<typeof adminUsersRequestSchema>;

export class GrpcRequestPipe implements PipeTransform<unknown, unknown> {
  constructor(private readonly schema: z.ZodType) {}

  transform(value: unknown): unknown {
    const parsed = this.schema.safeParse(value);
    if (!parsed.success) {
      throw new RpcException({
        code: GrpcStatus.INVALID_ARGUMENT,
        message:
          'Invalid request fields: ' +
          [
            ...new Set(
              parsed.error.issues.map((issue) => issue.path.join('.')),
            ),
          ].join(', '),
      });
    }
    return parsed.data;
  }
}
