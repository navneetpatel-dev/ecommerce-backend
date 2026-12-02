import { NotFoundError } from '@core/errors/NotFoundError';
import { ValidationError } from '@core/errors/ValidationError';
import { ForbiddenError } from '@core/errors/ForbiddenError';
import { AppError } from '@core/errors/AppError';
import { PRODUCT_STATUS, REVIEW_STATUS } from '@core/constants/statuses';
import { ERROR_CODES, ERROR_MESSAGES } from '@core/constants/errors';
import { buildPaginationMeta, paginationOffset } from '@core/http/pagination';
import { productsRepository } from './products.repository';
import { Category } from '@database/models/category.model';
import { Vendor } from '@database/models/vendor.model';
import { ProductVariant } from '@database/models/productVariant.model';
import { ProductImage } from '@database/models/productImage.model';
import { Review } from '@database/models/review.model';
import { Product } from '@database/models/product.model';
import { User } from '@database/models/user.model';
import { ProductCategory } from '@database/models/productCategory.model';
import { RecentlyViewedItem } from '@database/models/recentlyViewedItem.model';
import { ProductAffinity } from '@database/models/productAffinity.model';
import { sequelize } from '@database/models';
import { categoriesService } from '@modules/categories/categories.service';
import { notificationsService } from '@modules/notifications/notifications.service';
import { vendorsService } from '@modules/vendors/vendors.service';
import { shippingService } from '@modules/shipping/shipping.service';
import { logAudit } from '@modules/audit/audit.service';
import type { Transaction } from 'sequelize';
import { resolvePdpPolicy, resolveCodEligibleAtPrice, type PdpPolicy } from './pdpPolicy';
import { productDiscountPercent, productShowMrp, taxInclusivePrice } from '@modules/pricing/displayMoney';
import { taxService } from '@modules/tax/tax.service';
import { isAboveMrp, priceWithRuleGst } from '@modules/tax/gstPricing';
import { roundMoney, toPaise } from '@modules/pricing/money';
import { gstRateForPieces } from '@modules/pricing/pricing.engine';
import { importProducts } from './productImport';
import { byCreation } from './listingRules';
import { submitProductForApproval } from './productSubmission';
import { assertApproverIndependent } from './productApprovalRules';
import { assertCanAddImage, assertProductMediaUrl, assertProductMediaUrls, removeProductImageFile } from './productMediaRules';
import {
  assertMrpCoversGstPrices,
  refreshProductDisplayPrice,
  sellingPrices,
  syncProductBasePrice,
} from './productPricingState';
import { addVariant, deleteVariant, updateVariant } from './productVariants.service';
import { assertNotLastOfListing, assertPriceIsEditable, deletedSlug, offSaleReason } from './listingRules';
import { assertNameFreeForSeller, productSlugFor } from './productNames';
import { archiveProduct, assertCategoryOpen, pauseProduct, resumeProduct, unarchiveProduct } from './productListingState';
import { changedPricingFields } from './productPricingRules';
import { announceNewOptions, isApprovedListing, productPricingChanges, sendBackForReview } from './productReview';
import { forViewer, toShopperProduct, TEAM_VENDOR_ATTRIBUTES } from './productPublicFields';
import type {
  CreateProductRequest,
  UpdateProductRequest,
  GetProductsQuery,
  RejectProductRequest,
  AddImageRequest,
} from './products.dto';
import { toPlain } from '@core/repository/toPlain';
import type { PlainProduct } from '@core/catalog/productRelations';

/** Cap on how many recently-viewed products a caller can fetch at once. */
const RECENTLY_VIEWED_LIMIT = 12;

/** Matches TOP_N_RELATED in productAffinity.processor.ts — that's how many rows exist per product anyway. */
const FREQUENTLY_BOUGHT_TOGETHER_LIMIT = 10;

function generateSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');
}

export function mapProductResponse(product: Product, reviewCount = 0) {
  const plain = toPlain<PlainProduct>(product);
  const primaryImage =
    plain.images?.find((img) => img.isPrimary)?.url || plain.images?.[0]?.url || plain.imageUrl || '';
  // Each variant's GST-inclusive price and "% off" need its tax rule, so the product page
  // (mapDetailResponse) adds them.
  // In the order they were added: an unordered join reshuffles them after every save.
  const variants = [...(plain.variants ?? [])].sort(byCreation).map((variant) => ({
    ...variant,
    price: Number(variant.price ?? 0),
    stock: Number(variant.stock ?? 0),
  }));
  const stockFromVariants = variants.reduce((sum: number, variant: { stock: number }) => sum + variant.stock, 0);
  const secondaryCategories = (plain.secondaryCategories ?? []).map((category) => ({
    id: category.id,
    name: category.name,
    slug: category.slug,
    status: category.status,
  }));

  const basePrice = roundMoney(plain.basePrice ?? 0);
  const compareAtPrice =
    plain.compareAtPrice != null && plain.compareAtPrice !== '' ? roundMoney(plain.compareAtPrice) : null;
  // What the customer pays for one piece, GST included (kept on the product). The MRP
  // includes GST, so the "% off" compares it with this, not with the pre-GST price.
  const displayPrice = plain.displayPrice != null ? roundMoney(plain.displayPrice) : basePrice;
  // Variants at different prices: the card says "From ₹<lowest>".
  const variantPrices = variants.map((variant: { price: number }) => variant.price);
  const priceRangeMax = variantPrices.length ? roundMoney(Math.max(...variantPrices)) : basePrice;

  return {
    ...plain,
    variants,
    secondaryCategories,
    basePrice,
    compareAtPrice,
    displayPrice,
    discountPercent: productDiscountPercent(displayPrice, compareAtPrice),
    showMrp: productShowMrp(displayPrice, compareAtPrice),
    priceRangeMax,
    hasPriceRange: priceRangeMax > basePrice,
    specs: plain.specs && typeof plain.specs === 'object' ? plain.specs : {},
    highlights: Array.isArray(plain.highlights) ? plain.highlights : [],
    brand: plain.brand ?? null,
    deliveryNote: plain.deliveryNote ?? null,
    returnNote: plain.returnNote ?? null,
    avgRating: Number(plain.avgRating ?? 0),
    reviewCount: Number(plain.reviewCount ?? reviewCount ?? 0),
    stock: Number(plain.stock ?? stockFromVariants),
    imageUrl: primaryImage,
    vendor: plain.vendor ?? plain.Vendor ?? null,
    category: plain.category ?? plain.Category ?? null,
    offSaleReason: offSaleReason(plain.status, plain.category ?? plain.Category),
    categoryName: plain.category?.name ?? plain.Category?.name ?? plain.categoryName,
    vendorName:
      plain.vendor?.businessName ?? plain.Vendor?.businessName ?? plain.vendorName ?? null,
  };
}

/**
 * The GST rate and GST-inclusive price the product page shows for one piece at `price`:
 * a category with a price band charges by the value of the piece.
 */
export function pdpTaxAtPrice(
  policy: Pick<PdpPolicy, 'gstPercentage' | 'gstPriceBand' | 'taxInclusive'>,
  price: number,
): { gstPercentage: number; taxInclusivePrice: number | null } {
  const gstPercentage = gstRateForPieces(policy.gstPercentage, policy.gstPriceBand, toPaise(price), 1);
  return { gstPercentage, taxInclusivePrice: taxInclusivePrice(price, gstPercentage, policy.taxInclusive) };
}

/**
 * What the customer pays for one piece at `price`, GST included (at the band rate for a
 * banded category), and its "% off" against the MRP, which includes GST.
 */
export function pdpDisplayPricing(
  policy: Pick<PdpPolicy, 'gstPercentage' | 'gstPriceBand'>,
  price: number,
  compareAtPrice: number | null,
): { displayPrice: number; discountPercent: number | null; showMrp: boolean } {
  const displayPrice = priceWithRuleGst(policy, price);
  return {
    displayPrice,
    discountPercent: productDiscountPercent(displayPrice, compareAtPrice),
    showMrp: productShowMrp(displayPrice, compareAtPrice),
  };
}

async function mapDetailResponse(product: Product, reviewCount = 0) {
  const mapped = mapProductResponse(product, reviewCount);
  const vendorId = mapped.vendorId ?? mapped.vendor?.id ?? null;
  // The free-shipping promise the product page shows, resolved from the rates that
  // apply to the seller (the platform-wide ones for a platform product). Null: none.
  const vendorFreeShippingThreshold = await shippingService.getVendorFreeShippingThreshold(vendorId);
  const policy = await resolvePdpPolicy(product);
  const vendor = mapped.vendor
    ? {
        ...mapped.vendor,
        performanceScore: policy.vendorPerformanceScore,
      }
    : mapped.vendor;
  const catalogProduct = {
    categoryId: mapped.categoryId ?? product.categoryId ?? null,
    codEnabled: product.codEnabled ?? null,
    vendor,
  };
  const variants = await Promise.all(
    mapped.variants.map(async (variant: { id: string; price: number; stock: number }) => {
      // This variant's price as the customer pays it (GST included), its "% off", and its
      // own GST rate (the page shows the selected variant's price).
      const display = pdpDisplayPricing(policy, variant.price, mapped.compareAtPrice);
      return {
        ...variant,
        // COD limits are on what the customer pays.
        codEligibleAtUnitPrice: policy.codEnabled
          ? await resolveCodEligibleAtPrice(catalogProduct, display.displayPrice)
          : false,
        ...pdpTaxAtPrice(policy, variant.price),
        ...display,
        aboveMrp: isAboveMrp(policy, variant.price, mapped.compareAtPrice),
      };
    }),
  );
  const productDisplay = pdpDisplayPricing(policy, mapped.basePrice, mapped.compareAtPrice);
  const defaultVariant = variants[0];
  return {
    ...mapped,
    ...productDisplay,
    secondaryCategories: await Promise.all(
      mapped.secondaryCategories.map(async (category) => ({ ...category, path: await categoriesService.browsePath(category.id) })),
    ),
    variants,
    vendor,
    vendorFreeShippingThreshold,
    returnsAllowed: policy.returnsAllowed,
    returnWindowDays: policy.returnWindowDays,
    returnShippingFee: policy.returnShippingFee,
    // The rate at the listed price (a banded category charges by the price of the piece).
    gstPercentage: pdpTaxAtPrice(policy, mapped.basePrice).gstPercentage,
    displayHsnCode: policy.hsnCode,
    taxInclusive: policy.taxInclusive,
    codAvailable: policy.codEnabled,
    /** Unit price meets COD min/max — checkout `codAvailable` uses cart grand total instead. */
    codEligibleAtUnitPrice: defaultVariant
      ? defaultVariant.codEligibleAtUnitPrice
      : policy.codEnabled
        ? await resolveCodEligibleAtPrice(catalogProduct, productDisplay.displayPrice)
        : false,
    codMinOrderValue: policy.codMinOrderValue,
    codMaxOrderValue: policy.codMaxOrderValue,
    displayWarrantyMonths: policy.warrantyMonths,
    displayWarrantyType: policy.warrantyType,
    vendorPerformanceScore: policy.vendorPerformanceScore,
    taxInclusivePrice: pdpTaxAtPrice(policy, mapped.basePrice).taxInclusivePrice,
  };
}

export { gstRuleResolver, priceWithRuleGst, type GstRateRule } from '@modules/tax/gstPricing';
export * from './productPricingState';

async function syncSecondaryCategories(
  productId: string,
  primaryCategoryId: string,
  secondaryCategoryIds: string[],
  transaction: Transaction,
) {
  const uniqueIds = [...new Set(secondaryCategoryIds.filter((id) => id !== primaryCategoryId))];
  for (const categoryId of uniqueIds) {
    await categoriesService.assertActiveCategory(categoryId, transaction);
  }

  await ProductCategory.destroy({ where: { productId }, transaction, force: true });
  if (!uniqueIds.length) return;

  await ProductCategory.bulkCreate(
    uniqueIds.map((categoryId) => ({ productId, categoryId })),
    { transaction },
  );
}

export class ProductsService {
  /** `by` records who created it (and that the platform listed it for the vendor). */
  async createProduct(vendorId: string | null, data: CreateProductRequest, by?: { actorId: string; listedByPlatform?: boolean }) {
    // Every product has a seller: orders, invoices, commission and payouts are all filed under one.
    if (!vendorId) throw new ValidationError(ERROR_MESSAGES.PRODUCT_VENDOR_REQUIRED);
    const id = await sequelize.transaction(async (t) => {
      const { secondaryCategoryIds = [], ...productFields } = data;

      await assertNameFreeForSeller(vendorId, data.name, null, t);
      const slug = await productSlugFor(generateSlug(data.name), null, t);

      assertProductMediaUrls(data);
      await categoriesService.assertActiveCategory(data.categoryId, t);
      await assertMrpCoversGstPrices(data.categoryId, [data.basePrice], data.compareAtPrice ?? null);

      const product = await productsRepository.create({
        ...productFields,
        slug,
        vendorId,
        status: PRODUCT_STATUS.DRAFT,
        avgRating: 0,
        ...(by && { createdBy: by.actorId, updatedBy: by.actorId, listedByPlatform: Boolean(by.listedByPlatform) }),
      }, { transaction: t });

      await syncSecondaryCategories(product.id, data.categoryId, secondaryCategoryIds, t);
      await refreshProductDisplayPrice(product.id, t);

      return product.id;
    });
    // Read after the commit: a read outside the transaction cannot see its rows.
    return this.getProductById(id);
  }

  /** Vendor CSV bulk import (see `productImport.ts`). */
  bulkImportProducts(vendorId: string, actorId: string, rows: Record<string, unknown>[]) {
    return importProducts(this, vendorId, actorId, rows);
  }

  /**
   * What a customer pays for one piece at a pre-GST `price` in a category (GST included)
   * and the GST rate charged — for the vendor product form. The rate is the band rate
   * when the price is above the category's band.
   */
  async gstPreview(categoryId: string, price: number): Promise<{ gstPercentage: number; displayPrice: number }> {
    const rule = await taxService.getGstRateRule(categoryId);
    return {
      gstPercentage: gstRateForPieces(rule.gstPercentage, rule.gstPriceBand, toPaise(roundMoney(price)), 1),
      displayPrice: priceWithRuleGst(rule, price),
    };
  }

  async getProducts(
    query: GetProductsQuery,
    options: {
      customerFacing?: boolean;
      includeDescendants?: boolean;
      attributeFilters?: Record<string, string[]>;
    } = {},
  ) {
    // Category-driven browse must not surface ARCHIVED taxonomy nodes.
    if (options.customerFacing && query.categoryId) {
      await categoriesService.assertBrowseableCategory(query.categoryId);
    }

    const offset = paginationOffset(query.page, query.limit);
    let categoryIds: string[] | undefined;
    if (query.categoryId && options.includeDescendants) {
      const { categoriesRepository } = await import('../categories/categories.repository');
      categoryIds = await categoriesRepository.findDescendantIds(query.categoryId);
    }

    let productIds: string[] | undefined;
    const attributeFilters = options.attributeFilters ?? {};
    if (query.categoryId && Object.keys(attributeFilters).length > 0) {
      const ids = await categoriesService.findVisibleProductIdsForFacets(
        categoryIds ?? [query.categoryId],
        query.categoryId,
        attributeFilters,
      );
      if (ids !== null) {
        if (ids.length === 0) {
          return {
            products: [],
            pagination: buildPaginationMeta(0, query.page, query.limit),
          };
        }
        productIds = ids;
      }
    }

    const filters = {
      categoryId: categoryIds ? undefined : query.categoryId,
      categoryIds,
      productIds,
      vendorId: query.vendorId,
      status: query.status,
      search: query.search,
      minPrice: query.minPrice, maxPrice: query.maxPrice,
      inStock: query.inStock,
      rating: query.rating,
      sort: query.sort,
      excludeProductId: query.excludeProductId,
      limit: query.limit,
      offset,
    };

    const { rows, count } = options.customerFacing
      ? await productsRepository.findVisibleList(filters)
      : await productsRepository.findWithFilters(filters);

    const mappedProducts = rows.map((p) => forViewer(mapProductResponse(p), options.customerFacing));

    return {
      products: mappedProducts,
      pagination: buildPaginationMeta(count, query.page, query.limit),
    };
  }

  async getProductById(id: string, options: { customerFacing?: boolean } = {}) {
    const product = options.customerFacing
      ? await productsRepository.findVisibleById(id)
      : await productsRepository.findById(id, {
          include: [
            'variants',
            'images',
            {
              model: Category,
              include: [
                {
                  association: 'parent',
                  required: false,
                  include: [{ association: 'parent', required: false }],
                },
              ],
            },
            {
              association: 'secondaryCategories',
              attributes: ['id', 'name', 'slug', 'status'],
              through: { attributes: [] },
              required: false,
            },
            { model: Vendor, as: 'vendor', attributes: TEAM_VENDOR_ATTRIBUTES },
          ],
        });
    if (!product) throw new NotFoundError('Product');
    const reviewCount = await Review.count({
      where: { productId: product.id, status: REVIEW_STATUS.APPROVED },
    });
    return forViewer(await mapDetailResponse(product, reviewCount), options.customerFacing);
  }

  async getProductBySlug(slug: string, options: { customerFacing?: boolean } = {}) {
    const product = options.customerFacing
      ? await productsRepository.findVisibleBySlug(slug)
      : await productsRepository.findBySlug(slug);
    if (!product) throw new NotFoundError('Product');
    const reviewCount = await Review.count({
      where: { productId: product.id, status: REVIEW_STATUS.APPROVED },
    });
    return forViewer(await mapDetailResponse(product, reviewCount), options.customerFacing);
  }

  /** Upserts the caller's view of a product so a repeat view refreshes recency instead of duplicating. */
  async trackRecentlyViewed(userId: string, productId: string) {
    const product = await productsRepository.findVisibleById(productId);
    if (!product) throw new NotFoundError('Product');

    await RecentlyViewedItem.upsert({
      userId,
      productId,
      viewedAt: new Date(),
    });
  }

  /** Most recently viewed products for the caller, shaped like the product list response. */
  async getRecentlyViewedProducts(userId: string, limit = RECENTLY_VIEWED_LIMIT) {
    const rows = await RecentlyViewedItem.findAll({
      where: { userId },
      order: [['viewedAt', 'DESC']],
      limit,
    });
    if (!rows.length) return [];

    const productIds = rows.map((row) => row.productId);
    const products = await productsRepository.findVisibleByIds(productIds);
    const byId = new Map(products.map((product) => [product.id, product]));

    return productIds
      .map((id) => byId.get(id))
      .filter((product): product is Product => Boolean(product))
      .map((product) => toShopperProduct(mapProductResponse(product)));
  }

  /**
   * "Frequently bought together" — reads only the precomputed product_affinities table
   * (refreshed nightly by productAffinity.processor.ts), no live order join. Public, no auth.
   */
  async getFrequentlyBoughtTogether(productId: string, limit = FREQUENTLY_BOUGHT_TOGETHER_LIMIT) {
    const rows = await ProductAffinity.findAll({
      where: { productId },
      order: [['score', 'DESC']],
      limit,
    });
    if (!rows.length) return [];

    const relatedIds = rows.map((row) => row.relatedProductId);
    const products = await productsRepository.findVisibleByIds(relatedIds);
    const byId = new Map(products.map((product) => [product.id, product]));

    return relatedIds
      .map((id) => byId.get(id))
      .filter((product): product is Product => Boolean(product))
      .map((product) => toShopperProduct(mapProductResponse(product)));
  }

  async updateProduct(
    id: string,
    vendorId: string | null,
    data: UpdateProductRequest,
    opts: { actorId?: string } = {},
  ) {
    const afterCommit = await sequelize.transaction(async (t) => {
      const product = await productsRepository.findById(id, { transaction: t });
      if (!product) throw new NotFoundError('Product');

      if (vendorId && product.vendorId !== vendorId) {
        throw new ForbiddenError(ERROR_MESSAGES.NOT_YOUR_PRODUCT);
      }

      const { secondaryCategoryIds, ...productFields } = data;
      assertProductMediaUrls(productFields, product);
      await assertPriceIsEditable(product, productFields.basePrice, t);
      // What the vendor changes about the pricing, read before the row is written.
      const reviewed = vendorId ? productPricingChanges(product, productFields, changedPricingFields(product, productFields)) : [];

      if (productFields.categoryId) {
        await categoriesService.assertActiveCategory(productFields.categoryId, t);
      }

      const updateData: Record<string, unknown> = { ...productFields };
      if (opts.actorId) updateData.updatedBy = opts.actorId;

      const nextBasePrice =
        productFields.basePrice != null ? Number(productFields.basePrice) : Number(product.basePrice);
      const nextCompareAt =
        productFields.compareAtPrice !== undefined
          ? productFields.compareAtPrice == null
            ? null
            : Number(productFields.compareAtPrice)
          : product.compareAtPrice == null
            ? null
            : Number(product.compareAtPrice);
      if (nextCompareAt != null && nextCompareAt < nextBasePrice) {
        throw new ValidationError(ERROR_MESSAGES.PRODUCT_COMPARE_AT_BELOW_PRICE);
      }
      // Checked when the price, MRP or category (its GST rate) changes.
      if (
        productFields.basePrice != null ||
        productFields.compareAtPrice !== undefined ||
        productFields.categoryId !== undefined
      ) {
        await assertMrpCoversGstPrices(
          productFields.categoryId ?? product.categoryId,
          await sellingPrices(id, nextBasePrice, t),
          nextCompareAt,
        );
      }

      if (productFields.name && productFields.name !== product.name) {
        await assertNameFreeForSeller(product.vendorId, productFields.name, id, t);
        // A published address keeps working: only a listing nobody has seen is renamed in it.
        const unseen = product.status === PRODUCT_STATUS.DRAFT && !product.submittedAt;
        if (unseen) updateData.slug = await productSlugFor(generateSlug(productFields.name), id, t);
      }

      if (Object.keys(updateData).length) {
        await productsRepository.update(id, updateData, { transaction: t });
      }
      // A product with variants lists its lowest variant price, whatever was sent.
      if (updateData.basePrice !== undefined) await syncProductBasePrice(id, t);
      // A new category can mean a different GST rate; that and a new MRP decide what may be sold.
      else if (updateData.categoryId !== undefined || updateData.compareAtPrice !== undefined) {
        await refreshProductDisplayPrice(id, t);
      }

      const primaryCategoryId = productFields.categoryId ?? product.categoryId;
      if (secondaryCategoryIds !== undefined) {
        await syncSecondaryCategories(id, primaryCategoryId, secondaryCategoryIds, t);
      }

      const nextStatus =
        (typeof updateData.status === 'string' ? updateData.status : null) ?? product.status;
      const isLiveOrPending =
        isApprovedListing(nextStatus) || nextStatus === PRODUCT_STATUS.PENDING_APPROVAL;
      const ownerVendorId = product.vendorId;
      if (isLiveOrPending && ownerVendorId) {
        let secondaryIds: string[];
        if (secondaryCategoryIds !== undefined) {
          secondaryIds = secondaryCategoryIds.filter((cid) => cid !== primaryCategoryId);
        } else {
          const secondary = await ProductCategory.findAll({
            where: { productId: id },
            attributes: ['categoryId'],
            transaction: t,
          });
          secondaryIds = secondary.map((link) => link.categoryId);
        }
        await vendorsService.assertCategoriesKycSatisfied(ownerVendorId, [
          primaryCategoryId,
          ...secondaryIds,
        ]);
      }
      return sendBackForReview(product, reviewed, { actorId: opts.actorId ?? '' }, t);
    });
    afterCommit();

    return this.getProductById(id);
  }

  async deleteProduct(id: string, vendorId: string | null) {
    await sequelize.transaction(async (t) => {
      const product = await productsRepository.findById(id, { transaction: t });
      if (!product) throw new NotFoundError('Product');

      if (vendorId && product.vendorId !== vendorId) {
        throw new ForbiddenError(ERROR_MESSAGES.NOT_YOUR_PRODUCT);
      }

      // Soft-delete the product only. Keep ProductImage rows and S3 objects so
      // historical order views can still live-join thumbnails. Hard-delete/GC
      // of orphaned media is out of scope for this path.
      await productsRepository.update(id, { slug: deletedSlug(product) }, { transaction: t });
      await productsRepository.softDelete(id, { transaction: t });
    });
  }

  async submitForApproval(id: string, vendorId: string | null, actorId?: string) {
    return submitProductForApproval(this, id, vendorId, actorId);
  }

  /**
   * `approverVendorId` is the approving user's own store, if any: nobody approves a product that
   * belongs to their own vendor (separation of duties for custom roles that hold product.approve).
   */
  async approveProduct(id: string, adminId: string, approverVendorId?: string | null, ownWorkReason?: string) {
    let ownWork = false as boolean;
    await sequelize.transaction(async (t) => {
      const row = await productsRepository.findById(id, { transaction: t });
      if (!row) throw new NotFoundError('Product');

      if (approverVendorId && row.vendorId === approverVendorId) {
        throw new ForbiddenError(ERROR_MESSAGES.PRODUCT_SELF_APPROVAL);
      }
      ownWork = await assertApproverIndependent(row, adminId, ownWorkReason);

      if (row.status !== PRODUCT_STATUS.PENDING_APPROVAL) {
        throw new ValidationError(ERROR_MESSAGES.PRODUCT_NOT_PENDING_APPROVAL);
      }

      const variantCount = await ProductVariant.count({ where: { productId: id }, transaction: t });
      if (variantCount === 0) {
        throw new ValidationError('Cannot approve product without at least one variant.');
      }

      const imageCount = await ProductImage.count({ where: { productId: id }, transaction: t });
      if (imageCount === 0) {
        throw new ValidationError('Cannot approve product without at least one image.');
      }

      const secondary = await ProductCategory.findAll({
        where: { productId: id },
        attributes: ['categoryId'],
        transaction: t,
      });
      const categoryIds = [
        row.categoryId,
        ...secondary.map((link) => link.categoryId),
      ].filter(Boolean);
      if (!row.vendorId) {
        throw new AppError(
          ERROR_MESSAGES.VENDOR_KYC_BLOCKS_PRODUCT,
          422,
          ERROR_CODES.VENDOR_KYC_BLOCKS_PRODUCT,
        );
      }
      await vendorsService.assertNotSuspended(row.vendorId);
      await vendorsService.assertCategoriesKycSatisfied(row.vendorId, categoryIds);
      await assertCategoryOpen(row.categoryId, t);

      // A listing its vendor had paused stays paused: they resume it.
      await productsRepository.update(id, {
        status: row.pausedAt ? PRODUCT_STATUS.PAUSED : PRODUCT_STATUS.LIVE,
        approvedById: adminId,
        rejectionNote: null,
        reviewedAt: new Date(),
      }, { transaction: t });
    });

    const product = await this.getProductById(id);
    // Before this approval is logged: what changed since the previous one.
    await announceNewOptions(id);

    await logAudit({
      actorId: adminId,
      action: ownWork ? 'PRODUCT_APPROVED_OWN_WORK' : 'PRODUCT_APPROVED',
      entityType: 'Product',
      entityId: id,
      metadata: { name: product.name, ...(ownWork ? { reason: ownWorkReason } : {}) },
    });

    if (product.vendorId) {
      void User.findAll({ where: { vendorId: product.vendorId }, attributes: ['id'] })
        .then((vUsers) => {
          for (const u of vUsers) {
            void notificationsService.sendProductApproved(u.id, product, {
              productName: product.name,
            });
          }
        })
        .catch(() => {});
    }
    return product;
  }

  async rejectProduct(id: string, data: RejectProductRequest, actorId?: string) {
    await sequelize.transaction(async (t) => {
      const row = await productsRepository.findById(id, { transaction: t });
      if (!row) throw new NotFoundError('Product');

      if (row.status !== PRODUCT_STATUS.PENDING_APPROVAL) {
        throw new ValidationError(ERROR_MESSAGES.PRODUCT_NOT_PENDING_APPROVAL);
      }

      await productsRepository.update(id, {
        status: PRODUCT_STATUS.REJECTED,
        rejectionNote: data.rejectionNote,
        reviewedAt: new Date(),
      }, { transaction: t });
    });

    const product = await this.getProductById(id);

    if (actorId) {
      await logAudit({
        actorId,
        action: 'PRODUCT_REJECTED',
        entityType: 'Product',
        entityId: id,
        metadata: { name: product.name, rejectionNote: data.rejectionNote },
      });
    }

    if (product.vendorId) {
      void User.findAll({ where: { vendorId: product.vendorId }, attributes: ['id'] })
        .then((vUsers) => {
          for (const u of vUsers) {
            void notificationsService.sendProductRejected(u.id, product, {
              productName: product.name,
              reason: data.rejectionNote,
            });
          }
        })
        .catch(() => {});
    }
    return product;
  }

  // Pause, resume, archive and unarchive (see `productListingState.ts`).
  async pauseProduct(id: string, vendorId: string | null, actorId: string) {
    await pauseProduct(id, vendorId, actorId);
    return this.getProductById(id);
  }

  async resumeProduct(id: string, vendorId: string | null, actorId: string) {
    await resumeProduct(id, vendorId, actorId);
    return this.getProductById(id);
  }

  async archiveProduct(id: string, actorId: string, reason: string) {
    await archiveProduct(id, actorId, reason);
    return this.getProductById(id);
  }

  async unarchiveProduct(id: string, actorId?: string) {
    await unarchiveProduct(id, actorId);
    return this.getProductById(id);
  }

  // Variant management (see `productVariants.service.ts`).
  addVariant = addVariant;
  updateVariant = updateVariant;
  deleteVariant = deleteVariant;

  // Image management
  async addImage(productId: string, data: AddImageRequest) {
    return sequelize.transaction(async (t) => {
      const product = await productsRepository.findById(productId, { transaction: t });
      if (!product) throw new NotFoundError('Product');

      await assertCanAddImage(productId, data.url, t);
      if (data.isPrimary) {
        await ProductImage.update({ isPrimary: false }, { where: { productId }, transaction: t });
      }

      if (data.variantId) {
        const variant = await ProductVariant.findByPk(data.variantId, { transaction: t });
        if (!variant || variant.productId !== productId) {
          throw new ValidationError(ERROR_MESSAGES.PRODUCT_VARIANT_INVALID);
        }
      }

      const image = await ProductImage.create({
        productId,
        url: data.url,
        isPrimary: data.isPrimary,
        variantId: data.variantId ?? null,
      }, { transaction: t });

      return image;
    });
  }

  async deleteImage(imageId: string) {
    const image = await sequelize.transaction(async (t) => {
      const row = await ProductImage.findByPk(imageId, { transaction: t });
      if (!row) throw new NotFoundError('ProductImage');
      await assertNotLastOfListing(row.productId, 'image', t);
      const wasPrimary = Boolean(row.isPrimary);
      await row.destroy({ transaction: t });
      if (wasPrimary) {
        const nextPrimary = await ProductImage.findOne({
          where: { productId: row.productId },
          order: [['createdAt', 'ASC']],
          transaction: t,
        });
        if (nextPrimary) {
          await nextPrimary.update({ isPrimary: true }, { transaction: t });
        }
      }
      return row;
    });
    await removeProductImageFile(image.productId, image.url);
  }

  /** Phase 2 replace — swaps image URL, primary flag, or variant assignment. */
  async replaceImage(
    imageId: string,
    data: { url?: string; isPrimary?: boolean; variantId?: string | null },
  ) {
    const previous = await sequelize.transaction(async (t) => {
      const image = await ProductImage.findByPk(imageId, { transaction: t });
      if (!image) throw new NotFoundError('ProductImage');

      if (data.url !== undefined) {
        assertProductMediaUrl(data.url, 'images', 'url');
      }
      if (data.variantId) {
        const variant = await ProductVariant.findByPk(data.variantId, {
          transaction: t,
        });
        if (!variant || variant.productId !== image.productId) {
          throw new ValidationError(ERROR_MESSAGES.PRODUCT_VARIANT_INVALID);
        }
      }
      const previous = image.url;
      if (data.isPrimary) {
        await ProductImage.update(
          { isPrimary: false },
          { where: { productId: image.productId }, transaction: t },
        );
      }
      await image.update(
        {
          ...(data.url !== undefined ? { url: data.url } : {}),
          ...(data.isPrimary !== undefined ? { isPrimary: data.isPrimary } : {}),
          ...(data.variantId !== undefined ? { variantId: data.variantId } : {}),
        },
        { transaction: t },
      );
      return { url: previous, productId: image.productId };
    });

    if (data.url !== undefined && previous.url !== data.url) {
      await removeProductImageFile(previous.productId, previous.url);
    }
    const updated = await ProductImage.findByPk(imageId);
    return updated!;
  }

  async setPrimaryImage(imageId: string) {
    return sequelize.transaction(async (t) => {
      const image = await ProductImage.findByPk(imageId, { transaction: t });
      if (!image) throw new NotFoundError('ProductImage');

      await ProductImage.update({ isPrimary: false }, { where: { productId: image.productId }, transaction: t });
      await image.update({ isPrimary: true }, { transaction: t });

      return image;
    });
  }
}

export const productsService = new ProductsService();
