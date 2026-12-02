import { Op, type WhereOptions } from 'sequelize';
import { sequelize } from '@database/models';
import { escapeLikePattern } from '@modules/search/search.utils';
import { buildPaginationMeta, paginationOffset } from '@core/http/pagination';
import { PromoBanner } from '@database/models/promoBanner.model';
import { Category } from '@database/models/category.model';
import { Product } from '@database/models/product.model';
import { Vendor } from '@database/models/vendor.model';
import {
  CATEGORY_STATUS,
  PROMO_BANNER_LINK_TYPE,
  PROMO_BANNER_STATUS,
  VENDOR_STATUS,
} from '@core/constants/statuses';
import { NotFoundError } from '@core/errors/NotFoundError';
import {
  cascadeDeleteEntityMedia,
  deleteS3ObjectIfReplaced,
  S3_ENTITY_TYPES,
} from '@core/s3';
import type {
  CreatePromoBannerRequest,
  PromoBannerListQuery,
  UpdatePromoBannerRequest,
} from './homepage.dto';
import { categoriesService } from '@modules/categories/categories.service';
import { resolveAdminBannerTargets, type ResolvedBannerTarget } from './homepageBannerTarget';

type SerializedPromoBanner = {
  id: string;
  title: string;
  imageUrl: string;
  linkType: PromoBanner['linkType'];
  linkTargetId: string | null;
  linkUrl: string | null;
  linkSlug: string | null;
  /** Category banners: the full `a/b/c` path of the category page. */
  linkPath: string | null;
  linkTargetName: string | null;
  linkTargetUnavailable: boolean;
  startDate: Date | null;
  endDate: Date | null;
  status: PromoBanner['status'];
  priority: number;
  createdAt: Date;
  updatedAt: Date;
};

function serializeBanner(
  banner: PromoBanner,
  extras?: Partial<ResolvedBannerTarget>,
): SerializedPromoBanner {
  const plain = banner.get({ plain: true });
  return {
    id: plain.id,
    title: plain.title,
    imageUrl: plain.imageUrl,
    linkType: plain.linkType,
    linkTargetId: plain.linkTargetId,
    linkUrl: plain.linkUrl,
    linkSlug: extras?.linkSlug ?? null,
    linkPath: extras?.linkPath ?? null,
    linkTargetName: extras?.linkTargetName ?? null,
    linkTargetUnavailable: extras?.linkTargetUnavailable ?? false,
    startDate: plain.startDate,
    endDate: plain.endDate,
    status: plain.status,
    priority: plain.priority,
    createdAt: plain.createdAt,
    updatedAt: plain.updatedAt,
  };
}

async function resolveLinkSlug(
  linkType: string,
  linkTargetId: string | null,
): Promise<string | null> {
  if (!linkTargetId) return null;

  if (linkType === PROMO_BANNER_LINK_TYPE.PRODUCT) {
    const product = await Product.scope('customerVisible').findByPk(linkTargetId, {
      attributes: ['slug'],
    });
    return product?.slug ?? null;
  }

  if (linkType === PROMO_BANNER_LINK_TYPE.VENDOR) {
    const vendor = await Vendor.findOne({
      where: { id: linkTargetId, status: VENDOR_STATUS.APPROVED, kycVerified: true },
      attributes: ['slug'],
    });
    return vendor?.slug ?? null;
  }

  if (linkType === PROMO_BANNER_LINK_TYPE.CATEGORY) {
    const category = await Category.findOne({
      where: { id: linkTargetId, status: CATEGORY_STATUS.ACTIVE },
      attributes: ['slug'],
    });
    return category?.slug ?? null;
  }

  return null;
}

async function isLinkTargetVisible(
  linkType: string,
  linkTargetId: string | null,
): Promise<boolean> {
  if (!linkTargetId) return false;

  if (linkType === PROMO_BANNER_LINK_TYPE.PRODUCT) {
    const product = await Product.scope('customerVisible').findByPk(linkTargetId, {
      attributes: ['id'],
    });
    return Boolean(product);
  }

  if (linkType === PROMO_BANNER_LINK_TYPE.VENDOR) {
    const vendor = await Vendor.findOne({
      where: { id: linkTargetId, status: VENDOR_STATUS.APPROVED, kycVerified: true },
      attributes: ['id'],
    });
    return Boolean(vendor);
  }

  if (linkType === PROMO_BANNER_LINK_TYPE.CATEGORY) {
    const category = await Category.findOne({
      where: { id: linkTargetId, status: CATEGORY_STATUS.ACTIVE },
      attributes: ['id'],
    });
    return Boolean(category);
  }

  return false;
}

export async function getActiveBanners() {
  const now = new Date();
  const banners = await PromoBanner.findAll({
    where: {
      status: PROMO_BANNER_STATUS.ACTIVE,
      [Op.and]: [
        { [Op.or]: [{ startDate: null }, { startDate: { [Op.lte]: now } }] },
        { [Op.or]: [{ endDate: null }, { endDate: { [Op.gte]: now } }] },
      ],
    },
    order: [['priority', 'DESC'], ['createdAt', 'DESC']],
  });

  const visible: SerializedPromoBanner[] = [];
  for (const banner of banners) {
    if (banner.linkType === PROMO_BANNER_LINK_TYPE.URL) {
      visible.push(serializeBanner(banner));
      continue;
    }
    if (await isLinkTargetVisible(banner.linkType, banner.linkTargetId)) {
      const linkSlug = await resolveLinkSlug(banner.linkType, banner.linkTargetId);
      const isCategory = banner.linkType === PROMO_BANNER_LINK_TYPE.CATEGORY;
      const linkPath = isCategory ? await categoriesService.browsePath(banner.linkTargetId!) : null;
      // A category under an archived parent has no page to open.
      if (isCategory && !linkPath) continue;
      visible.push(serializeBanner(banner, { linkSlug, linkPath }));
    }
  }
  return visible;
}

export async function listBanners(query: PromoBannerListQuery) {
  const offset = paginationOffset(query.page, query.limit);
  const andConditions: Record<string | symbol, unknown>[] = [];
  if (query.status) andConditions.push({ status: query.status });
  if (query.linkType) andConditions.push({ linkType: query.linkType });
  if (query.hasImage === 'WITH_IMAGE') {
    andConditions.push({ imageUrl: { [Op.and]: [{ [Op.ne]: null }, { [Op.ne]: '' }] } });
  } else if (query.hasImage === 'NO_IMAGE') {
    andConditions.push({ [Op.or]: [{ imageUrl: null }, { imageUrl: '' }] });
  }
  if (query.startFrom) {
    andConditions.push({
      [Op.or]: [{ startDate: null }, { startDate: { [Op.gte]: query.startFrom } }],
    });
  }
  if (query.endTo) {
    andConditions.push({
      [Op.or]: [{ endDate: null }, { endDate: { [Op.lte]: query.endTo } }],
    });
  }
  if (query.search) {
    const pattern = `%${escapeLikePattern(query.search)}%`;
    andConditions.push({
      [Op.or]: [
        { title: { [Op.iLike]: pattern } },
        { linkUrl: { [Op.iLike]: pattern } },
        sequelize.where(sequelize.cast(sequelize.col('PromoBanner.linkTargetId'), 'text'), {
          [Op.iLike]: pattern,
        }),
      ],
    });
  }
  const where = andConditions.length > 0 ? { [Op.and]: andConditions } : undefined;
  const { rows, count } = await PromoBanner.findAndCountAll({
    where: where as WhereOptions<PromoBanner> | undefined,
    order: [['priority', 'DESC'], ['createdAt', 'DESC']],
    limit: query.limit,
    offset,
    distinct: true,
    col: 'id',
  });
  const resolved = await resolveAdminBannerTargets(rows);
  return {
    banners: rows.map((banner) => serializeBanner(banner, resolved.get(banner.id))),
    pagination: buildPaginationMeta(count, query.page, query.limit),
  };
}

export async function getBannerById(id: string) {
  const banner = await PromoBanner.findByPk(id);
  if (!banner) throw new NotFoundError('PromoBanner');
  const resolved = await resolveAdminBannerTargets([banner]);
  return serializeBanner(banner, resolved.get(banner.id));
}

export async function createBanner(data: CreatePromoBannerRequest) {
  const banner = await PromoBanner.create({
    title: data.title,
    imageUrl: data.imageUrl,
    linkType: data.linkType,
    linkTargetId: data.linkType === PROMO_BANNER_LINK_TYPE.URL ? null : (data.linkTargetId ?? null),
    linkUrl: data.linkType === PROMO_BANNER_LINK_TYPE.URL ? (data.linkUrl ?? null) : null,
    startDate: data.startDate ?? null,
    endDate: data.endDate ?? null,
    status: data.status ?? PROMO_BANNER_STATUS.DRAFT,
    priority: data.priority ?? 0,
  });
  const resolved = await resolveAdminBannerTargets([banner]);
  return serializeBanner(banner, resolved.get(banner.id));
}

export async function updateBanner(id: string, data: UpdatePromoBannerRequest) {
  const banner = await PromoBanner.findByPk(id);
  if (!banner) throw new NotFoundError('PromoBanner');

  const previousImageUrl = banner.imageUrl;
  const nextLinkType = data.linkType ?? banner.linkType;

  await banner.update({
    ...(data.title !== undefined ? { title: data.title } : {}),
    ...(data.imageUrl !== undefined ? { imageUrl: data.imageUrl } : {}),
    ...(data.linkType !== undefined ? { linkType: data.linkType } : {}),
    ...(data.linkTargetId !== undefined || data.linkType !== undefined
      ? {
          linkTargetId:
            nextLinkType === PROMO_BANNER_LINK_TYPE.URL
              ? null
              : (data.linkTargetId !== undefined ? data.linkTargetId : banner.linkTargetId),
        }
      : {}),
    ...(data.linkUrl !== undefined || data.linkType !== undefined
      ? {
          linkUrl:
            nextLinkType === PROMO_BANNER_LINK_TYPE.URL
              ? (data.linkUrl !== undefined ? data.linkUrl : banner.linkUrl)
              : null,
        }
      : {}),
    ...(data.startDate !== undefined ? { startDate: data.startDate } : {}),
    ...(data.endDate !== undefined ? { endDate: data.endDate } : {}),
    ...(data.status !== undefined ? { status: data.status } : {}),
    ...(data.priority !== undefined ? { priority: data.priority } : {}),
  });

  if (data.imageUrl !== undefined) {
    await deleteS3ObjectIfReplaced(previousImageUrl, data.imageUrl);
  }

  await banner.reload();
  const resolved = await resolveAdminBannerTargets([banner]);
  return serializeBanner(banner, resolved.get(banner.id));
}

export async function deleteBanner(id: string) {
  const banner = await PromoBanner.findByPk(id);
  if (!banner) throw new NotFoundError('PromoBanner');
  const imageUrl = banner.imageUrl;
  await banner.destroy();
  await cascadeDeleteEntityMedia(S3_ENTITY_TYPES.BANNERS, id, [imageUrl]);
}
