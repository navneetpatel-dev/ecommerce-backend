import { Op, type Transaction } from 'sequelize';
import { CATEGORY_STATUS, PRODUCT_STATUS } from '@core/constants/statuses';
import { Category } from '@database/models/category.model';
import { Product } from '@database/models/product.model';
import { categoriesRepository } from './categories.repository';

/** The subcategories, at any depth, that archiving this category would archive with it. */
export async function activeSubcategoryIds(categoryId: string, transaction?: Transaction): Promise<string[]> {
  const below = (await categoriesRepository.findDescendantIds(categoryId)).filter((id) => id !== categoryId);
  if (!below.length) return [];
  const active = await Category.findAll({ where: { id: { [Op.in]: below }, status: CATEGORY_STATUS.ACTIVE }, attributes: ['id'], transaction });
  return active.map((row) => row.id);
}

/**
 * The vendor listings archiving these categories reaches: those on sale leave the shop, and paused
 * or waiting ones can no longer go on sale. The admin's confirmation and the emails to vendors both
 * count from here, so they cannot disagree.
 */
export function listingsReachedByArchive(categoryIds: string[]): Promise<Product[]> {
  return Product.findAll({
    where: {
      categoryId: { [Op.in]: categoryIds },
      status: { [Op.in]: [PRODUCT_STATUS.LIVE, PRODUCT_STATUS.PAUSED, PRODUCT_STATUS.PENDING_APPROVAL] },
      vendorId: { [Op.ne]: null },
    },
    attributes: ['vendorId', 'name', 'status'],
    order: [['name', 'ASC']],
  });
}

export type CategoryArchiveReach = {
  liveListings: number;
  /** Paused or awaiting approval. */
  waitingListings: number;
  sellers: number;
  subcategories: number;
};

export async function categoryArchiveReach(categoryId: string): Promise<CategoryArchiveReach> {
  const below = await activeSubcategoryIds(categoryId);
  const listings = await listingsReachedByArchive([categoryId, ...below]);
  const live = listings.filter((listing) => listing.status === PRODUCT_STATUS.LIVE).length;
  return {
    liveListings: live,
    waitingListings: listings.length - live,
    sellers: new Set(listings.map((listing) => listing.vendorId)).size,
    subcategories: below.length,
  };
}
