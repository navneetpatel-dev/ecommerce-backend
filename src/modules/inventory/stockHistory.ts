import { buildPaginationMeta, paginationOffset } from '@core/http/pagination';
import { StockMovement } from '@database/models/stockMovement.model';
import { User } from '@database/models/user.model';

export type MovementViewer = { id: string; vendorId?: string | null };

/** Whose hand a change was, from where the viewer stands. */
function actorKind(actor: { vendorId?: string | null; role?: { name?: string } } | null, vendorId: string | null) {
  if (!actor) return 'SYSTEM';
  if (vendorId && actor.vendorId === vendorId) return 'SELLER';
  return actor.role?.name === 'CUSTOMER' ? 'CUSTOMER' : 'PLATFORM';
}

/**
 * A variant's stock history, newest first. A seller sees their own team's names; who among the
 * customers or the platform's staff acted is shown to the platform only.
 */
export async function stockHistory(variantId: string, page: number, limit: number, viewer: MovementViewer) {
  const { rows, count } = await StockMovement.findAndCountAll({
    where: { variantId },
    include: [{ model: User, as: 'actor', attributes: ['id', 'name', 'vendorId'], include: ['role'], paranoid: false }],
    order: [['createdAt', 'DESC'], ['id', 'DESC']],
    limit,
    offset: paginationOffset(page, limit),
    distinct: true,
    col: 'id',
  });
  const movements = rows.map((row) => {
    const actor = (row as StockMovement & { actor?: User & { role?: { name?: string } } }).actor ?? null;
    const by = actorKind(actor, row.vendorId);
    const named = !viewer.vendorId || by === 'SELLER';
    return {
      id: String(row.id),
      quantityBefore: row.quantityBefore,
      quantityAfter: row.quantityAfter,
      change: row.quantityAfter - row.quantityBefore,
      reason: row.reason,
      referenceType: row.referenceType,
      referenceId: row.referenceId,
      by,
      actorName: named ? (actor?.name ?? null) : null,
      createdAt: row.createdAt as Date,
    };
  });
  return { movements, pagination: buildPaginationMeta(count, page, limit) };
}
