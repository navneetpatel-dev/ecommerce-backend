import { Op } from 'sequelize';
import { NotFoundError } from '@core/errors/NotFoundError';
import { AuditLog } from '@database/models/auditLog.model';
import { Category } from '@database/models/category.model';
import { Product } from '@database/models/product.model';
import { ProductVariant } from '@database/models/productVariant.model';
import { toPaise, roundMoney } from '@modules/pricing/money';
import { gstRateForPieces } from '@modules/pricing/pricing.engine';
import { gstRuleResolver } from '@modules/tax/gstPricing';
import { APPROVAL_ACTIONS, CHANGE_ACTIONS, type PricingChange } from './productReview';

export type ReviewField = 'PRICE' | 'MRP' | 'CATEGORY' | 'HSN' | 'COD' | 'VARIANT_PRICE' | 'NEW_OPTION';

export type ReviewChange = {
  field: ReviewField;
  /** The option concerned, for an option's price and a new option. */
  sku: string | null;
  /** The approved value: money before GST, a category's name, text or a flag. Null: none. */
  before: string | number | boolean | null;
  after: string | number | boolean | null;
  /** For a category change: the GST rate on the listing's price in each. */
  beforeGstPercent?: number;
  afterGstPercent?: number;
};

/** How each recorded change is named, and the product column holding its present value. */
const FIELDS: Record<string, { field: ReviewField; column?: keyof Product }> = {
  price: { field: 'PRICE', column: 'basePrice' },
  MRP: { field: 'MRP', column: 'compareAtPrice' },
  category: { field: 'CATEGORY', column: 'categoryId' },
  'HSN code': { field: 'HSN', column: 'hsnCode' },
  'cash on delivery': { field: 'COD', column: 'codEnabled' },
  'variant price': { field: 'VARIANT_PRICE' },
  'new variant': { field: 'NEW_OPTION' },
};

const MONEY = new Set<ReviewField>(['PRICE', 'MRP', 'VARIANT_PRICE', 'NEW_OPTION']);

function shown(field: ReviewField, value: unknown): ReviewChange['before'] {
  if (value === null || value === undefined || value === '') return null;
  if (MONEY.has(field)) return Number(value);
  return field === 'COD' ? Boolean(value) : String(value);
}

/** The first record of each thing changed since the last approval: it holds the approved value. */
async function changedSinceApproval(productId: string): Promise<PricingChange[]> {
  const approval = await AuditLog.findOne({
    where: { entityType: 'Product', entityId: productId, action: { [Op.in]: APPROVAL_ACTIONS } },
    order: [['createdAt', 'DESC']],
  });
  const records = await AuditLog.findAll({
    where: {
      entityType: 'Product',
      entityId: productId,
      action: { [Op.in]: CHANGE_ACTIONS },
      ...(approval ? { createdAt: { [Op.gt]: approval.createdAt } } : {}),
    },
    order: [['createdAt', 'ASC'], ['id', 'ASC']],
  });
  const first = new Map<string, PricingChange>();
  for (const record of records) {
    for (const change of (record.metadata as { changes?: PricingChange[] } | null)?.changes ?? []) {
      const key = `${change.field}|${change.sku ?? ''}`;
      if (!first.has(key)) first.set(key, change);
    }
  }
  return [...first.values()];
}

/** The category names and the GST rate the listing's price carries in each. */
async function categoryChange(product: Product, beforeId: unknown, afterId: unknown): Promise<ReviewChange> {
  const ids = [beforeId, afterId].map((id) => String(id ?? ''));
  const named = await Category.findAll({ where: { id: ids.filter(Boolean) }, attributes: ['id', 'name'], paranoid: false });
  const nameOf = new Map(named.map((row) => [row.id, row.name] as const));
  const ruleFor = gstRuleResolver();
  const price = toPaise(roundMoney(product.basePrice));
  const [beforeRate, afterRate] = await Promise.all(
    ids.map(async (id) => {
      const rule = await ruleFor(id);
      return gstRateForPieces(rule.gstPercentage, rule.gstPriceBand, price, 1);
    }),
  );
  return {
    field: 'CATEGORY',
    sku: null,
    before: nameOf.get(ids[0]!) ?? null,
    after: nameOf.get(ids[1]!) ?? null,
    beforeGstPercent: beforeRate,
    afterGstPercent: afterRate,
  };
}

/**
 * What a reviewer needs to judge a listing sent back: each pricing figure that now differs from
 * the approved one, and the options added. A figure put back to what it was is not listed.
 */
export async function reviewChanges(productId: string): Promise<ReviewChange[]> {
  const product = await Product.findByPk(productId);
  if (!product) throw new NotFoundError('Product');
  const recorded = await changedSinceApproval(productId);
  if (!recorded.length) return [];
  const variants = await ProductVariant.findAll({ where: { productId }, attributes: ['sku', 'price'] });
  const priceOf = new Map(variants.map((variant) => [variant.sku, variant.price] as const));

  const result: ReviewChange[] = [];
  for (const change of recorded) {
    const known = FIELDS[change.field];
    if (!known) continue;
    const { field, column } = known;
    // An option since removed has nothing left to review.
    if (!column && !priceOf.has(change.sku ?? '')) continue;
    // A new option's price change is part of the new option.
    if (field === 'VARIANT_PRICE' && recorded.some((other) => other.field === 'new variant' && other.sku === change.sku)) continue;
    const now = column ? product.get(column) : priceOf.get(change.sku!);
    const before = shown(field, change.before);
    const after = shown(field, now);
    if (field !== 'NEW_OPTION' && before === after) continue;
    result.push(field === 'CATEGORY' ? await categoryChange(product, change.before, now) : { field, sku: change.sku ?? null, before, after });
  }
  return result;
}
