import { Category } from '@database/models/category.model';
import { Product } from '@database/models/product.model';
import type { PromoBanner } from '@database/models/promoBanner.model';
import { Vendor } from '@database/models/vendor.model';
import {
  CATEGORY_STATUS,
  PRODUCT_STATUS,
  PROMO_BANNER_LINK_TYPE,
  VENDOR_STATUS,
} from '@core/constants/statuses';
import { categoriesService } from '@modules/categories/categories.service';

export type ResolvedBannerTarget = {
  linkSlug: string | null;
  linkPath: string | null;
  linkTargetName: string | null;
  linkTargetUnavailable: boolean;
};

function collectTargetIds(banners: PromoBanner[], linkType: string): string[] {
  const ids = new Set<string>();
  for (const banner of banners) {
    if (banner.linkType === linkType && banner.linkTargetId) {
      ids.add(banner.linkTargetId);
    }
  }
  return Array.from(ids);
}

/** Batch-resolves target names, slugs, and category paths for admin banner lists and detail views. */
export async function resolveAdminBannerTargets(
  banners: PromoBanner[],
): Promise<Map<string, ResolvedBannerTarget>> {
  const result = new Map<string, ResolvedBannerTarget>();
  if (banners.length === 0) return result;

  const productIds = collectTargetIds(banners, PROMO_BANNER_LINK_TYPE.PRODUCT);
  const vendorIds = collectTargetIds(banners, PROMO_BANNER_LINK_TYPE.VENDOR);
  const categoryIds = collectTargetIds(banners, PROMO_BANNER_LINK_TYPE.CATEGORY);

  const [products, vendors, categories, categoryPaths] = await Promise.all([
    productIds.length > 0
      ? Product.findAll({
          where: { id: productIds },
          attributes: ['id', 'name', 'slug', 'status', 'deletedAt'],
          paranoid: false,
        })
      : Promise.resolve([]),
    vendorIds.length > 0
      ? Vendor.findAll({
          where: { id: vendorIds },
          attributes: ['id', 'businessName', 'slug', 'status', 'kycVerified', 'deletedAt'],
          paranoid: false,
        })
      : Promise.resolve([]),
    categoryIds.length > 0
      ? Category.findAll({
          where: { id: categoryIds },
          attributes: ['id', 'name', 'slug', 'status', 'deletedAt'],
          paranoid: false,
        })
      : Promise.resolve([]),
    categoryIds.length > 0
      ? Promise.all(
          categoryIds.map(async (id) => [id, await categoriesService.browsePath(id)] as const),
        )
      : Promise.resolve([]),
  ]);

  const productMap = new Map(products.map((p) => [p.id, p]));
  const vendorMap = new Map(vendors.map((v) => [v.id, v]));
  const categoryMap = new Map(categories.map((c) => [c.id, c]));
  const categoryPathMap = new Map(categoryPaths);

  for (const banner of banners) {
    const id = banner.linkTargetId;
    if (banner.linkType === PROMO_BANNER_LINK_TYPE.URL || !id) {
      result.set(banner.id, {
        linkSlug: null,
        linkPath: null,
        linkTargetName: null,
        linkTargetUnavailable: false,
      });
      continue;
    }

    if (banner.linkType === PROMO_BANNER_LINK_TYPE.PRODUCT) {
      const product = productMap.get(id);
      result.set(banner.id, {
        linkSlug: product?.slug ?? null,
        linkPath: null,
        linkTargetName: product?.name ?? null,
        linkTargetUnavailable:
          !product || product.deletedAt != null || product.status !== PRODUCT_STATUS.LIVE,
      });
      continue;
    }

    if (banner.linkType === PROMO_BANNER_LINK_TYPE.VENDOR) {
      const vendor = vendorMap.get(id);
      result.set(banner.id, {
        linkSlug: vendor?.slug ?? null,
        linkPath: null,
        linkTargetName: vendor?.businessName ?? null,
        linkTargetUnavailable:
          !vendor ||
          vendor.deletedAt != null ||
          vendor.status !== VENDOR_STATUS.APPROVED ||
          !vendor.kycVerified,
      });
      continue;
    }

    if (banner.linkType === PROMO_BANNER_LINK_TYPE.CATEGORY) {
      const category = categoryMap.get(id);
      const linkPath = categoryPathMap.get(id) ?? null;
      result.set(banner.id, {
        linkSlug: category?.slug ?? null,
        linkPath,
        linkTargetName: category?.name ?? null,
        linkTargetUnavailable:
          !category ||
          category.deletedAt != null ||
          category.status !== CATEGORY_STATUS.ACTIVE ||
          !linkPath,
      });
    }
  }

  return result;
}
