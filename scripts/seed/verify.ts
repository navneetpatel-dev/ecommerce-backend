/**
 * Checks the seeded database holds what the seed promises. Each check is a query that must
 * return nothing (or exactly the expected figure); any failure fails the seed.
 */
import { select } from './lib';
import { CUSTOMER_COUNT, VENDOR_COUNT, type Credentials } from './credentials';
import { LEAF_COUNT } from './taxonomy';
import { isKnownDeliveryPincode } from '../../src/modules/shipping/deliveryPincode';

const MIN_PRODUCTS_PER_CATEGORY = 50;

type Check = { name: string; sql: string };

const LEAVES = `SELECT c.id, c.slug FROM categories c WHERE c."deletedAt" IS NULL AND c.status = 'ACTIVE'
  AND NOT EXISTS (SELECT 1 FROM categories k WHERE k."parentId" = c.id AND k."deletedAt" IS NULL)`;
const ON_SALE = `p.status = 'LIVE' AND p."deletedAt" IS NULL AND p."aboveMrp" = false`;

// The catalog seeder inserts products without a creating actor. A later listing
// created through the app can legitimately sell out and accept stock alerts.
// Both kinds still need an active variant, and seeded products need positive stock.
export const LIVE_STOCK_CHECK = `SELECT p.id FROM products p WHERE ${ON_SALE} AND NOT EXISTS (
  SELECT 1 FROM product_variants v WHERE v."productId" = p.id AND v."deletedAt" IS NULL
    AND (v.stock > 0 OR (p."createdBy" IS NOT NULL AND v.stock = 0))
)`;

/** Queries that must return no rows. */
const EMPTY: Check[] = [
  { name: 'roles other than the three', sql: `SELECT name FROM roles WHERE name NOT IN ('SUPER_ADMIN', 'VENDOR_OWNER', 'CUSTOMER')` },
  { name: 'seeded accounts not on yopmail.com', sql: `SELECT email FROM seed_users WHERE email NOT LIKE '%@yopmail.com'` },
  { name: 'repeated email addresses', sql: `SELECT lower(email) FROM users GROUP BY 1 HAVING count(*) > 1` },
  { name: 'seeded vendor logins without a store', sql: `SELECT u.id FROM seed_users u JOIN roles r ON r.id = u."roleId" WHERE r.name = 'VENDOR_OWNER' AND u."vendorId" IS NULL` },
  { name: 'other seeded accounts linked to a store', sql: `SELECT u.id FROM seed_users u JOIN roles r ON r.id = u."roleId" WHERE r.name <> 'VENDOR_OWNER' AND u."vendorId" IS NOT NULL` },
  { name: 'seeded stores without exactly one login', sql: `SELECT v.id FROM seed_vendors v LEFT JOIN users u ON u."vendorId" = v.id AND u."deletedAt" IS NULL GROUP BY v.id HAVING count(u.id) <> 1` },
  { name: 'seeded stores not approved and KYC verified', sql: `SELECT id FROM seed_vendors WHERE status <> 'APPROVED' OR "kycVerified" = false` },
  {
    name: 'seeded vendor and category pairs without a live product',
    sql: `SELECT v.slug, l.slug FROM seed_vendors v CROSS JOIN (${LEAVES}) l
          WHERE NOT EXISTS (SELECT 1 FROM products p WHERE p."vendorId" = v.id AND p."categoryId" = l.id AND ${ON_SALE})`,
  },
  {
    name: `categories with fewer than ${MIN_PRODUCTS_PER_CATEGORY} live products`,
    sql: `SELECT l.slug, count(p.id) FROM (${LEAVES}) l LEFT JOIN products p ON p."categoryId" = l.id AND ${ON_SALE}
          GROUP BY l.slug HAVING count(p.id) < ${MIN_PRODUCTS_PER_CATEGORY}`,
  },
  { name: 'categories without a GST rule', sql: `SELECT l.slug FROM (${LEAVES}) l WHERE NOT EXISTS (SELECT 1 FROM tax_rules t WHERE t."categoryId" = l.id AND t."deletedAt" IS NULL)` },
  { name: 'live products without an image', sql: `SELECT p.id FROM products p WHERE ${ON_SALE} AND NOT EXISTS (SELECT 1 FROM product_images i WHERE i."productId" = p.id AND i."deletedAt" IS NULL)` },
  { name: 'live products without an active variant or seeded stock', sql: LIVE_STOCK_CHECK },
  { name: 'variants priced above the MRP', sql: `SELECT id FROM product_variants WHERE "aboveMrp" = true` },
  { name: 'unpriced orders', sql: `SELECT id FROM orders WHERE "taxTotal" IS NULL` },
  { name: 'order parts without money', sql: `SELECT id FROM sub_orders WHERE "customerTotal" IS NULL` },
  {
    name: 'orders whose total differs from their parts and return adjustments by more than one rupee',
    // The part retains its outbound shipping. Runtime refunds adjust the order for
    // refunded shipping and retained fees; seed-only return rows never change either bill.
    sql: `WITH return_adjustments AS (
            SELECT "subOrderId",
              sum("shippingRefundAmount" - least(
                "returnShippingFeeAmount",
                coalesce("refundMerchandiseAmountPaise", 0) / 100.0 + coalesce("refundTaxAmount", 0) + "shippingRefundAmount"
              )) AS amount
            FROM return_requests
            WHERE "createdBy" IS NOT NULL AND "deletedAt" IS NULL AND type = 'REFUND' AND "refundStatus" <> 'NONE'
            GROUP BY "subOrderId"
          ), reconciled_orders AS (
            SELECT o.id, o."totalAmount",
              greatest(0, sum(s."customerTotal" - coalesce(a.amount, 0)) + coalesce(o."giftWrapFeeAmount", 0)) AS expected
            FROM orders o JOIN sub_orders s ON s."orderId" = o.id AND s."deletedAt" IS NULL
            LEFT JOIN return_adjustments a ON a."subOrderId" = s.id
            GROUP BY o.id
          )
          SELECT id, "totalAmount", expected FROM reconciled_orders WHERE abs("totalAmount" - expected) > 1`,
  },
  {
    name: 'wallet balances that are negative',
    sql: `SELECT "userId" FROM wallet_ledgers WHERE "balanceAfter" < 0`,
  },
  { name: 'emails still waiting to be sent', sql: `SELECT id FROM notification_logs WHERE channel = 'EMAIL' AND status = 'PENDING' AND "deletedAt" IS NULL` },
  {
    name: 'resolved tickets already past the reopen window (they would be closed and mailed at once)',
    sql: `SELECT id FROM support_tickets WHERE status = 'RESOLVED' AND "resolvedAt" < now() - interval '8 days'`,
  },
  { name: 'unpaid online checkouts', sql: `SELECT id FROM orders WHERE "paymentStatus" = 'PENDING' AND "paymentMethod" = 'RAZORPAY'` },
  {
    name: 'buyer answers from someone who never received the product',
    sql: `SELECT a.id FROM product_answers a JOIN product_questions q ON q.id = a."questionId" WHERE a."authorType" = 'CUSTOMER' AND NOT EXISTS (
            SELECT 1 FROM order_items i JOIN sub_orders s ON s.id = i."subOrderId" AND s.status IN ('DELIVERED', 'RETURNED')
            JOIN orders o ON o.id = s."orderId" JOIN product_variants v ON v.id = i."variantId"
            WHERE o."userId" = a."authorId" AND v."productId" = q."productId")`,
  },
  {
    name: 'seeded vendors without orders, delivered parts or payouts',
    sql: `SELECT v.slug FROM seed_vendors v WHERE NOT EXISTS (SELECT 1 FROM sub_orders s WHERE s."vendorId" = v.id AND s.status = 'DELIVERED')
          OR NOT EXISTS (SELECT 1 FROM payouts p WHERE p."vendorId" = v.id)`,
  },
];

/** Figures that must match exactly. */
const COUNTS: Array<Check & { expected: number }> = [
  { name: 'seeded super admins', expected: 1, sql: `SELECT count(*)::int AS n FROM seed_users u JOIN roles r ON r.id = u."roleId" WHERE r.name = 'SUPER_ADMIN' AND u.email = :superAdmin` },
  { name: 'seeded vendor logins', expected: VENDOR_COUNT, sql: `SELECT count(*)::int AS n FROM seed_users u JOIN roles r ON r.id = u."roleId" WHERE r.name = 'VENDOR_OWNER' AND u.email IN (:vendors)` },
  { name: 'seeded customers', expected: CUSTOMER_COUNT, sql: `SELECT count(*)::int AS n FROM seed_users u JOIN roles r ON r.id = u."roleId" WHERE r.name = 'CUSTOMER' AND u.email IN (:customers)` },
  { name: 'all seeded accounts', expected: 1 + VENDOR_COUNT + CUSTOMER_COUNT, sql: 'SELECT count(*)::int AS n FROM seed_users' },
  { name: 'seeded stores', expected: VENDOR_COUNT, sql: 'SELECT count(*)::int AS n FROM seed_vendors' },
  { name: 'leaf categories', expected: LEAF_COUNT, sql: `SELECT count(*)::int AS n FROM (${LEAVES}) l` },
];

export async function verify(credentials: Credentials): Promise<void> {
  const { superAdmin, vendors, customers } = credentials;
  const replacements = { superAdmin, vendors, customers, expected: [superAdmin, ...vendors, ...customers] };
  const scope = `WITH seed_users AS (
      SELECT * FROM users WHERE email IN (:expected) AND "deletedAt" IS NULL
    ), seed_vendors AS (
      SELECT v.* FROM vendors v WHERE v."deletedAt" IS NULL AND EXISTS (
        SELECT 1 FROM seed_users u WHERE u."vendorId" = v.id AND u.email IN (:vendors)
      )
    )`;
  const failures: string[] = [];
  for (const check of COUNTS) {
    const [row] = await select<{ n: number }>(`${scope} ${check.sql}`, replacements);
    if (row!.n !== check.expected) failures.push(`${check.name}: expected ${check.expected}, found ${row!.n}`);
    else console.log(`  ✓ ${check.name}: ${row!.n}`);
  }
  for (const check of EMPTY) {
    const rows = await select<Record<string, unknown>>(`${scope} SELECT * FROM (${check.sql}) q LIMIT 4`, replacements);
    if (rows.length) failures.push(`${check.name}: ${JSON.stringify(rows.slice(0, 3))}`);
    else console.log(`  ✓ no ${check.name}`);
  }
  const pincodes = await select<{ pincode: string | null }>(
    `${scope} SELECT a.pincode FROM addresses a JOIN seed_users u ON u.id = a."userId"
       WHERE u.email IN (:customers) AND a."deletedAt" IS NULL
     UNION SELECT pincode FROM seed_vendors`,
    replacements,
  );
  const invalidPincodes = pincodes.filter(({ pincode }) => !pincode || !isKnownDeliveryPincode(pincode));
  if (invalidPincodes.length) {
    failures.push(`invalid seeded PIN codes: ${JSON.stringify(invalidPincodes.slice(0, 5))}`);
  } else {
    console.log('  ✓ all seeded customer and vendor PIN codes are valid');
  }
  if (failures.length) throw new Error(`Seed checks failed:\n  - ${failures.join('\n  - ')}`);
}
