import { BaseRepository } from '@core/repository/BaseRepository';
import { Order } from '@database/models/order.model';
import { Op } from 'sequelize';
import { sequelize } from '@database/models';
import { ORDER_VENDOR_ATTRIBUTES } from './orderPublicAttributes';

export class OrdersRepository extends BaseRepository<Order> {
  constructor() {
    super(Order);
  }

  async findWithFilters(filters: {
    userId?: string;
    status?: string;
    search?: string;
    limit: number;
    offset: number;
  }) {
    const where: Record<string | symbol, unknown> = {};

    if (filters.userId) {
      where.userId = filters.userId;
    }

    if (filters.status) {
      where.status = filters.status;
    }

    if (filters.search?.trim()) {
      const clean = filters.search.trim().replace(/^#/, '');
      const q = `%${clean}%`;
      where[Op.and] = [
        // EXISTS on users, not the "user" join: with a limit and the sub-orders
        // include, Order is read in a subquery that does not have that join.
        sequelize.literal(
          `("Order"."id"::text ILIKE ${sequelize.escape(q)} OR EXISTS (SELECT 1 FROM users u WHERE u.id = "Order"."userId" AND (u.name ILIKE ${sequelize.escape(q)} OR u.email ILIKE ${sequelize.escape(q)})))`,
        ),
      ];
    }

    return this.model.findAndCountAll({
      where,
      limit: filters.limit,
      offset: filters.offset,
      distinct: true,
      col: 'id',
      include: [
        {
          association: 'user',
          attributes: ['id', 'name', 'email'],
        },
        {
          association: 'shippingAddress',
        },
        {
          association: 'subOrders',
          include: ['items', { association: 'vendor', attributes: ORDER_VENDOR_ATTRIBUTES }, 'shipment'],
        },
      ],
      order: [['createdAt', 'DESC'], ['id', 'DESC']],
    });
  }

  /** Lean list query for order tables. Omits deep subOrders graph and shipping address. */
  async findSummaryWithFilters(filters: {
    userId?: string;
    status?: string;
    paymentStatus?: string;
    paymentMethod?: string;
    createdFrom?: Date;
    createdTo?: Date;
    search?: string;
    limit: number;
    offset: number;
  }) {
    const where: Record<string | symbol, unknown> = {};

    if (filters.userId) {
      where.userId = filters.userId;
    }

    if (filters.status) {
      where.status = filters.status;
    }

    if (filters.paymentStatus) {
      where.paymentStatus = filters.paymentStatus;
    }

    if (filters.paymentMethod) {
      where.paymentMethod = filters.paymentMethod;
    }

    if (filters.createdFrom || filters.createdTo) {
      const createdAt: Record<symbol, Date> = {};
      if (filters.createdFrom) createdAt[Op.gte] = filters.createdFrom;
      if (filters.createdTo) createdAt[Op.lte] = filters.createdTo;
      where.createdAt = createdAt;
    }

    if (filters.search?.trim()) {
      const clean = filters.search.trim().replace(/^#/, '');
      const q = `%${clean}%`;
      where[Op.and] = [
        sequelize.literal(
          `("Order"."id"::text ILIKE ${sequelize.escape(q)} OR EXISTS (SELECT 1 FROM users u WHERE u.id = "Order"."userId" AND (u.name ILIKE ${sequelize.escape(q)} OR u.email ILIKE ${sequelize.escape(q)})))`,
        ),
      ];
    }

    return this.model.findAndCountAll({
      where,
      limit: filters.limit,
      offset: filters.offset,
      distinct: true,
      col: 'id',
      include: [
        {
          association: 'user',
          attributes: ['id', 'name', 'email'],
        },
        {
          association: 'subOrders',
          attributes: ['id', 'status', 'taxableAmount', 'taxAmount', 'shippingCost', 'shippingDiscountAmount'],
          include: [
            {
              association: 'items',
              attributes: ['id', 'productName'],
            },
          ],
        },
      ],
      order: [['createdAt', 'DESC'], ['id', 'DESC']],
    });
  }
}

export const ordersRepository = new OrdersRepository();
