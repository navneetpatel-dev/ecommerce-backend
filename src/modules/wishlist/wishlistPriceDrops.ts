import { Op } from 'sequelize';
import { env } from '@config/env';
import { logger } from '@core/logger';
import { PRODUCT_STATUS } from '@core/constants/statuses';
import { isProductCustomerVisible } from '@core/catalog/customerVisibility';
import { PURCHASABLE_PRODUCT_INCLUDE } from '@core/catalog/purchasableInclude';
import type { ProductWithRelations } from '@core/catalog/productRelations';
import { NotificationLog } from '@database/models/notificationLog.model';
import { Product } from '@database/models/product.model';
import { ProductVariant } from '@database/models/productVariant.model';
import { User } from '@database/models/user.model';
import { Wishlist } from '@database/models/wishlist.model';
import { WishlistItem } from '@database/models/wishlistItem.model';
import { notificationsService } from '@modules/notifications/notifications.service';
import { inr } from '@modules/notifications/templates/blocks';
import { wishlistPriceDrop } from '@modules/pricing/displayMoney';
import { toPaise } from '@modules/pricing/money';
import { gstRuleResolver, priceWithRuleGst } from '@modules/tax/gstPricing';

const PAGE_SIZE = 500;

/** A saved item that costs less now than when it was saved; both prices include GST. */
export type PriceDrop = { userId: string; productId: string; name: string; slug: string; was: number; now: number };

type SavedItem = WishlistItem & { Wishlist?: Wishlist; product?: ProductWithRelations };
export type PriceDropOptions = { pageSize?: number };

/**
 * Every saved item, for shoppers who accept marketing mail, that has become cheaper and can
 * be bought right now. The saved price is before GST, so both sides get the category's tax
 * rule: the figures compared are the ones the shopper sees.
 */
export async function* wishlistPriceDrops({ pageSize = PAGE_SIZE }: PriceDropOptions = {}): AsyncGenerator<PriceDrop> {
  const ruleFor = gstRuleResolver();
  let after: string | null = null;
  for (;;) {
    const page = (await WishlistItem.findAll({
      where: after ? { id: { [Op.gt]: after } } : {},
      include: [
        {
          model: Wishlist,
          required: true,
          include: [{ model: User, required: true, attributes: ['id'], where: { emailMarketingConsent: true, emailSuppressed: false } }],
        },
        { model: Product, as: 'product', required: true, where: { status: PRODUCT_STATUS.LIVE }, include: PURCHASABLE_PRODUCT_INCLUDE },
      ],
      order: [['id', 'ASC']],
      limit: pageSize,
    })) as SavedItem[];
    if (page.length === 0) return;
    after = page[page.length - 1]!.id;

    const stocked = await ProductVariant.findAll({
      where: { productId: { [Op.in]: page.map((item) => item.productId) }, stock: { [Op.gt]: 0 }, aboveMrp: false },
      attributes: ['productId'],
    });
    const inStock = new Set(stocked.map((variant) => variant.productId));

    for (const item of page) {
      const { product, Wishlist: wishlist } = item;
      if (!wishlist?.userId || !product || !inStock.has(product.id)) continue;
      if (!isProductCustomerVisible(product, product.vendor)) continue;
      const rule = await ruleFor(product.categoryId);
      const was = priceWithRuleGst(rule, item.priceAtAdd);
      const now = priceWithRuleGst(rule, product.basePrice);
      if (now <= 0 || wishlistPriceDrop(was, now) === null) continue;
      yield { userId: wishlist.userId, productId: product.id, name: product.name, slug: product.slug, was, now };
    }
  }
}

/**
 * One email per saved item and price: a price that stays low is announced once, a lower one
 * again. A queued or failed alert belongs to the recovery sweep, so it is never re-queued here.
 */
export async function processWishlistPriceDrops(options: PriceDropOptions = {}): Promise<number> {
  const base = env.CLIENT_URL.replace(/\/$/, '');
  let sent = 0;
  for await (const drop of wishlistPriceDrops(options)) {
    try {
      const referenceId = `${drop.productId}:at-${toPaise(drop.now)}`;
      const told = await NotificationLog.count({
        where: { userId: drop.userId, type: 'PRICE_DROP_ALERT', referenceType: 'Product', referenceId },
      });
      if (told > 0) continue;
      const log = await notificationsService.sendPriceDropAlert(drop.userId, referenceId, {
        productName: drop.name,
        price: drop.now,
        productUrl: `${base}/products/${drop.slug}`,
        details: [{ label: 'You saved it at', value: inr(drop.was) }, { label: 'Now', value: inr(drop.now), strong: true }],
      });
      if (log) sent += 1;
    } catch (error) {
      // One shopper's email must not stop the rest.
      logger.warn('Price drop email failed', { productId: drop.productId, userId: drop.userId, error: error instanceof Error ? error.message : error });
    }
  }
  return sent;
}
