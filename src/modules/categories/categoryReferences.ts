import { Op, literal, type Transaction } from 'sequelize';
import { ValidationError } from '@core/errors/ValidationError';
import { COUPON_STATUS, PROMO_BANNER_LINK_TYPE, PROMO_BANNER_STATUS } from '@core/constants/statuses';
import { CashbackOffer } from '@database/models/cashbackOffer.model';
import { Category } from '@database/models/category.model';
import { Coupon } from '@database/models/coupon.model';
import { DocumentRequirement } from '@database/models/documentRequirement.model';
import { PromoBanner } from '@database/models/promoBanner.model';
import { VendorCategory } from '@database/models/vendorCategory.model';

const NAMED = 5;
const listed = (label: string, names: string[]) =>
  names.length ? `${label} ${names.slice(0, NAMED).join(', ')}${names.length > NAMED ? ` and ${names.length - NAMED} more` : ''}` : '';

/**
 * Before a category is deleted: refuses while a coupon, cashback offer or banner that can still
 * run points at it (removing it for them would silently change what they cover), and removes
 * the links that mean nothing without it (sellers' category choices, its document rules).
 */
export async function releaseCategory(categoryId: string, transaction: Transaction): Promise<void> {
  const id = Category.sequelize!.escape(categoryId);
  const now = new Date();
  const [coupons, offers, banners] = await Promise.all([
    Coupon.findAll({
      where: {
        status: { [Op.ne]: COUPON_STATUS.ARCHIVED },
        endDate: { [Op.gte]: now },
        [Op.or]: [
          literal(`(lower("applicableScope"->>'type') = 'category' AND jsonb_exists("applicableScope"->'ids', ${id}))`),
          literal(`jsonb_exists("excludedItems"->'categoryIds', ${id})`),
        ],
      },
      attributes: ['code'],
      transaction,
    }),
    CashbackOffer.findAll({
      where: { [Op.and]: [literal(`${id}::uuid = ANY("categoryIds")`), { [Op.or]: [{ endsAt: null }, { endsAt: { [Op.gte]: now } }] }] },
      attributes: ['name'],
      transaction,
    }),
    PromoBanner.findAll({
      where: { linkType: PROMO_BANNER_LINK_TYPE.CATEGORY, linkTargetId: categoryId, status: { [Op.ne]: PROMO_BANNER_STATUS.ARCHIVED } },
      attributes: ['title'],
      transaction,
    }),
  ]);
  const uses = [
    listed('coupons', coupons.map((coupon) => coupon.code)),
    listed('cashback offers', offers.map((offer) => offer.name)),
    listed('banners', banners.map((banner) => banner.title)),
  ].filter(Boolean);
  if (uses.length) throw new ValidationError(`This category is still used by ${uses.join('; ')}. Change or archive them first.`);

  await VendorCategory.destroy({ where: { categoryId }, transaction });
  await DocumentRequirement.destroy({ where: { categoryId }, transaction });
}
