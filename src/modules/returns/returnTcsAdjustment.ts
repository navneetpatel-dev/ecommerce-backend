import type { Transaction } from 'sequelize';
import { Address } from '@database/models/address.model';
import { DebitNote } from '@database/models/debitNote.model';
import { Order } from '@database/models/order.model';
import { TcsLedger } from '@database/models/tcsLedger.model';
import { Vendor } from '@database/models/vendor.model';
import { gstPeriodOf } from '@modules/pricing/gstPeriod';
import { isIntraStateSupply } from '@modules/pricing/gstPlaceOfSupply';
import { splitTaxAmount } from '@modules/pricing/pricing.engine';
import { settingsService } from '@modules/settings/settings.service';

export async function persistTcsReturnAdjustmentLedger(
  params: {
    refundTcsPaise: number;
    refundMerchandisePaise: number;
    itemIgst: number;
    subOrderIgst: number;
    orderId: string;
    subOrderId: string;
    vendorId: string;
    originalTcs: {
      ratePercent?: number | null;
      vendorGstin?: string | null;
      placeOfSupplyState?: string | null;
    } | null;
    vendor: { gstNumber?: string | null; state?: string | null } | null;
    fallbackRatePercent: number;
    returnRequestId: string;
    actorId: string | null;
    issuedAt: Date;
    /**
     * The supply was inter-state (vendor and place of supply in different states), as
     * the collection being reversed was split. When omitted, read from the line's GST.
     */
    interState?: boolean;
  },
  transaction: Transaction,
) {
  const useIgst =
    params.interState ??
    (Number(params.itemIgst ?? 0) > 0 || Number(params.subOrderIgst ?? 0) > 0);
  const { cgst: tcsCgstPaise, sgst: tcsSgstPaise, igst: tcsIgstPaise } = splitTaxAmount(
    params.refundTcsPaise,
    !useIgst,
  );
  const placeOfSupplyState =
    params.originalTcs?.placeOfSupplyState ?? params.vendor?.state ?? null;
  return TcsLedger.create(
    {
      orderId: params.orderId,
      subOrderId: params.subOrderId,
      vendorId: params.vendorId,
      taxableAmountPaise: -Math.abs(params.refundMerchandisePaise),
      ratePercent: Number(params.originalTcs?.ratePercent ?? params.fallbackRatePercent ?? 0),
      tcsAmountPaise: -params.refundTcsPaise,
      tcsCgstPaise: -tcsCgstPaise,
      tcsSgstPaise: -tcsSgstPaise,
      tcsIgstPaise: -tcsIgstPaise,
      period: gstPeriodOf(params.issuedAt),
      section: '52',
      entryType: 'RETURN_ADJUSTMENT',
      vendorGstin: params.originalTcs?.vendorGstin ?? params.vendor?.gstNumber ?? null,
      placeOfSupplyState,
      returnRequestId: params.returnRequestId,
      createdBy: params.actorId,
      updatedBy: params.actorId,
      deletedBy: null,
    },
    { transaction },
  );
}

/**
 * Reverse the TCS on a returned line (GSTR-8 return adjustment) when its vendor credit
 * note is issued, dated like the note: the reversal belongs to the period the supply
 * was reduced in, not the day the return was approved. The amount is the TCS frozen on
 * the return's debit note at approval; the split follows the collection it reverses
 * (IGST when the supply was inter-state). Idempotent per return.
 */
export async function recordTcsReturnAdjustmentForCreditNote(
  input: {
    returnRequestId: string;
    orderId: string;
    subOrderId: string;
    vendorId: string;
    refundMerchandisePaise: number;
    actorId: string | null;
    issuedAt: Date;
  },
  t: Transaction,
): Promise<void> {
  const debit = await DebitNote.findOne({
    where: { returnRequestId: input.returnRequestId },
    transaction: t,
  });
  const refundTcsPaise = Number(debit?.tcsPaise ?? 0);
  if (refundTcsPaise <= 0) return;
  const existing = await TcsLedger.findOne({
    where: { returnRequestId: input.returnRequestId, entryType: 'RETURN_ADJUSTMENT' },
    transaction: t,
  });
  if (existing) return;
  const [vendor, originalTcs, settings] = await Promise.all([
    Vendor.findByPk(input.vendorId, { attributes: ['gstNumber', 'state'], transaction: t }),
    TcsLedger.findOne({
      where: { subOrderId: input.subOrderId, vendorId: input.vendorId, entryType: 'COLLECTION' },
      transaction: t,
      order: [['createdAt', 'ASC']],
    }),
    settingsService.getPlatformSettings(),
  ]);
  let interState: boolean;
  if (originalTcs) {
    interState = Number(originalTcs.tcsIgstPaise ?? 0) !== 0;
  } else {
    const order = await Order.findByPk(input.orderId, {
      attributes: ['shippingAddressId'],
      transaction: t,
    });
    const address = order?.shippingAddressId
      ? await Address.findByPk(order.shippingAddressId, { attributes: ['state'], transaction: t })
      : null;
    interState = !isIntraStateSupply(vendor?.state ?? null, address?.state ?? vendor?.state ?? null);
  }
  await persistTcsReturnAdjustmentLedger(
    {
      refundTcsPaise,
      refundMerchandisePaise: input.refundMerchandisePaise,
      itemIgst: 0,
      subOrderIgst: 0,
      interState,
      orderId: input.orderId,
      subOrderId: input.subOrderId,
      vendorId: input.vendorId,
      originalTcs,
      vendor,
      fallbackRatePercent: Number(settings.tcsRatePercent ?? 0),
      returnRequestId: input.returnRequestId,
      actorId: input.actorId,
      issuedAt: input.issuedAt,
    },
    t,
  );
}
