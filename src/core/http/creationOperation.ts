import { logger } from '@core/logger';
import { createHmac, randomUUID } from 'node:crypto';
import { QueryTypes, type Transaction } from 'sequelize';
import { sequelize } from '@database/models';
import { env } from '@config/env';
import { AppError, ValidationError } from '@core/errors';
import { z } from 'zod';
export type CreationKind = 'USER' | 'VENDOR' | 'PRODUCT' | 'PRODUCT_IMAGE' | 'PRODUCT_VARIANT' | 'CHECKOUT';
export type CreationReceipt = { operationId: string; resourceId: string; outcome: 'CREATED' | 'RESTORED'; kind: CreationKind };
type OperationRow = {
  key: string;
  requestHash: string;
  resourceId: string | null;
  outcome: 'CREATED' | 'RESTORED' | null;
  expiresAt?: Date;
};
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, canonical(item)]),
    );
  return value;
}
export function creationKey(raw: unknown): string {
  const result = z
    .string()
    .uuid()
    .safeParse(raw ?? randomUUID());
  if (!result.success) throw new ValidationError('Invalid creation operation key');
  return result.data;
}
export async function creationReceipt(actorId: string, kind: CreationKind, key: string): Promise<CreationReceipt | null> {
  const rows = await sequelize.query<OperationRow>(
    'SELECT key,"requestHash","resourceId",outcome,"expiresAt" FROM admin_creation_operations WHERE key=:key AND "actorId"=:actorId AND kind=:kind',
    { replacements: { key, actorId, kind }, type: QueryTypes.SELECT },
  );
  const row = rows[0];
  return row?.resourceId && row.outcome ? { operationId: key, resourceId: row.resourceId, outcome: row.outcome, kind } : null;
}
/** The operation row and resource commit together; a competing insert waits for that decision. */
export async function runCreationOperation<T extends { creation?: { outcome: string } }>(args: {
  actorId: string;
  kind: CreationKind;
  key: string;
  payload: unknown;
  create: (transaction: Transaction) => Promise<T>;
  resourceId: (value: T) => string;
  replay: (receipt: CreationReceipt) => Promise<T>;
}) {
  const requestHash = createHmac('sha256', env.CREATION_OPERATION_HASH_SECRET ?? env.JWT_SECRET)
    .update(JSON.stringify(canonical(args.payload)))
    .digest('hex');
  const result = await sequelize
    .transaction(async (transaction) => {
      await sequelize.query(`SET LOCAL lock_timeout = '10s'`, { transaction });
      const inserted = await sequelize.query<OperationRow>(
        `INSERT INTO admin_creation_operations (key,"actorId",kind,"requestHash","expiresAt") VALUES (:key,:actorId,:kind,:requestHash,NOW() + INTERVAL '24 hours') ON CONFLICT DO NOTHING RETURNING key,"requestHash","resourceId",outcome`,
        { replacements: { key: args.key, actorId: args.actorId, kind: args.kind, requestHash }, type: QueryTypes.SELECT, transaction },
      );
      if (!inserted.length) {
        const rows = await sequelize.query<OperationRow>(
          'SELECT key,"requestHash","resourceId",outcome,"expiresAt" FROM admin_creation_operations WHERE key=:key AND "actorId"=:actorId AND kind=:kind FOR UPDATE',
          { replacements: { key: args.key, actorId: args.actorId, kind: args.kind }, type: QueryTypes.SELECT, transaction },
        );
        const row = rows[0];
        if (row?.expiresAt && new Date(row.expiresAt).getTime() <= Date.now())
          throw new AppError(
            'This replay window has expired. Check the saved creation receipt before starting another operation.',
            409,
            'CREATION_OPERATION_EXPIRED',
            { operationId: args.key, resourceId: row.resourceId, outcome: row.outcome, kind: args.kind },
          );
        const previousHash = env.CREATION_OPERATION_PREVIOUS_HASH_SECRET
          ? createHmac('sha256', env.CREATION_OPERATION_PREVIOUS_HASH_SECRET)
              .update(JSON.stringify(canonical(args.payload)))
              .digest('hex')
          : null;
        if (row?.requestHash !== requestHash && row?.requestHash !== previousHash)
          throw new AppError(
            'This creation operation was already used with different details. Reconcile its result before starting another.',
            409,
            'CREATION_PAYLOAD_CONFLICT',
          );
        if (!row?.resourceId || !row.outcome)
          throw new AppError('Creation is still in progress. Check its status before trying again.', 409, 'CREATION_IN_PROGRESS');
        return { receipt: { operationId: args.key, resourceId: row.resourceId, outcome: row.outcome, kind: args.kind }, value: null };
      }
      const value = await args.create(transaction);
      const resourceId = args.resourceId(value);
      const outcome = value.creation?.outcome === 'RESTORED' ? ('RESTORED' as const) : ('CREATED' as const);
      await sequelize.query(
        'UPDATE admin_creation_operations SET "resourceId"=:resourceId,outcome=:outcome WHERE key=:key AND "actorId"=:actorId AND kind=:kind',
        { replacements: { key: args.key, actorId: args.actorId, kind: args.kind, resourceId, outcome }, transaction },
      );
      return { receipt: { operationId: args.key, resourceId, outcome, kind: args.kind }, value };
    })
    .catch((error: unknown) => {
      const code = (error as { original?: { code?: string } })?.original?.code;
      if (['55P03', '40P01', '40001'].includes(code ?? ''))
        throw new AppError('Creation is busy. Recheck this operation before retrying.', 409, 'CREATION_IN_PROGRESS');
      throw error;
    });
  logger.info('Creation operation completed', {
    kind: args.kind,
    actorId: args.actorId,
    resourceId: result.receipt.resourceId,
    operationId: args.key,
    outcome: result.receipt.outcome,
    replayed: !result.value,
  });
  let value = result.value;
  if (!value) {
    try {
      value = await args.replay(result.receipt);
    } catch {
      throw new AppError('Creation completed. Open its details to continue.', 503, 'CREATION_COMPLETED', result.receipt);
    }
  }
  return { ...value, creation: { ...value.creation, ...result.receipt } };
}

/** Persist a resource ID in the same transaction that creates it. */
export async function runResourceCreation(args: {
  actorId: string;
  kind: CreationKind;
  key: string;
  payload: unknown;
  create: (transaction: Transaction) => Promise<string>;
}): Promise<string> {
  const result = await runCreationOperation({
    ...args,
    create: async (t) => ({ id: await args.create(t), creation: { outcome: 'CREATED' } }),
    resourceId: ({ id }) => id,
    replay: async ({ resourceId, outcome }) => ({ id: resourceId, creation: { outcome } }),
  });
  return result.id;
}
