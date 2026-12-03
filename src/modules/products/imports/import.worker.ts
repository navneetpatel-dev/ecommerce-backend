import { QueryTypes, UniqueConstraintError } from 'sequelize';
import { sequelize } from '@database/models';
import { requestContextStorage } from '@core/context/requestContext';
import { logger } from '@core/logger';
import { withProductSlugRetry } from '../productNames';
import { notifyListed } from '../productChangeAudit';
import { writeImportGroup } from './import.writer';
import { saveImport } from './import.store';
import { importFailure } from './import.validation';
import type { ImportSession } from './import.types';

/** SKIP LOCKED allows HTTP and worker processes to drain the same durable queue safely. */
export async function processImportStep(): Promise<boolean> {
  return sequelize.transaction(async (t) => {
    const [session] = await sequelize.query<ImportSession>(
      `SELECT * FROM product_import_sessions WHERE status IN ('QUEUED','RUNNING') ORDER BY "updatedAt", id LIMIT 1 FOR UPDATE SKIP LOCKED`,
      { type: QueryTypes.SELECT, transaction: t },
    );
    if (!session) return false;
    const group = session.data.groups.find((g) => g.status === 'PENDING');
    if (!group) {
      session.status = 'COMPLETED';
      await saveImport(session, t);
      return true;
    }
    session.status = 'RUNNING';
    try {
      const productId = await requestContextStorage.run({ impersonatedBy: session.data.impersonatedBy }, () =>
        withProductSlugRetry(() => sequelize.transaction({ transaction: t }, (savepoint) => writeImportGroup(session, group, savepoint))),
      );
      group.productId = productId;
      group.status = 'CREATED';
      delete group.error;
      if (session.data.onBehalf || session.data.committedByManagerId)
        t.afterCommit(() => {
          void notifyListed(session.vendorId, productId, group.name);
        });
    } catch (error) {
      group.status = 'FAILED';
      group.error =
        error instanceof UniqueConstraintError
          ? 'A product or SKU already exists. Correct the file, validate, and retry this group.'
          : importFailure(error);
    }
    if (!session.data.groups.some((g) => g.status === 'PENDING')) session.status = 'COMPLETED';
    await saveImport(session, t);
    return true;
  });
}
let draining = false;
export async function drainProductImports() {
  if (draining) return;
  draining = true;
  try {
    for (let i = 0; i < 20 && (await processImportStep()); i++);
  } catch (error) {
    logger.error('Product import worker failed; the durable queue will retry', error);
  } finally {
    draining = false;
  }
}
let timer: ReturnType<typeof setInterval> | undefined;
export function startProductImportWorker() {
  if (timer) return;
  timer = setInterval(() => {
    void drainProductImports();
  }, 2000);
  timer.unref();
  void drainProductImports();
}
export function stopProductImportWorker() {
  if (timer) clearInterval(timer);
  timer = undefined;
}
