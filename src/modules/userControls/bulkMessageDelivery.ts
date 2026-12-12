import { createHash } from 'node:crypto';
import { QueryTypes, type Transaction } from 'sequelize';
import { sequelize } from '@database/models';
import { AppError } from '@core/errors/AppError';
import type { AdminMessageRequest } from './adminMessage';

type Target = { entityType: 'User' | 'Vendor'; entityId: string };

export async function deliverBulkMessage(
  actorId: string,
  operationId: string,
  target: Target,
  input: AdminMessageRequest,
  send: (transaction: Transaction) => Promise<void>,
): Promise<void> {
  const requestHash = createHash('sha256')
    .update(JSON.stringify([input.subject, input.message, [...new Set(input.channels)].sort()]))
    .digest('hex');
  const replacements = { actorId, operationId, ...target, requestHash };
  await sequelize.transaction(async (transaction) => {
    const claimed = await sequelize.query(
      `INSERT INTO admin_bulk_message_deliveries ("actorId","operationId","entityType","entityId","requestHash")
       VALUES (:actorId,:operationId,:entityType,:entityId,:requestHash)
       ON CONFLICT DO NOTHING RETURNING "operationId"`,
      { replacements, transaction, type: QueryTypes.SELECT },
    );
    if (claimed.length) {
      await send(transaction);
      return;
    }
    const [previous] = await sequelize.query<{ requestHash: string }>(
      `SELECT "requestHash" FROM admin_bulk_message_deliveries
       WHERE "actorId"=:actorId AND "operationId"=:operationId AND "entityType"=:entityType AND "entityId"=:entityId`,
      { replacements, transaction, type: QueryTypes.SELECT },
    );
    if (previous?.requestHash !== requestHash) {
      throw new AppError('This message attempt was already used with different details', 409, 'MESSAGE_OPERATION_CONFLICT');
    }
  });
}
