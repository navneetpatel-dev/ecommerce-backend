import { escapeLikePattern } from '@modules/search/search.utils';
import { Op, type Transaction } from 'sequelize';
import { sequelize } from '@database/models';
import { CashbackOffer } from '@database/models/cashbackOffer.model';
import { Category } from '@database/models/category.model';
import { expandCategories } from '@core/catalog/categoryTree';
import { NotFoundError } from '@core/errors/NotFoundError';
import { ValidationError } from '@core/errors/ValidationError';
import { ERROR_MESSAGES } from '@core/constants/errors';
import { buildPaginationMeta, paginationOffset } from '@core/http/pagination';
import { logAudit } from '@modules/audit/audit.service';
import { roundMoney } from '@modules/pricing/money';
import { istStartOfDay } from '@modules/pricing/istCalendar';
import type { LiveCashbackOffer } from './cashbackOfferEngine';
import type {
  CashbackOfferListQuery,
  CreateCashbackOfferRequest,
  UpdateCashbackOfferRequest,
} from './cashbackOffers.dto';
import { CreateCashbackOfferSchema } from './cashbackOffers.dto';

export type CashbackOfferState = 'LIVE' | 'SCHEDULED' | 'ENDED' | 'OFF';

export type CashbackOfferView = {
  id: string;
  name: string;
  percent: number;
  maxCashback: number | null;
  minOrderValue: number;
  categoryIds: string[];
  paymentMethods: string[];
  startsAt: Date;
  endsAt: Date | null;
  isActive: boolean;
  state: CashbackOfferState;
};

function stateOf(offer: CashbackOffer, now = new Date()): CashbackOfferState {
  if (!offer.isActive) return 'OFF';
  if (offer.endsAt && offer.endsAt <= now) return 'ENDED';
  if (offer.startsAt > now) return 'SCHEDULED';
  return 'LIVE';
}

function toView(offer: CashbackOffer, categoryIds: string[] = offer.categoryIds ?? []): CashbackOfferView {
  return {
    id: offer.id,
    name: offer.name,
    percent: Number(offer.percent),
    maxCashback: offer.maxCashback == null ? null : roundMoney(offer.maxCashback),
    minOrderValue: roundMoney(offer.minOrderValue ?? 0),
    categoryIds,
    paymentMethods: offer.paymentMethods ?? [],
    startsAt: offer.startsAt,
    endsAt: offer.endsAt,
    isActive: offer.isActive,
    state: stateOf(offer),
  };
}

/** An existing offer may retain its start date after that date has passed. */
function assertOfferDates(
  startsAt: Date,
  endsAt: Date | null | undefined,
  now: Date,
  savedStart?: Date,
) {
  const fieldErrors: Record<string, string[]> = {};
  if (startsAt.getTime() !== savedStart?.getTime() && startsAt < istStartOfDay(now)) {
    fieldErrors.startsAt = ['The start date must be today or later (India time)'];
  }
  if (endsAt && endsAt <= startsAt) {
    fieldErrors.endsAt = ['The end must be after the start'];
  }
  if (Object.keys(fieldErrors).length) throw new ValidationError(fieldErrors);
}

async function assertCategoriesExist(ids: readonly string[] | undefined, transaction?: Transaction) {
  if (!ids?.length) return;
  const found = await Category.count({ where: { id: { [Op.in]: [...new Set(ids)] } }, transaction });
  if (found !== new Set(ids).size) throw new ValidationError(ERROR_MESSAGES.CASHBACK_OFFER_CATEGORY_INVALID);
}

async function liveRows(transaction?: Transaction) {
  const now = new Date();
  return CashbackOffer.findAll({
    where: {
      isActive: true,
      startsAt: { [Op.lte]: now },
      [Op.or]: [{ endsAt: null }, { endsAt: { [Op.gt]: now } }],
    },
    order: [['createdAt', 'ASC']],
    transaction,
  });
}

export const cashbackOffersService = {
  async list(query: CashbackOfferListQuery) {
    const where: Record<string | symbol, unknown> = {};
    const andClauses: Record<string | symbol, unknown>[] = [];
    const now = new Date();

    if (query.search) {
      where.name = { [Op.iLike]: `%${escapeLikePattern(query.search)}%` };
    }
    if (query.isActive !== undefined) {
      where.isActive = query.isActive;
    }
    if (query.paymentMethod) {
      where.paymentMethods = { [Op.contains]: [query.paymentMethod] };
    }
    if (query.startsFrom) {
      where.startsAt = { [Op.gte]: query.startsFrom };
    }
    if (query.endsTo) {
      where.endsAt = { [Op.lte]: query.endsTo };
    }

    if (query.state === 'OFF') {
      where.isActive = false;
    } else if (query.state === 'SCHEDULED') {
      where.isActive = true;
      andClauses.push({ startsAt: { [Op.gt]: now } });
    } else if (query.state === 'ENDED') {
      where.isActive = true;
      andClauses.push({ endsAt: { [Op.ne]: null, [Op.lte]: now } });
    } else if (query.state === 'LIVE') {
      where.isActive = true;
      andClauses.push({ startsAt: { [Op.lte]: now } });
      andClauses.push({
        [Op.or]: [{ endsAt: null }, { endsAt: { [Op.gt]: now } }],
      });
    }

    if (andClauses.length > 0) {
      where[Op.and] = andClauses;
    }

    const { rows, count } = await CashbackOffer.findAndCountAll({
      where,
      order: [['createdAt', 'DESC']],
      limit: query.limit,
      offset: paginationOffset(query.page, query.limit),
    });
    return { items: rows.map((row) => toView(row)), pagination: buildPaginationMeta(count, query.page, query.limit) };
  },

  async create(actorId: string, dto: CreateCashbackOfferRequest) {
    const now = new Date();
    const startsAt = dto.startsAt ?? now;
    assertOfferDates(startsAt, dto.endsAt, now);
    await assertCategoriesExist(dto.categoryIds);
    const offer = await CashbackOffer.create({
      ...dto,
      startsAt,
      maxCashback: dto.maxCashback ?? null,
      endsAt: dto.endsAt ?? null,
      createdBy: actorId,
      updatedBy: actorId,
    });
    await logAudit({ actorId, action: 'CASHBACK_OFFER_CREATED', entityType: 'CashbackOffer', entityId: offer.id, metadata: { ...dto } });
    return toView(offer);
  },

  async update(actorId: string, id: string, dto: UpdateCashbackOfferRequest) {
    return sequelize.transaction(async (transaction) => {
      const offer = await CashbackOffer.findByPk(id, { transaction, lock: transaction.LOCK.UPDATE });
      if (!offer) throw new NotFoundError('Cashback offer');

      // A date may be omitted in a patch, and another edit may have changed the stored date.
      const merged = CreateCashbackOfferSchema.safeParse({
        ...toView(offer),
        ...dto,
        endsAt: dto.endsAt === undefined ? offer.endsAt : dto.endsAt,
      });
      if (!merged.success) throw new ValidationError(merged.error.flatten());
      assertOfferDates(merged.data.startsAt ?? offer.startsAt, merged.data.endsAt, new Date(), offer.startsAt);
      await assertCategoriesExist(dto.categoryIds, transaction);

      await offer.update({ ...dto, updatedBy: actorId }, { transaction });
      await logAudit({
        actorId,
        action: 'CASHBACK_OFFER_UPDATED',
        entityType: 'CashbackOffer',
        entityId: offer.id,
        metadata: { ...dto },
        transaction,
      });
      return toView(offer);
    });
  },

  /** Soft delete: orders that got the offer keep pointing at it. */
  async remove(actorId: string, id: string) {
    const offer = await CashbackOffer.findByPk(id);
    if (!offer) throw new NotFoundError('Cashback offer');
    await offer.update({ isActive: false, updatedBy: actorId });
    await offer.destroy();
    await logAudit({ actorId, action: 'CASHBACK_OFFER_DELETED', entityType: 'CashbackOffer', entityId: offer.id, metadata: { name: offer.name } });
  },

  /** Live offers for the checkout engine, with categories expanded to their sub-categories. */
  async live(transaction?: Transaction): Promise<LiveCashbackOffer[]> {
    const rows = await liveRows(transaction);
    return Promise.all(
      rows.map(async (row) => {
        const view = toView(row);
        return { ...view, categoryIds: await expandCategories(view.categoryIds, transaction) };
      }),
    );
  },

  /** Live offers for badges: `categoryIds` already lists every sub-category, so a product matches by its own category. */
  async publicLive(): Promise<CashbackOfferView[]> {
    const rows = await liveRows();
    return Promise.all(rows.map(async (row) => toView(row, [...(await expandCategories(row.categoryIds ?? []))])));
  },
};
