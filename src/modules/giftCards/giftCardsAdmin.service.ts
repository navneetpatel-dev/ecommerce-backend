import { Op, QueryTypes, type WhereOptions } from 'sequelize';
import { sequelize } from '@database/models';
import { GiftCard } from '@database/models/giftCard.model';
import { User } from '@database/models/user.model';
import { GIFT_CARD_STATUS } from '@core/constants/statuses';
import { buildPaginationMeta, paginationOffset } from '@core/http/pagination';
import { fromPaise } from '@modules/pricing/money';
import type { AdminGiftCardListQuery } from './giftCards.dto';
import { GIFT_CARD_PERSON_ATTRIBUTES, toGiftCardView } from './giftCardViews';
import { giftCardsAdminActionsService } from './giftCardsAdminActions.service';

export type GiftCardLiability = {
  /** Paid, unredeemed and unexpired: what customers can still turn into wallet points. */
  outstanding: number;
  outstandingCount: number;
  redeemed: number;
  expired: number;
  cancelled: number;
  issued: number;
  expiringSoonAmount: number;
  expiringSoonCount: number;
  redemptionRatePct: number;
};

/** Filters by the status the list shows, so an ACTIVE card past its expiry counts as EXPIRED. */
function statusWhere(status: AdminGiftCardListQuery['status']): WhereOptions {
  if (!status) return {};
  const now = new Date();
  if (status === GIFT_CARD_STATUS.ACTIVE) {
    return { status, [Op.or]: [{ expiresAt: null }, { expiresAt: { [Op.gte]: now } }] };
  }
  if (status === GIFT_CARD_STATUS.EXPIRED) {
    return {
      [Op.or]: [{ status }, { status: GIFT_CARD_STATUS.ACTIVE, expiresAt: { [Op.lt]: now } }],
    };
  }
  return { status };
}

function searchWhere(search: string | undefined): WhereOptions {
  if (!search) return {};
  const like = `%${search.replace(/[%_\\]/g, (char) => `\\${char}`)}%`;
  return {
    [Op.or]: [
      { code: { [Op.iLike]: like } },
      { recipientEmail: { [Op.iLike]: like } },
      { '$purchaser.email$': { [Op.iLike]: like } },
    ],
  };
}

function rangeWhere(query: AdminGiftCardListQuery): WhereOptions[] {
  const filters: WhereOptions[] = [];
  if (query.purchasedFrom || query.purchasedTo) {
    const dateCond: Record<symbol, Date> = {};
    if (query.purchasedFrom) dateCond[Op.gte] = query.purchasedFrom;
    if (query.purchasedTo) {
      const end = new Date(query.purchasedTo);
      end.setHours(23, 59, 59, 999);
      dateCond[Op.lte] = end;
    }
    filters.push({ createdAt: dateCond });
  }
  if (query.minAmount != null || query.maxAmount != null) {
    const amountCond: Record<symbol, number> = {};
    if (query.minAmount != null) amountCond[Op.gte] = query.minAmount;
    if (query.maxAmount != null) amountCond[Op.lte] = query.maxAmount;
    filters.push({ amount: amountCond });
  }
  if (query.expiringWithinDays != null) {
    const now = new Date();
    const until = new Date(now.getTime() + query.expiringWithinDays * 24 * 60 * 60 * 1000);
    filters.push({ status: GIFT_CARD_STATUS.ACTIVE, expiresAt: { [Op.between]: [now, until] } });
  }
  return filters;
}

export const giftCardsAdminService = {
  async list(query: AdminGiftCardListQuery) {
    const { rows, count } = await GiftCard.findAndCountAll({
      where: { [Op.and]: [statusWhere(query.status), searchWhere(query.search), ...rangeWhere(query)] },
      include: [
        { model: User, as: 'purchaser', attributes: GIFT_CARD_PERSON_ATTRIBUTES, required: false },
        { model: User, as: 'redeemer', attributes: GIFT_CARD_PERSON_ATTRIBUTES, required: false },
      ],
      order: [['createdAt', 'DESC']],
      limit: query.limit,
      offset: paginationOffset(query.page, query.limit),
      subQuery: false,
      distinct: true,
    });
    return { items: rows.map(toGiftCardView), pagination: buildPaginationMeta(count, query.page, query.limit) };
  },

  /** Amounts in paise from the DB, so the totals are exact. */
  async liability(): Promise<GiftCardLiability> {
    const [row] = await sequelize.query<Record<string, string | null>>(
      `SELECT
         COALESCE(SUM(ROUND(amount * 100)) FILTER (WHERE status = 'ACTIVE' AND ("expiresAt" IS NULL OR "expiresAt" >= NOW())), 0) AS outstanding,
         COUNT(*) FILTER (WHERE status = 'ACTIVE' AND ("expiresAt" IS NULL OR "expiresAt" >= NOW())) AS "outstandingCount",
         COALESCE(SUM(ROUND(amount * 100)) FILTER (WHERE status = 'REDEEMED'), 0) AS redeemed,
         COALESCE(SUM(ROUND(amount * 100)) FILTER (WHERE status = 'EXPIRED' OR (status = 'ACTIVE' AND "expiresAt" < NOW())), 0) AS expired,
         COALESCE(SUM(ROUND(amount * 100)) FILTER (WHERE status = 'CANCELLED'), 0) AS cancelled,
         COALESCE(SUM(ROUND(amount * 100)) FILTER (WHERE "paidAt" IS NOT NULL), 0) AS issued,
         COALESCE(SUM(ROUND(amount * 100)) FILTER (WHERE status = 'ACTIVE' AND "expiresAt" >= NOW() AND "expiresAt" <= NOW() + INTERVAL '30 days'), 0) AS "expiringSoonAmount",
         COUNT(*) FILTER (WHERE status = 'ACTIVE' AND "expiresAt" >= NOW() AND "expiresAt" <= NOW() + INTERVAL '30 days') AS "expiringSoonCount"
       FROM gift_cards WHERE "deletedAt" IS NULL`,
      { type: QueryTypes.SELECT },
    );
    const paise = (key: string) => fromPaise(Number(row?.[key] ?? 0));
    const issued = paise('issued');
    const redeemed = paise('redeemed');
    return {
      outstanding: paise('outstanding'),
      outstandingCount: Number(row?.outstandingCount ?? 0),
      redeemed,
      expired: paise('expired'),
      cancelled: paise('cancelled'),
      issued,
      expiringSoonAmount: paise('expiringSoonAmount'),
      expiringSoonCount: Number(row?.expiringSoonCount ?? 0),
      redemptionRatePct: issued > 0 ? Math.round((redeemed / issued) * 1000) / 10 : 0,
    };
  },

  cancel: giftCardsAdminActionsService.cancel,
  retryRefund: giftCardsAdminActionsService.retryRefund,
  resend: giftCardsAdminActionsService.resend,
  extendExpiry: giftCardsAdminActionsService.extendExpiry,
  timeline: giftCardsAdminActionsService.timeline,
  issue: giftCardsAdminActionsService.issue,
};
