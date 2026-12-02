import { NotFoundError } from '@core/errors/NotFoundError';
import { sequelize } from '@database/models';
import { ShippingRate } from '@database/models/shippingRate.model';
import { logAudit } from '@modules/audit/audit.service';
import type { CreateRateRequest, UpdateRateRequest } from './shipping.dto';
import { assertShippingWeightBand, validShippingWeightBand } from './shippingRateBand';

export const adminShippingRates = {
  async listAdminRates() {
    const rates = await ShippingRate.findAll({ order: [['createdAt', 'DESC']] });
    return rates.map((rate) => ({
      ...rate.get({ plain: true }),
      invalidWeightBand: !validShippingWeightBand(rate.minWeightGrams, rate.maxWeightGrams),
    }));
  },

  async createRate(dto: CreateRateRequest, actorId: string) {
    assertShippingWeightBand(dto.minWeightGrams ?? 0, dto.maxWeightGrams);
    const rate = await ShippingRate.create({
      zoneId: dto.zoneId,
      method: dto.method,
      minWeightGrams: dto.minWeightGrams ?? 0,
      maxWeightGrams: dto.maxWeightGrams,
      price: dto.price,
      estimatedDays: dto.estimatedDays,
      freeShippingThreshold: dto.freeShippingThreshold ?? null,
      vendorId: dto.vendorId ?? null,
      createdBy: actorId,
      updatedBy: null,
      deletedBy: null,
    });

    await logAudit({
      actorId,
      action: 'SHIPPING_RATE_CREATED',
      entityType: 'ShippingRate',
      entityId: rate.id,
      metadata: { zoneId: dto.zoneId, method: dto.method, price: dto.price },
    });

    return rate;
  },

  async updateRate(id: string, dto: UpdateRateRequest, actorId: string) {
    return sequelize.transaction(async (transaction) => {
      const rate = await ShippingRate.findByPk(id, { transaction, lock: transaction.LOCK.UPDATE });
      if (!rate) throw new NotFoundError('ShippingRate');
      assertShippingWeightBand(dto.minWeightGrams ?? rate.minWeightGrams ?? 0, dto.maxWeightGrams ?? rate.maxWeightGrams);

      await rate.update({
        ...(dto.zoneId !== undefined ? { zoneId: dto.zoneId } : {}),
        ...(dto.method !== undefined ? { method: dto.method } : {}),
        ...(dto.minWeightGrams !== undefined ? { minWeightGrams: dto.minWeightGrams } : {}),
        ...(dto.maxWeightGrams !== undefined ? { maxWeightGrams: dto.maxWeightGrams } : {}),
        ...(dto.price !== undefined ? { price: dto.price } : {}),
        ...(dto.estimatedDays !== undefined ? { estimatedDays: dto.estimatedDays } : {}),
        ...(dto.freeShippingThreshold !== undefined ? { freeShippingThreshold: dto.freeShippingThreshold } : {}),
        ...(dto.vendorId !== undefined ? { vendorId: dto.vendorId } : {}),
        updatedBy: actorId,
      }, { transaction });

      await logAudit({
        actorId,
        action: 'SHIPPING_RATE_UPDATED',
        entityType: 'ShippingRate',
        entityId: id,
        metadata: { patch: dto },
        transaction,
      });

      return rate;
    });
  },

  async deleteRate(id: string, actorId: string) {
    const rate = await ShippingRate.findByPk(id);
    if (!rate) throw new NotFoundError('ShippingRate');

    await rate.destroy();

    await logAudit({
      actorId,
      action: 'SHIPPING_RATE_DELETED',
      entityType: 'ShippingRate',
      entityId: id,
    });
  },
};
