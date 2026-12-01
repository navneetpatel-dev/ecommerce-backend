import { assertBankAccountReady } from '@modules/vendors/vendorBankDetails';
import { CommissionLedger } from '@database/models/commissionLedger.model';
import { Payout } from '@database/models/payout.model';
import { SubOrder } from '@database/models/subOrder.model';
import { Shipment } from '@database/models/shipment.model';
import { TdsLedger } from '@database/models/tdsLedger.model';
import { Vendor } from '@database/models/vendor.model';
import { sequelize } from '@database/models';
import { ForbiddenError } from '@core/errors/ForbiddenError';
import { NotFoundError } from '@core/errors/NotFoundError';
import { ValidationError } from '@core/errors/ValidationError';
import { ERROR_MESSAGES } from '@core/constants/errors';
import { COMMISSION_STATUS, PAYOUT_STATUS, ORDER_STATUS, RETURN_STATUS, ROLES } from '@core/constants/statuses';
import { PERMISSIONS } from '@core/permissions/permissionKeys';
import { userHasPermission } from '@middleware/rbac.middleware';
import { buildPaginationMeta, paginationOffset } from '@core/http/pagination';
import { notificationsService } from '@modules/notifications/notifications.service';
import { findSuperAdminUserIds, findVendorOwnerUserId } from '@modules/notifications/orderNotifications';
import { logger } from '@core/logger';
import { Op, type WhereOptions } from 'sequelize';
import { escapeLikePattern } from '@modules/search/search.utils';
import { settingsService } from '@modules/settings/settings.service';
import { fromPaise, roundMoney } from '@modules/pricing/money';
import { payoutRatesFromSettings, vendorPayoutBreakdown } from '@modules/pricing/vendorPayout';
import { tds194oCatchUp } from '@modules/pricing/tds194o';
import { createCommissionInvoiceForPayout } from '@modules/commissions/commissionInvoice.service';
import { logAudit } from '@modules/audit/audit.service';
import type {
  MarkPayoutFailedRequest,
  MarkPayoutPaidRequest,
  PayoutListQuery,
} from './payouts.dto';
import { vendorNetPayoutPaise } from '@modules/pricing/frozenMoneySql';
import { gstPeriodOf } from '@modules/pricing/gstPeriod';
import { subOrdersInReturnWindow, type DeliveredSubOrder } from './returnWindowHold';
import { ledgersDeliveredBeforeCycle, vendorStatesFor } from './payoutVendorStates';
import { undoFailedPayout } from './payoutFailure';
import { notifyPayoutPaid } from '@modules/notifications/events/vendorEvents';
import { toPlain, type PlainRow } from '@core/repository/toPlain';

async function notifyPayoutFailed(params: {
  vendorId: string;
  payoutId: string;
  amount: number;
  reason: string;
  businessName?: string | null;
}) {
  const templateData = {
    amount: params.amount,
    reason: params.reason,
    businessName: params.businessName ?? undefined,
    vendorId: params.vendorId,
  };
  const ownerId = await findVendorOwnerUserId(params.vendorId);
  if (ownerId) {
    void notificationsService.sendPayoutFailed(ownerId, params.payoutId, templateData);
  }
  const adminIds = await findSuperAdminUserIds();
  for (const adminId of adminIds) {
    void notificationsService.sendPayoutFailed(adminId, params.payoutId, templateData);
  }
}

function serializePayout(row: Payout) {
  const plain = toPlain<PlainRow<Payout, { Vendor?: Pick<Vendor, 'businessName' | 'bankDetails'> | null }>>(row);
  const { Vendor: vendorAssoc, ...rest } = plain;
  return {
    ...rest,
    amount: roundMoney(plain.amount),
    // What the amount is made of: sales net − TDS − commission GST + adjustments.
    grossAmount: fromPaise(Number(plain.grossPaise ?? 0)),
    tdsAmount: fromPaise(Number(plain.tdsPaise ?? 0)),
    commissionGstAmount: fromPaise(Number(plain.commissionGstPaise ?? 0)),
    adjustmentAmount: fromPaise(Number(plain.adjustmentPaise ?? 0)),
    vendorName: vendorAssoc?.businessName ?? null,
    bankDetails: vendorAssoc?.bankDetails ?? null,
  };
}

const vendorInclude = {
  model: Vendor,
  attributes: ['id', 'businessName', 'bankDetails'],
};

/** Open returns still in flight — exclude these suborders from payout eligibility. */
const OPEN_PAYOUT_BLOCKING_RETURN_STATUSES = [
  RETURN_STATUS.REQUESTED,
  RETURN_STATUS.APPROVED,
  RETURN_STATUS.PICKUP_SCHEDULED,
  RETURN_STATUS.RECEIVED,
] as const;

function payoutReturnWindowCutoff(defaultReturnWindowDays: number): Date {
  const days = Number.isFinite(defaultReturnWindowDays) && defaultReturnWindowDays > 0 ? defaultReturnWindowDays : 7;
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000);
}

function openReturnNotExistsSql() {
  const statuses = OPEN_PAYOUT_BLOCKING_RETURN_STATUSES.map((status) => `'${status}'`).join(', ');
  return sequelize.literal(
    `NOT EXISTS (SELECT 1 FROM return_requests AS rr WHERE rr."subOrderId" = "SubOrder"."id" AND rr.status IN (${statuses}) AND rr."deletedAt" IS NULL)`,
  );
}

/** Shared SubOrder include for both payout candidate queries — do not duplicate. */
function payoutEligibleSubOrderInclude(windowCutoff: Date) {
  return {
    model: SubOrder,
    attributes: ['id', 'orderId', 'status'],
    required: true,
    where: {
      status: ORDER_STATUS.DELIVERED,
      [Op.and]: [openReturnNotExistsSql()],
    },
    include: [
      {
        model: Shipment,
        as: 'shipment' as const,
        attributes: ['id', 'deliveredAt'],
        required: true,
        where: {
          deliveredAt: { [Op.ne]: null, [Op.lte]: windowCutoff },
        },
      },
    ],
  };
}

/**
 * The amount a failed payout batch is recorded at: what the run would have paid (after
 * TDS, GST on commission and deductions), not the ledgers' gross net. When the breakdown
 * itself is what failed, the gross net is the best figure there is.
 */
function failedPayoutAmountPaise(ledgers: CommissionLedger[], rates: ReturnType<typeof payoutRatesFromSettings>): number {
  try {
    return Math.max(0, vendorPayoutBreakdown(ledgers, rates).payoutPaise);
  } catch {
    return Math.max(
      0,
      ledgers.reduce((sum, ledger) => sum + vendorNetPayoutPaise(ledger), 0),
    );
  }
}

/** Delivered sub-orders (with their delivery time) behind a set of candidate ledgers. */
function deliveredSubOrdersOf(ledgers: CommissionLedger[]): DeliveredSubOrder[] {
  const byId = new Map<string, DeliveredSubOrder>();
  for (const ledger of ledgers) {
    const { SubOrder: subOrder } = ledger as CommissionLedger & {
      SubOrder?: { shipment?: { deliveredAt?: Date | null } };
    };
    const deliveredAt = subOrder?.shipment?.deliveredAt;
    if (deliveredAt) {
      byId.set(ledger.subOrderId, { id: ledger.subOrderId, deliveredAt: new Date(deliveredAt) });
    }
  }
  return [...byId.values()];
}

export class PayoutsService {
  async list(query: PayoutListQuery, requesterVendorId?: string | null) {
    const offset = paginationOffset(query.page, query.limit);
    const where: Record<string | symbol, unknown> = {};
    const effectiveVendorId = requesterVendorId ?? query.vendorId;
    if (effectiveVendorId) where.vendorId = effectiveVendorId;
    if (query.status) where.status = query.status;
    if (query.paymentMethod) where.paymentMethod = query.paymentMethod;
    if (query.from || query.to) {
      where.createdAt = {
        ...(query.from ? { [Op.gte]: query.from } : {}),
        ...(query.to ? { [Op.lte]: query.to } : {}),
      };
    }
    if (query.search) {
      const pattern = `%${escapeLikePattern(query.search)}%`;
      where[Op.or] = [
        { '$Vendor.businessName$': { [Op.iLike]: pattern } },
        { paymentReferenceNumber: { [Op.iLike]: pattern } },
        sequelize.where(sequelize.cast(sequelize.col('Payout.id'), 'text'), {
          [Op.iLike]: pattern,
        }),
      ];
    }
    const { rows, count } = await Payout.findAndCountAll({
      where: where as WhereOptions<Payout>,
      include: [vendorInclude],
      order: [['createdAt', 'DESC']],
      limit: query.limit,
      offset,
      distinct: true,
      col: 'id',
      subQuery: false,
    });
    return {
      payouts: rows.map((row) => serializePayout(row)),
      pagination: buildPaginationMeta(count, query.page, query.limit),
    };
  }

  async listByVendor(
    vendorId: string,
    actor?: { id: string; vendorId?: string | null; role: { name: string }; roleId?: string } | string | null,
  ) {
    if (typeof actor === 'object' && actor) {
      const isAdmin = actor.role?.name === ROLES.SUPER_ADMIN || (await userHasPermission(actor, PERMISSIONS.PAYOUT_MANAGE));
      if (!isAdmin) {
        if (!actor.vendorId || actor.vendorId !== vendorId) {
          throw new ForbiddenError(ERROR_MESSAGES.NOT_YOUR_VENDOR_PAYOUTS);
        }
      }
    } else if (typeof actor === 'string') {
      if (actor !== vendorId) {
        throw new ForbiddenError(ERROR_MESSAGES.NOT_YOUR_VENDOR_PAYOUTS);
      }
    } else if (!actor) {
      throw new ForbiddenError(ERROR_MESSAGES.NOT_YOUR_VENDOR_PAYOUTS);
    }

    const rows = await Payout.findAll({
      where: { vendorId },
      include: [vendorInclude],
      order: [['createdAt', 'DESC']],
    });
    return rows.map((row) => serializePayout(row));
  }
  async process(actorId: string) {
    const settings = await settingsService.getPlatformSettings();
    const windowCutoff = payoutReturnWindowCutoff(Number(settings.defaultReturnWindow ?? 7));
    const subOrderInclude = payoutEligibleSubOrderInclude(windowCutoff);
    const candidates = await CommissionLedger.findAll({
      where: { status: COMMISSION_STATUS.PENDING },
      include: [subOrderInclude],
    });
    // Also hold sales inside their category's return window or delivered after the payout-cycle boundary.
    const held = await subOrdersInReturnWindow(deliveredSubOrdersOf(candidates));
    const ledgers = (await ledgersDeliveredBeforeCycle(candidates, settings.payoutCycle)).filter((ledger) => !held.has(ledger.subOrderId));
    const grouped = new Map<string, { start: Date; end: Date; rows: CommissionLedger[] }>();
    for (const ledger of ledgers) {
      const current = grouped.get(ledger.vendorId) ?? {
        start: ledger.createdAt,
        end: ledger.createdAt,
        rows: [],
      };
      current.start = current.start < ledger.createdAt ? current.start : ledger.createdAt;
      current.end = current.end > ledger.createdAt ? current.end : ledger.createdAt;
      current.rows.push(ledger);
      grouped.set(ledger.vendorId, current);
    }

    const created: Payout[] = [];
    const vendorStates = await vendorStatesFor([...grouped.keys()]);
    for (const [vendorId, group] of grouped) {
      // Commission GST as the vendor's commission invoice charges it (CGST + SGST or IGST).
      const vendorState = vendorStates.get(vendorId);
      const payoutRates = payoutRatesFromSettings(settings, vendorState ?? null);
      try {
        const payout = await sequelize.transaction(async (transaction) => {
          const locked = await CommissionLedger.findAll({
            where: {
              id: { [Op.in]: group.rows.map((row) => row.id) },
              status: COMMISSION_STATUS.PENDING,
            },
            include: [subOrderInclude],
            transaction,
            lock: transaction.LOCK.UPDATE,
          });
          // A concurrent run settled these rows meanwhile: nothing to pay, not a failure.
          if (!locked.length) return null;

          // Net less 194-O TDS on each sale's value, less GST on commission, less vendor-borne
          // cashback cost — the same breakdown the vendor dashboard shows as pending
          // (pricing/vendorPayout).
          const breakdown = vendorPayoutBreakdown(locked, payoutRates);
          // A sole proprietor whose sales this year crossed the 194-O(4) limit: TDS on
          // the earlier exempt sales too (catch-up), taken from this payout.
          const vendorRow = await Vendor.findByPk(vendorId, {
            attributes: ['entityType', 'bankDetails'],
            transaction,
          });
          assertBankAccountReady(vendorRow?.bankDetails);
          const catchUp = await tds194oCatchUp({
            vendorId,
            entityType: vendorRow?.entityType,
            settings,
            batchLedgerIds: locked.map((row) => row.id),
            transaction,
          });
          const balancePaise = breakdown.balancePaise - catchUp.tdsPaise;
          if (balancePaise < 0) {
            // Deductions (cashback cost, returns after payout) exceed what the sales
            // earned: pay nothing and leave every ledger pending, so they net against
            // the vendor's next sales.
            logger.info('Payout carried forward: vendor balance is negative', {
              vendorId,
              balancePaise,
            });
            return null;
          }
          const amountPaise = Math.max(0, balancePaise);
          const tdsRows: Array<{
            orderId: string;
            subOrderId: string;
            commissionLedgerId: string;
            taxableAmountPaise: number;
            ratePercent: number;
            tdsAmountPaise: number;
          }> = [];
          locked.forEach((row, index) => {
            const { tdsBasePaise, tdsRatePercent, tdsPaise } = breakdown.rows[index]!;
            const subOrder = (row as CommissionLedger & { SubOrder?: SubOrder }).SubOrder;
            // A deduction on a sale, or a (negative) reversal for a return after payout.
            if (tdsPaise !== 0 && subOrder?.orderId) {
              tdsRows.push({
                orderId: subOrder.orderId,
                subOrderId: row.subOrderId,
                commissionLedgerId: row.id,
                taxableAmountPaise: tdsBasePaise,
                ratePercent: tdsRatePercent,
                tdsAmountPaise: tdsPaise,
              });
            }
          });

          const amount = fromPaise(amountPaise);
          const payoutRow = await Payout.create(
            {
              vendorId,
              amount,
              grossPaise: breakdown.salesNetPaise,
              tdsPaise: breakdown.tdsPaise + catchUp.tdsPaise,
              commissionGstPaise: breakdown.commissionGstPaise,
              adjustmentPaise: breakdown.adjustmentPaise,
              periodStart: group.start,
              periodEnd: group.end,
              status: PAYOUT_STATUS.PENDING,
              preparedAt: new Date(),
              createdBy: actorId,
            },
            { transaction },
          );

          // The commission on the sales is invoiced; the commission handed back by
          // returns after payout gets its own credit note — never netted into the invoice.
          for (const commissionTaxablePaise of [breakdown.salesCommissionTaxablePaise, breakdown.returnsCommissionTaxablePaise]) {
            await createCommissionInvoiceForPayout(
              {
                vendorId,
                payoutId: payoutRow.id,
                periodStart: group.start,
                periodEnd: group.end,
                commissionTaxablePaise,
                actorId,
              },
              transaction,
            );
          }

          // TDS is deducted now, when the payout credits the vendor: filed in this
          // month (IST), not the month of the last sale in the batch.
          const period = gstPeriodOf(payoutRow.createdAt ?? new Date());
          if (catchUp.tdsPaise !== 0) {
            await TdsLedger.create(
              {
                orderId: null,
                subOrderId: null,
                commissionLedgerId: null,
                vendorId,
                payoutId: payoutRow.id,
                taxableAmountPaise: catchUp.ratePercent > 0 ? Math.round((catchUp.tdsPaise * 100) / catchUp.ratePercent) : 0,
                ratePercent: catchUp.ratePercent,
                tdsAmountPaise: catchUp.tdsPaise,
                section: '194O',
                period,
                createdBy: actorId,
                updatedBy: actorId,
                deletedBy: null,
              },
              { transaction },
            );
          }
          for (const tds of tdsRows) {
            await TdsLedger.create(
              {
                orderId: tds.orderId,
                subOrderId: tds.subOrderId,
                commissionLedgerId: tds.commissionLedgerId,
                vendorId,
                payoutId: payoutRow.id,
                taxableAmountPaise: tds.taxableAmountPaise,
                ratePercent: tds.ratePercent,
                tdsAmountPaise: tds.tdsAmountPaise,
                section: '194O',
                period,
                createdBy: actorId,
                updatedBy: actorId,
                deletedBy: null,
              },
              { transaction },
            );
          }

          await CommissionLedger.update(
            { status: COMMISSION_STATUS.SETTLED, payoutId: payoutRow.id, updatedBy: actorId },
            { where: { id: locked.map((item) => item.id) }, transaction },
          );
          // Each sale keeps the 194-O rate this payout deducted at (the rate in force
          // now), so a later return reverses the TDS at the rate it was taken.
          const saleIdsByRate = new Map<number, string[]>();
          locked.forEach((row, index) => {
            if (row.referenceType) return;
            const rate = breakdown.rows[index]!.tdsRatePercent;
            saleIdsByRate.set(rate, [...(saleIdsByRate.get(rate) ?? []), row.id]);
          });
          for (const [rate, ids] of saleIdsByRate) {
            await CommissionLedger.update({ tdsRatePercent: rate }, { where: { id: ids }, transaction });
          }
          return payoutRow;
        });

        if (!payout) continue;
        created.push(payout);
        const ownerId = await findVendorOwnerUserId(vendorId);
        if (ownerId) {
          void notificationsService.sendPayoutProcessed(ownerId, payout.id, {
            amount: Number(payout.amount),
          });
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'Payout processing failed';
        logger.warn('Payout processing failed for vendor', { vendorId, reason });
        const payablePaise = failedPayoutAmountPaise(group.rows, payoutRates);
        const failed = await Payout.create({
          vendorId,
          amount: fromPaise(payablePaise),
          periodStart: group.start,
          periodEnd: group.end,
          status: PAYOUT_STATUS.FAILED,
          failureReason: reason,
          createdBy: actorId,
        });
        const vendor = await Vendor.findByPk(vendorId, { attributes: ['businessName'] });
        void notifyPayoutFailed({
          vendorId,
          payoutId: failed.id,
          amount: Number(failed.amount),
          reason,
          businessName: vendor?.businessName,
        });
      }
    }

    return created;
  }
  async markPaid(payoutId: string, actorId: string, input: MarkPayoutPaidRequest) {
    const updated = await sequelize.transaction(async (transaction) => {
      const payout = await Payout.findByPk(payoutId, {
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (!payout) throw new NotFoundError('Payout');
      if (payout.status !== PAYOUT_STATUS.PENDING) {
        throw new ValidationError(ERROR_MESSAGES.PAYOUT_INVALID_TRANSITION);
      }

      await payout.update(
        {
          status: PAYOUT_STATUS.PAID,
          paymentMethod: input.paymentMethod,
          paymentReferenceNumber: input.paymentReferenceNumber,
          proofOfPaymentUrl: input.proofOfPaymentUrl ?? null,
          remarks: input.remarks ?? null,
          failureReason: null,
          paidByAdminId: actorId,
          paidAt: input.paidAt ?? new Date(),
          updatedBy: actorId,
        },
        { transaction },
      );
      await logAudit({
        actorId,
        action: 'PAYOUT_MARKED_PAID',
        entityType: 'Payout',
        entityId: payout.id,
        metadata: {
          vendorId: payout.vendorId,
          amount: Number(payout.amount),
          paymentMethod: input.paymentMethod,
          paymentReferenceNumber: input.paymentReferenceNumber,
        },
        transaction,
      });
      return payout;
    });

    void notifyPayoutPaid(updated);
    return serializePayout(updated);
  }

  async markFailed(payoutId: string, actorId: string, input: MarkPayoutFailedRequest) {
    const updated = await sequelize.transaction(async (transaction) => {
      const payout = await Payout.findByPk(payoutId, {
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (!payout) throw new NotFoundError('Payout');
      if (payout.status !== PAYOUT_STATUS.PENDING) {
        throw new ValidationError(ERROR_MESSAGES.PAYOUT_INVALID_TRANSITION);
      }
      await payout.update({ status: PAYOUT_STATUS.FAILED, failureReason: input.reason, updatedBy: actorId }, { transaction });
      const undone = await undoFailedPayout(payout.id, actorId, transaction);
      await logAudit({
        actorId,
        action: 'PAYOUT_MARKED_FAILED',
        entityType: 'Payout',
        entityId: payout.id,
        metadata: { vendorId: payout.vendorId, amount: Number(payout.amount), reason: input.reason, ...undone },
        transaction,
      });
      return payout;
    });

    const vendor = await Vendor.findByPk(updated.vendorId, { attributes: ['businessName'] });
    void notifyPayoutFailed({
      vendorId: updated.vendorId,
      payoutId: updated.id,
      amount: Number(updated.amount),
      reason: input.reason,
      businessName: vendor?.businessName,
    });
    return serializePayout(updated);
  }
  async retry(payoutId: string, actorId: string) {
    return sequelize.transaction(async (transaction) => {
      const payout = await Payout.findByPk(payoutId, {
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (!payout) throw new NotFoundError('Payout');
      if (payout.status !== PAYOUT_STATUS.FAILED) {
        throw new ValidationError(ERROR_MESSAGES.PAYOUT_INVALID_TRANSITION);
      }
      if (!payout.preparedAt) {
        throw new ValidationError(ERROR_MESSAGES.PAYOUT_INVALID_TRANSITION);
      }
      const vendor = await Vendor.findByPk(payout.vendorId, { transaction, lock: transaction.LOCK.SHARE });
      assertBankAccountReady(vendor?.bankDetails);
      const previousFailureReason = payout.failureReason;
      await payout.update({ status: PAYOUT_STATUS.PENDING, failureReason: null, updatedBy: actorId }, { transaction });
      await logAudit({
        actorId,
        action: 'PAYOUT_RETRIED',
        entityType: 'Payout',
        entityId: payout.id,
        metadata: { previousFailureReason },
        transaction,
      });
      return serializePayout(payout);
    });
  }
}

export const payoutsService = new PayoutsService();
