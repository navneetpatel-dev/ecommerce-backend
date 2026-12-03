import { Op, type Order, type WhereOptions } from 'sequelize';
import { sequelize, ShippingRate, ShippingZone, Vendor } from '@database/models';
import { buildPaginationMeta, paginationOffset } from '@core/http/pagination';
import { escapeLikePattern } from '@modules/search/search.utils';
import { validShippingWeightBand } from './shippingRateBand';
import type { ShippingRatesPageQuery } from './shippingAdminListQuery';

const sortOptions: Record<NonNullable<ShippingRatesPageQuery['sort']>, [string, string]> = {
  newest: ['createdAt', 'DESC'],
  price: ['price', 'ASC'],
  priceDesc: ['price', 'DESC'],
  days: ['estimatedDays', 'ASC'],
  weight: ['minWeightGrams', 'ASC'],
};

function whereRates(query: ShippingRatesPageQuery): WhereOptions {
  const minWeight = sequelize.fn('coalesce', sequelize.col('ShippingRate.minWeightGrams'), 0);
  const maxWeight = sequelize.col('ShippingRate.maxWeightGrams');
  const validBand = {
    [Op.and]: [
      sequelize.where(minWeight, { [Op.gte]: 0 }),
      sequelize.where(maxWeight, { [Op.gt]: 0 }),
      sequelize.where(minWeight, { [Op.lte]: maxWeight }),
    ],
  };
  const filters: WhereOptions[] = [];
  if (query.zoneId) filters.push({ zoneId: query.zoneId });
  if (query.method) filters.push({ method: query.method });
  if (query.vendorId) filters.push({ vendorId: query.vendorId });
  if (query.scope) filters.push(query.scope === 'platform' ? { vendorId: null } : { vendorId: { [Op.ne]: null } });
  if (query.weight !== undefined) {
    filters.push(validBand, sequelize.where(minWeight, { [Op.lte]: query.weight }), { maxWeightGrams: { [Op.gte]: query.weight } });
  }
  if (query.minPrice !== undefined) filters.push({ price: { [Op.gte]: query.minPrice } });
  if (query.maxPrice !== undefined) filters.push({ price: { [Op.lte]: query.maxPrice } });
  if (query.maxDays !== undefined) filters.push({ estimatedDays: { [Op.lte]: query.maxDays } });
  if (query.freeShipping) {
    filters.push(query.freeShipping === 'configured' ? { freeShippingThreshold: { [Op.ne]: null } } : { freeShippingThreshold: null });
  }
  if (query.band) filters.push(query.band === 'valid' ? validBand : { [Op.not]: validBand });
  if (query.search) {
    const search = query.search;
    const pattern = `%${escapeLikePattern(search)}%`;
    const value = search.replace(/[₹,\s]/g, '');
    filters.push({ [Op.or]: [
      { '$zone.name$': { [Op.iLike]: pattern } },
      { '$vendor.businessName$': { [Op.iLike]: pattern } },
      ...['id', 'zoneId', 'vendorId', 'method'].map((field) =>
        sequelize.where(sequelize.cast(sequelize.col(`ShippingRate.${field}`), 'text'), { [Op.iLike]: pattern }),
      ),
      ...(value ? ['price', 'minWeightGrams', 'maxWeightGrams', 'estimatedDays', 'freeShippingThreshold'].map((field) =>
        sequelize.where(sequelize.cast(sequelize.col(`ShippingRate.${field}`), 'text'), { [Op.iLike]: `%${escapeLikePattern(value)}%` }),
      ) : []),
      ...('all vendors (default)'.includes(search.toLowerCase()) ? [{ vendorId: null }] : []),
    ] });
  }
  return { [Op.and]: filters };
}

export async function listAdminRatesPage(query: ShippingRatesPageQuery) {
  const order: Order = [sortOptions[query.sort ?? 'newest'], ['id', 'ASC']];
  const where = whereRates(query);
  const include = [
    { model: ShippingZone, as: 'zone', attributes: ['id', 'name'] },
    { model: Vendor, as: 'vendor', attributes: ['id', 'businessName'] },
  ];
  const [rows, count] = await Promise.all([
    ShippingRate.findAll({
      where, include, order, limit: query.limit, offset: paginationOffset(query.page, query.limit),
    }),
    ShippingRate.count({ where, include: query.search ? include : undefined }),
  ]);
  return {
    rows: rows.map((rate) => {
      const { zone, vendor, ...data } = rate.get({ plain: true }) as ShippingRate & {
        zone?: Pick<ShippingZone, 'name'> | null;
        vendor?: Pick<Vendor, 'businessName'> | null;
      };
      return {
        ...data,
        zoneName: zone?.name ?? data.zoneId,
        vendorName: vendor?.businessName ?? data.vendorId,
        invalidWeightBand: !validShippingWeightBand(data.minWeightGrams, data.maxWeightGrams),
      };
    }),
    pagination: buildPaginationMeta(count, query.page, query.limit),
  };
}
