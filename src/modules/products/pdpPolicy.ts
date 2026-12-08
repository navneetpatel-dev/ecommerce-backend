import { asHsnCode } from '@core/constants/tax';
import type { Transaction } from 'sequelize';
import { settingsService } from '@modules/settings/settings.service';
import { categoriesService } from '@modules/categories/categories.service';
import { taxService } from '@modules/tax/tax.service';
import { WARRANTY_TYPE, type WarrantyType } from '@core/constants/statuses';
import type { GstPriceBand } from '@modules/pricing/pricing.engine';
import type { Product } from '@database/models/product.model';

export type PdpPolicy = {
  returnWindowDays: number | null;
  returnsAllowed: boolean;
  returnShippingFee: number;
  warrantyMonths: number | null;
  warrantyType: WarrantyType | null;
  gstPercentage: number;
  /** Per-piece price band on the category's GST rule, if any. */
  gstPriceBand: GstPriceBand | null;
  hsnCode: string | null;
  taxInclusive: false;
  codEnabled: boolean;
  codMinOrderValue: number;
  codMaxOrderValue: number | null;
  vendorPerformanceScore: number | null;
};

function asWarrantyType(value: unknown): WarrantyType | null {
  if (value === WARRANTY_TYPE.MANUFACTURER || value === WARRANTY_TYPE.SELLER) return value;
  return null;
}

export async function resolveReturnWindowForCategory(
  categoryId: string | null | undefined,
  options: { transaction?: Transaction; defaultDays?: number } = {},
): Promise<{ returnWindowDays: number | null; returnsAllowed: boolean }> {
  const defaultDays = options.defaultDays ?? (await settingsService.getPlatformSettings()).defaultReturnWindow;
  const chain = categoryId ? await categoriesService.walkCategoryAncestors(categoryId, options.transaction) : [];

  let returnWindowDays: number | null = null;
  for (const node of chain) {
    if (node.returnWindowDays != null) {
      returnWindowDays = Number(node.returnWindowDays);
      break;
    }
  }
  if (returnWindowDays == null) {
    returnWindowDays = Number(defaultDays ?? 7);
  }
  const returnsAllowed = returnWindowDays > 0;
  return {
    returnWindowDays: returnsAllowed ? returnWindowDays : null,
    returnsAllowed,
  };
}

export async function resolvePdpPolicy(product: Product): Promise<PdpPolicy> {
  const settings = await settingsService.getPlatformSettings();
  const chain = product.categoryId
    ? await categoriesService.walkCategoryAncestors(product.categoryId)
    : [];

  const returnWindow = await resolveReturnWindowForCategory(product.categoryId);
  const { returnWindowDays, returnsAllowed } = returnWindow;

  let warrantyMonths =
    product.warrantyMonths != null ? Number(product.warrantyMonths) : null;
  let warrantyType = asWarrantyType(product.warrantyType);
  if (warrantyMonths == null) {
    for (const node of chain) {
      if (node.defaultWarrantyMonths != null) {
        warrantyMonths = Number(node.defaultWarrantyMonths);
        warrantyType = warrantyType ?? asWarrantyType(node.defaultWarrantyType);
        break;
      }
    }
  }
  if (warrantyMonths != null && warrantyMonths > 0 && !warrantyType) {
    warrantyType = WARRANTY_TYPE.MANUFACTURER;
  }
  if (warrantyMonths != null && warrantyMonths <= 0) {
    warrantyMonths = null;
    warrantyType = null;
  }

  const effectiveTaxRule = await taxService.resolveEffectiveTaxRule(product.categoryId ?? undefined);
  const gstPercentage = effectiveTaxRule.gstPercentage;
  const hsnCode = asHsnCode(product.hsnCode) ?? effectiveTaxRule.hsnCode;

  const vendor = (product as Product & {
    vendor?: { returnShippingFee?: number | null; performanceScore?: number | null; codEnabled?: boolean };
  }).vendor;

  const returnShippingFee =
    vendor?.returnShippingFee != null
      ? Number(vendor.returnShippingFee)
      : Number(settings.returnShippingFee ?? 0);

  let categoryCod = true;
  for (const node of chain) {
    if (node.codEnabled === false) {
      categoryCod = false;
      break;
    }
  }
  const vendorCod = vendor?.codEnabled !== false;
  const productCod = product.codEnabled !== false;
  const platformCod = settings.codEnabled !== false;
  const codEnabled = platformCod && categoryCod && vendorCod && productCod;

  return {
    returnWindowDays: returnsAllowed ? returnWindowDays : null,
    returnsAllowed,
    returnShippingFee,
    warrantyMonths,
    warrantyType,
    gstPercentage,
    gstPriceBand: effectiveTaxRule.gstPriceBand,
    hsnCode,
    taxInclusive: false,
    codEnabled,
    codMinOrderValue: Number(settings.codMinOrderValue ?? 0),
    codMaxOrderValue:
      settings.codMaxOrderValue == null ? null : Number(settings.codMaxOrderValue),
    vendorPerformanceScore:
      vendor?.performanceScore == null ? null : Number(vendor.performanceScore),
  };
}

export type CodCatalogItem = {
  categoryId?: string | null;
  codEnabled?: boolean | null;
  productName?: string | null;
  variantSku?: string | null;
  vendor?: { codEnabled?: boolean | null; businessName?: string | null } | null;
};

export type CodBlockerScope =
  | 'empty'
  | 'platform'
  | 'order_min'
  | 'order_max'
  | 'product'
  | 'seller'
  | 'category';

export type CodBlockerDetail = {
  scope: CodBlockerScope;
  reason: string;
  sellerName?: string | null;
  productName?: string | null;
  variantSku?: string | null;
  categoryName?: string | null;
};

export type CodEligibilityResult = {
  available: boolean;
  reasons: string[];
  blockers: CodBlockerDetail[];
};

function formatCodItemLabel(item: CodCatalogItem): string {
  if (item.productName && item.variantSku) {
    return `${item.productName} (${item.variantSku})`;
  }
  return item.productName || item.variantSku || 'Cart item';
}

export async function assessCodForCatalogItems(
  items: CodCatalogItem[],
  orderTotal: number,
): Promise<CodEligibilityResult> {
  const blockers: CodBlockerDetail[] = [];
  if (!items.length) {
    return {
      available: false,
      reasons: ['Cart is empty'],
      blockers: [{ scope: 'empty', reason: 'Cart is empty' }],
    };
  }

  const settings = await settingsService.getPlatformSettings();
  if (settings.codEnabled === false) {
    blockers.push({
      scope: 'platform',
      reason: 'Cash on Delivery is disabled in platform settings',
    });
  }

  const minOrder = Number(settings.codMinOrderValue ?? 0);
  if (orderTotal < minOrder) {
    blockers.push({
      scope: 'order_min',
      reason: `Order total (₹${orderTotal.toFixed(2)}) is below the Cash on Delivery minimum (₹${minOrder.toFixed(2)})`,
    });
  }

  const maxOrder =
    settings.codMaxOrderValue == null ? null : Number(settings.codMaxOrderValue);
  if (maxOrder != null && orderTotal > maxOrder) {
    blockers.push({
      scope: 'order_max',
      reason: `Order total (₹${orderTotal.toFixed(2)}) exceeds the Cash on Delivery limit (₹${maxOrder.toFixed(2)})`,
    });
  }

  const seenCategories = new Map<string, string | null>();
  for (const item of items) {
    const label = formatCodItemLabel(item);
    const productName = item.productName ?? null;
    const variantSku = item.variantSku ?? null;
    const sellerName = item.vendor?.businessName ?? null;
    if (item.codEnabled === false) {
      blockers.push({
        scope: 'product',
        reason: `${label} has Cash on Delivery disabled`,
        productName,
        variantSku,
        sellerName,
      });
      continue;
    }
    if (item.vendor?.codEnabled === false) {
      const seller = sellerName ? `Seller "${sellerName}"` : 'Seller';
      blockers.push({
        scope: 'seller',
        reason: `${seller} has Cash on Delivery disabled for ${label}`,
        sellerName,
        productName,
        variantSku,
      });
      continue;
    }
    const categoryId = item.categoryId ?? null;
    if (!categoryId) continue;
    let blockingCategory = seenCategories.get(categoryId);
    if (blockingCategory === undefined) {
      const chain = await categoriesService.walkCategoryAncestors(categoryId);
      const disabledNode = chain.find((node) => node.codEnabled === false);
      blockingCategory = disabledNode ? (disabledNode.name ?? 'Category') : null;
      seenCategories.set(categoryId, blockingCategory);
    }
    if (blockingCategory !== null) {
      blockers.push({
        scope: 'category',
        reason: `Category "${blockingCategory}" has Cash on Delivery disabled for ${label}`,
        categoryName: blockingCategory,
        productName,
        variantSku,
        sellerName,
      });
    }
  }

  const seenReasons = new Set<string>();
  const uniqueBlockers: CodBlockerDetail[] = [];
  for (const blocker of blockers) {
    if (seenReasons.has(blocker.reason)) continue;
    seenReasons.add(blocker.reason);
    uniqueBlockers.push(blocker);
  }
  const uniqueReasons = uniqueBlockers.map((blocker) => blocker.reason);
  return {
    available: uniqueBlockers.length === 0,
    reasons: uniqueReasons,
    blockers: uniqueBlockers,
  };
}

export async function resolveCodForCatalogItems(
  items: CodCatalogItem[],
  orderTotal: number,
): Promise<boolean> {
  const assessment = await assessCodForCatalogItems(items, orderTotal);
  return assessment.available;
}

export async function resolveCodEligibleAtPrice(
  product: {
    categoryId?: string | null;
    codEnabled?: boolean | null;
    vendor?: { codEnabled?: boolean | null } | null;
  },
  unitPrice: number,
): Promise<boolean> {
  return resolveCodForCatalogItems(
    [
      {
        categoryId: product.categoryId ?? null,
        codEnabled: product.codEnabled ?? null,
        vendor: product.vendor ?? null,
      },
    ],
    unitPrice,
  );
}
