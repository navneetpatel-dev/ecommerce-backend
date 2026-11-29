import type { Transaction } from 'sequelize';
import { notifyBackInStock } from './backInStock';
import { changeStock, type StockCause } from './stockLedger';

/**
 * Gives units back to a variant (a cancelled, unpaid or returned part). Every path that does so
 * goes through here, so that shoppers waiting for the variant hear when it comes back; they are
 * told only after the transaction commits.
 */
export async function restoreStock(variantId: string, quantity: number, cause: StockCause, transaction: Transaction): Promise<void> {
  const row = await changeStock(variantId, quantity, cause, transaction);
  if (!row) return;
  const stock = Number(row.stock);
  if (stock > 0 && stock - quantity <= 0) {
    transaction.afterCommit(() => {
      void notifyBackInStock(row.productId, variantId);
    });
  }
}
