import { orderReference } from '@modules/orders/orderReference';
import { emptyRefs, loadActivityRecords, type ActivityRecords, type ActivityRefs } from './activityLookups';

export type ActivityFact = { key: string; value: string | number; kind: 'text' | 'money' | 'status' | 'date' };
export type ActivityProduct = { name: string; sellerName: string | null; sku: string | null; quantity: number | null; amount: number | null };
export type ActivityDetails = { facts: ActivityFact[]; products: ActivityProduct[] };

type Row = { action: string; entityType: string; entityId: string; metadata: unknown };
type Meta = Record<string, unknown>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const metaOf = (row: Row): Meta => (row.metadata && typeof row.metadata === 'object' ? (row.metadata as Meta) : {});
const uuid = (value: unknown): string | null => (typeof value === 'string' && UUID.test(value) ? value : null);
const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);
const number = (value: unknown): number | null => (value === null || value === undefined || value === '' || !Number.isFinite(Number(value)) ? null : Number(value));

/** The ids a row mentions, whether it is about the record itself or only names it. */
function refsOf(row: Row, meta: Meta) {
  const own = (type: string) => (row.entityType === type ? uuid(row.entityId) : null);
  const variant = uuid(meta.variantId) ?? own('ProductVariant');
  return {
    orders: uuid(meta.orderId) ?? own('Order'),
    variants: variant,
    cartItems: variant ? null : uuid(meta.itemId),
    products: variant ? null : (own('Product') ?? uuid(meta.productId)),
    coupons: text(meta.code) ?? text(meta.couponCode),
    notes: uuid(meta.noteId),
    documents: own('VendorDocument') ?? uuid(meta.documentId),
    payouts: own('Payout'),
  } satisfies Record<keyof ActivityRefs, string | null>;
}

function describe(row: Row, records: ActivityRecords): ActivityDetails {
  const meta = metaOf(row);
  const refs = refsOf(row, meta);
  const facts: ActivityFact[] = [];
  const products: ActivityProduct[] = [];
  const add = (key: string, value: string | number | Date | null | undefined, kind: ActivityFact['kind'] = 'text') => {
    if (value === null || value === undefined || value === '') return;
    facts.push({ key, value: value instanceof Date ? value.toISOString() : value, kind });
  };

  const order = refs.orders ? records.orders.get(refs.orders) : undefined;
  if (order) {
    add('orderNumber', orderReference(order.id));
    add('orderStatus', order.status, 'status');
    add('paymentStatus', order.paymentStatus, 'status');
    add('paymentMethod', order.paymentMethod);
    add('orderTotal', number(order.totalAmount), 'money');
    if (number(order.discountTotal)) add('discount', number(order.discountTotal), 'money');
    for (const part of order.subOrders ?? []) {
      for (const item of part.items ?? []) {
        products.push({ name: item.productName, sellerName: part.vendor?.businessName ?? null, sku: item.variant?.sku ?? null, quantity: item.quantity, amount: number(item.lineTotal) });
      }
    }
  }

  const cartItem = refs.cartItems ? records.cartItems.get(refs.cartItems) : undefined;
  const variantId = refs.variants ?? cartItem?.variantId;
  const variant = variantId ? records.variants.get(variantId) : undefined;
  if (variant?.product) {
    products.push({ name: variant.product.name, sellerName: variant.product.vendor?.businessName ?? null, sku: variant.sku, quantity: number(meta.quantity) ?? cartItem?.quantity ?? null, amount: null });
  }
  const product = refs.products ? records.products.get(refs.products) : undefined;
  if (product) {
    products.push({ name: product.name, sellerName: product.vendor?.businessName ?? null, sku: text(meta.sku), quantity: null, amount: null });
    add('productStatus', product.status, 'status');
  }

  const amount = number(meta.amount);
  const newBalance = number(meta.newBalance);
  if (amount !== null && newBalance !== null) {
    // In paise, so the subtraction is exact.
    const signed = (meta.direction === 'DEBIT' ? -1 : 1) * Math.round(amount * 100);
    add('balanceBefore', (Math.round(newBalance * 100) - signed) / 100, 'money');
    add('balanceAfter', newBalance, 'money');
  }

  const coupon = refs.coupons ? records.coupons.get(refs.coupons) : undefined;
  if (coupon) {
    add('couponCode', coupon.code);
    add(coupon.type === 'PERCENTAGE' ? 'couponPercent' : 'couponValue', number(coupon.value), coupon.type === 'PERCENTAGE' ? 'text' : 'money');
    add('couponStatus', coupon.status, 'status');
    add('couponExpires', coupon.endDate, 'date');
    add('couponUsed', coupon.usedCount);
  }

  const note = refs.notes ? records.notes.get(refs.notes) : undefined;
  if (note) add('note', note.body);

  const document = refs.documents ? records.documents.get(refs.documents) : undefined;
  if (document) {
    add('documentType', document.type);
    add('documentStatus', document.verified ? 'VERIFIED' : document.rejectionReason ? 'REJECTED' : 'PENDING_REVIEW', 'status');
    add('documentExpires', document.expiresAt, 'date');
    add('rejectionReason', document.rejectionReason);
  }

  const payout = refs.payouts ? records.payouts.get(refs.payouts) : undefined;
  if (payout) {
    add('payoutAmount', number(payout.amount), 'money');
    add('payoutStatus', payout.status, 'status');
    add('periodStart', payout.periodStart, 'date');
    add('periodEnd', payout.periodEnd, 'date');
    add('paymentReference', payout.paymentReferenceNumber);
  }

  // What a store or account was created with.
  add('businessName', text(meta.businessName));
  add('businessType', text(meta.entityType));
  add('role', text(meta.role));
  add('signUpMethod', text(meta.ownerMode) ?? text(meta.onboardingMode));

  if (meta.counts && typeof meta.counts === 'object') {
    for (const [key, count] of Object.entries(meta.counts as Meta)) add(`count_${key}`, number(count));
  }
  if (Array.isArray(meta.changedFields)) add('changedFields', meta.changedFields.join(', '));
  add('ipAddress', text(meta.ip));

  return { facts, products };
}

/** Adds to each log row the records it mentions, so the history can be read without opening them. */
export async function withActivityDetails<T extends Row>(rows: T[]): Promise<(T & { details: ActivityDetails })[]> {
  const refs = emptyRefs();
  for (const row of rows) {
    for (const [kind, id] of Object.entries(refsOf(row, metaOf(row)))) {
      if (id) refs[kind as keyof ActivityRefs].add(id);
    }
  }
  const records = await loadActivityRecords(refs);
  return rows.map((row) => ({ ...row, details: describe(row, records) }));
}
