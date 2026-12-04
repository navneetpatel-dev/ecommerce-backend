import { Op, type Includeable, type WhereOptions } from 'sequelize';
import { sequelize, Shipment, SubOrder, Order, OrderItem, Address, User, Vendor } from '@database/models';
import { buildPaginationMeta, paginationOffset } from '@core/http/pagination';
import { NotFoundError } from '@core/errors/NotFoundError';
import { escapeLikePattern } from '@modules/search/search.utils';
import type { RedeliveryQueueQuery, RtoQueueQuery } from './shippingAdminListQuery';

const RTO_STATUSES = ['RTO_INITIATED', 'RTO_DELIVERED'];
export const REDELIVERY_STATUSES = ['FAILED', 'IN_TRANSIT'];

function queueIncludes(details: boolean): Includeable[] {
  return [{
    model: SubOrder,
    as: 'subOrder',
    attributes: details ? undefined : ['id', 'vendorId'],
    include: [
      { model: Vendor, as: 'vendor', attributes: ['id', 'businessName'] },
      {
        model: Order,
        as: 'order',
        attributes: details ? undefined : ['id'],
        include: [
          { model: Address, as: 'shippingAddress', attributes: details ? undefined : ['state', 'pincode'] },
          { model: User, as: 'user', attributes: details ? ['id', 'name', 'email', 'phone'] : ['id', 'name'] },
        ],
      },
      // Load line items separately so a multi-item shipment occupies one page row.
      ...(details ? [{ model: OrderItem, as: 'items', separate: true }] : []),
    ],
  }];
}

function commonWhere(query: RedeliveryQueueQuery | RtoQueueQuery): WhereOptions[] {
  const filters: WhereOptions[] = [];
  if (query.vendorId) filters.push({ '$subOrder.vendorId$': query.vendorId });
  if (query.carrier) filters.push({ carrier: { [Op.iLike]: escapeLikePattern(query.carrier) } });
  if (query.minAttempts !== undefined) {
    filters.push({ failedAttemptCount: { [Op.gte]: query.minAttempts } });
  }
  if (query.search) {
    const pattern = `%${escapeLikePattern(query.search)}%`;
    filters.push({ [Op.or]: [
      { trackingNumber: { [Op.iLike]: pattern } },
      { carrier: { [Op.iLike]: pattern } },
      { failureReason: { [Op.iLike]: pattern } },
      { preferredRedeliverySlot: { [Op.iLike]: pattern } },
      { '$subOrder.vendor.businessName$': { [Op.iLike]: pattern } },
      { '$subOrder.order.user.name$': { [Op.iLike]: pattern } },
      { '$subOrder.order.shippingAddress.state$': { [Op.iLike]: pattern } },
      { '$subOrder.order.shippingAddress.pincode$': { [Op.iLike]: pattern } },
      ...['Shipment.id', 'subOrder.id', 'subOrder->order.id'].map((field) =>
        sequelize.where(sequelize.cast(sequelize.col(field), 'text'), { [Op.iLike]: pattern }),
      ),
    ] });
  }
  return filters;
}

async function findShipments(
  query: RedeliveryQueueQuery | RtoQueueQuery,
  filters: WhereOptions[],
  rto: boolean,
) {
  const details = rto && !('summary' in query && query.summary === '1');
  const timestamp = rto ? 'lastFailedAttemptAt' : 'updatedAt';
  const direction = (query.sort ?? (rto ? 'newest' : 'oldest')) === 'oldest'
    ? 'ASC NULLS LAST' : 'DESC NULLS LAST';
  const order: [string, string][] = query.sort === 'attempts' ? [['failedAttemptCount', 'DESC']] : [];
  order.push([timestamp, direction], ['id', 'ASC']);
  const where = { [Op.and]: [...filters, ...commonWhere(query)] };
  const needsJoins = query.search || query.vendorId || ('cod' in query && query.cod);
  const [rows, count] = await Promise.all([
    Shipment.findAll({
      attributes: details ? undefined : [
        'id', 'trackingNumber', 'carrier', 'preferredRedeliverySlot', 'status',
        'failedAttemptCount', 'failureReason', 'lastFailedAttemptAt',
      ],
      where, include: queueIncludes(details), order,
      limit: query.limit, offset: paginationOffset(query.page, query.limit), subQuery: false,
    }),
    Shipment.count({ where, include: needsJoins ? queueIncludes(false) : undefined }),
  ]);
  return { rows, pagination: buildPaginationMeta(count, query.page, query.limit) };
}

export function countPendingRtoShipments() {
  return Shipment.count({ where: { status: 'RTO_INITIATED' } });
}

export async function rtoQueue(query: RtoQueueQuery) {
  const filters: WhereOptions[] = [{ status: query.status ?? { [Op.in]: RTO_STATUSES } }];
  if (query.from) filters.push({ lastFailedAttemptAt: { [Op.gte]: new Date(`${query.from}T00:00:00+05:30`) } });
  if (query.to) {
    const nextMidnight = new Date(`${query.to}T00:00:00+05:30`).getTime() + 86_400_000;
    filters.push({ lastFailedAttemptAt: { [Op.lt]: new Date(nextMidnight) } });
  }
  if (query.cod) {
    filters.push({ '$subOrder.order.paymentMethod$': query.cod === 'COD' ? 'COD' : { [Op.ne]: 'COD' } });
  }
  const [results, pendingCount] = await Promise.all([
    findShipments(query, filters, true),
    query.excludePendingCount ? Promise.resolve(undefined) : countPendingRtoShipments(),
  ]);
  return { ...results, pendingCount };
}

export function pendingRedeliveries(query: RedeliveryQueueQuery) {
  const filters: WhereOptions[] = [
    { status: query.status ?? { [Op.in]: REDELIVERY_STATUSES } },
    { preferredRedeliverySlot: { [Op.ne]: null }, redeliveryConfirmedAt: null },
  ];
  if (query.window) {
    filters.push({ preferredRedeliverySlot: { [Op.iLike]: `% ${query.window.toLowerCase()} (%` } });
  }
  if (query.from || query.to) {
    const slotDate = sequelize.fn('split_part', sequelize.col('preferredRedeliverySlot'), ',', 1);
    filters.push(sequelize.where(slotDate, {
      [Op.regexp]: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$',
      ...(query.from ? { [Op.gte]: query.from } : {}),
      ...(query.to ? { [Op.lte]: query.to } : {}),
    }));
  }
  return findShipments(query, filters, false);
}

export async function rtoDetail(id: string) {
  const shipment = await Shipment.findOne({
    where: { id, status: { [Op.in]: RTO_STATUSES } },
    include: queueIncludes(true),
  });
  if (!shipment) throw new NotFoundError('Shipment');
  return shipment;
}
