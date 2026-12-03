import { QueryTypes, type Transaction } from 'sequelize';
import { sequelize } from '@database/models';
import { NotFoundError } from '@core/errors/NotFoundError';
import type { ImportActor, ImportSession } from './import.types';
export async function saveImport(session: ImportSession, transaction?: Transaction) {
  await sequelize.query(`UPDATE product_import_sessions SET status=:status, data=CAST(:data AS jsonb), "updatedAt"=NOW() WHERE id=:id`, {
    replacements: { id: session.id, status: session.status, data: JSON.stringify(session.data) },
    transaction,
  });
}
export async function insertImport(session: ImportSession) {
  await sequelize.query(
    `INSERT INTO product_import_sessions (id,"actorId","vendorId",status,data,"createdAt","updatedAt") VALUES (:id,:actorId,:vendorId,:status,CAST(:data AS jsonb),NOW(),NOW())`,
    {
      replacements: { ...session, data: JSON.stringify(session.data) },
    },
  );
}
export async function loadImport(id: string, actor: ImportActor, transaction?: Transaction) {
  const [session] = await sequelize.query<ImportSession>(
    `SELECT * FROM product_import_sessions WHERE id=:id ${transaction ? 'FOR UPDATE' : ''}`,
    { replacements: { id }, type: QueryTypes.SELECT, transaction },
  );
  // A seller can reopen only its own sessions. Product managers can assist across stores.
  if (!session || (!actor.canManage && (session.actorId !== actor.id || session.vendorId !== actor.vendorId)))
    throw new NotFoundError('Import session');
  return session;
}
export async function listImports(actor: ImportActor, targetVendorId?: string) {
  return sequelize.query<Pick<ImportSession, 'id' | 'status' | 'vendorId' | 'createdAt' | 'updatedAt'> & { filename: string }>(
    `SELECT id,status,"vendorId","createdAt","updatedAt",data->'source'->>'filename' AS filename FROM product_import_sessions WHERE ${actor.canManage ? '(CAST(:vendorId AS uuid) IS NULL OR "vendorId"=:vendorId)' : '"actorId"=:actorId AND "vendorId"=:vendorId'} ORDER BY "createdAt" DESC LIMIT 50`,
    { replacements: { actorId: actor.id, vendorId: actor.canManage ? targetVendorId ?? null : actor.vendorId }, type: QueryTypes.SELECT },
  );
}
