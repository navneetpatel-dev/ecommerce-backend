import type { Transaction } from 'sequelize';
import type { StockMovementReason } from '@core/constants/stock';
import { ProductVariant } from '@database/models/productVariant.model';
import { StockMovement } from '@database/models/stockMovement.model';
import { logAudit } from '@modules/audit/audit.service';

/** Why stock changed, kept with the change. `actorId` is null when the system did it. */
export type StockCause = {
  reason: StockMovementReason;
  actorId: string | null;
  referenceType?: 'Order' | 'SubOrder' | 'ReturnRequest';
  referenceId?: string;
};

export type StockedVariant = { id: string; productId: string; vendorId?: string | null };

/** Writes one line of stock history inside the transaction that changed the stock. */
export async function recordStockMovement(
  variant: StockedVariant,
  before: number,
  after: number,
  cause: StockCause,
  transaction: Transaction,
): Promise<void> {
  if (before === after) return;
  await StockMovement.create(
    {
      variantId: variant.id,
      productId: variant.productId,
      vendorId: variant.vendorId ?? null,
      quantityBefore: before,
      quantityAfter: after,
      reason: cause.reason,
      referenceType: cause.referenceType ?? null,
      referenceId: cause.referenceId ?? null,
      actorId: cause.actorId,
    },
    { transaction },
  );
}

type ChangedRow = StockedVariant & { stock: number };

const isChangedRow = (value: unknown): value is ChangedRow =>
  typeof value === 'object' && value !== null && 'stock' in value && 'productId' in value;

/**
 * Adds to (or takes from) a variant's stock and records it. The one way stock moves for orders,
 * cancellations and returns. Returns the variant as it is now, or null when there is none.
 */
export async function changeStock(
  variantId: string,
  delta: number,
  cause: StockCause,
  transaction: Transaction,
): Promise<ChangedRow | null> {
  const result = await ProductVariant.increment('stock', { by: delta, where: { id: variantId }, transaction });
  // The updated row, wherever the dialect nests it.
  const row = ([result] as unknown[]).flat(4).find(isChangedRow);
  if (!row) return null;
  const after = Number(row.stock);
  await recordStockMovement({ id: variantId, productId: row.productId, vendorId: row.vendorId }, after - delta, after, cause, transaction);
  return row;
}

/** A figure a person typed also shows on the audit page. */
export async function auditStockEdit(
  actorId: string,
  variant: StockedVariant & { sku: string },
  before: number,
  after: number,
  transaction: Transaction,
): Promise<void> {
  if (before === after) return;
  await logAudit({
    actorId,
    action: 'STOCK_UPDATED',
    entityType: 'ProductVariant',
    entityId: variant.id,
    metadata: { sku: variant.sku, productId: variant.productId, vendorId: variant.vendorId ?? null, before, after },
    transaction,
  });
}
