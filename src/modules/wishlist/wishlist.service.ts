import { ProductVariant } from '@database/models/productVariant.model';
import { loadAddableVariant } from '@modules/cart/assertAddable';
import { NotFoundError } from '@core/errors/NotFoundError';
import { ValidationError } from '@core/errors/ValidationError';
import { wishlistRepository } from './wishlist.repository';
import { WishlistItem } from '@database/models/wishlistItem.model';
import { Product } from '@database/models/product.model';
import { PURCHASABLE_PRODUCT_INCLUDE } from '@core/catalog/purchasableInclude';
import { markProductAboveMrp } from '@modules/tax/markAboveMrp';
import { approvedReviewCountAttribute } from '@modules/products/products.repository';
import { toShopperProduct } from '@modules/products/productPublicFields';
import { shopperStock } from '@core/constants/stock';
import { CartItem } from '@database/models/cartItem.model';
import { cartRepository } from '@modules/cart/cart.repository';
import { sequelize } from '@database/models';
import { ERROR_MESSAGES } from '@core/constants/errors';
import { resolveItemAvailability, isProductCustomerVisible } from '@core/catalog/customerVisibility';
import { productDiscountPercent, productShowMrp, wishlistPriceDrop } from '@modules/pricing/displayMoney';
import { roundMoney } from '@modules/pricing/money';
import { MAX_CART_LINE_QUANTITY } from '@modules/cart/cart.constants';
import { gstRuleResolver, priceWithRuleGst } from '@modules/products/products.service';
import { toPlain, type PlainRow } from '@core/repository/toPlain';
import type { PlainProduct, ProductWithRelations } from '@core/catalog/productRelations';

function mapWishlistProduct(product: Product | null | undefined) {
  if (!product) return null;
  const plain = toPlain<PlainProduct>(product);
  const primaryImage = plain.images?.find((img) => img.isPrimary)?.url || plain.images?.[0]?.url || '';
  // Only options that may be sold (within the MRP) make a saved product available.
  const sellable = (plain.variants ?? []).filter((variant) => !(variant as { aboveMrp?: boolean }).aboveMrp);
  const stockFromVariants = sellable.reduce((sum: number, variant) => sum + Number(variant.stock ?? 0), 0);
  const vendor = plain.vendor ?? plain.Vendor ?? null;
  const stock = Number(plain.stock ?? stockFromVariants);
  const basePrice = roundMoney(plain.basePrice);
  // The GST-inclusive price customers see; the MRP includes GST, so "% off" uses it.
  const displayPrice = plain.displayPrice != null ? roundMoney(plain.displayPrice) : basePrice;
  const variantPrices = sellable.map((variant) => Number(variant.price ?? 0));
  const priceRangeMax = variantPrices.length ? roundMoney(Math.max(basePrice, ...variantPrices)) : basePrice;
  const compareAtPrice = plain.compareAtPrice == null ? null : roundMoney(plain.compareAtPrice);
  const { isAvailable, unavailableReason } = resolveItemAvailability({
    product: plain,
    vendor,
    stock,
    quantity: 1,
    removed: Boolean(product.deletedAt),
  });
  // A shopper's view: none of the team's fields.
  const { deletedAt: _deletedAt, ...shown } = toShopperProduct(plain) as typeof plain & { deletedAt?: unknown };

  const variants = ((shown.variants ?? []) as Array<{ price?: unknown; stock?: unknown }>).map((variant) => ({
    ...variant,
    price: Number(variant.price ?? 0),
    stock: Number(variant.stock ?? 0),
  }));

  return {
    ...shown,
    variants,
    basePrice,
    displayPrice,
    compareAtPrice,
    discountPercent: productDiscountPercent(displayPrice, compareAtPrice),
    showMrp: productShowMrp(displayPrice, compareAtPrice),
    priceRangeMax,
    hasPriceRange: priceRangeMax > basePrice,
    avgRating: Number(plain.avgRating ?? 0),
    reviewCount: Number(plain.reviewCount ?? 0),
    stock: shopperStock(stock),
    imageUrl: primaryImage,
    isWishlisted: true,
    vendor: vendor
      ? {
          id: String(vendor.id),
          businessName: vendor.businessName,
          slug: vendor.slug,
          logoUrl: vendor.logoUrl ?? null,
        }
      : null,
    isAvailable,
    unavailableReason,
  };
}

export class WishlistService {
  async getWishlist(userId: string) {
    const wishlist = await wishlistRepository.findByUserId(userId);
    if (!wishlist) {
      return { items: [] };
    }

    // Unscoped product/vendor, deleted ones included — report availability instead of silently dropping rows.
    const items = await WishlistItem.findAll({
      where: { wishlistId: wishlist.id },
      include: [
        {
          model: Product,
          as: 'product',
          paranoid: false,
          attributes: { include: [approvedReviewCountAttribute('product')] },
          include: ['images', 'variants', ...PURCHASABLE_PRODUCT_INCLUDE],
        },
      ],
    });

    // Whether every option of a saved product is above its MRP, by the tax rule as it is now.
    for (const item of items) await markProductAboveMrp((item as WishlistItem & { product?: Product }).product);

    const ruleFor = gstRuleResolver();
    return {
      items: await Promise.all(
        items.map(async (item) => {
          const plain = toPlain<PlainRow<WishlistItem, { product?: Product | null }>>(item);
          const product = mapWishlistProduct(plain.product);
          const priceAtAdd = roundMoney(plain.priceAtAdd);
          // The saved price is before GST; the drop is shown in the GST-inclusive prices
          // the customer sees.
          const priceDropAmount =
            product && !(item as WishlistItem & { product?: Product }).product?.deletedAt
              ? wishlistPriceDrop(priceWithRuleGst(await ruleFor(product.categoryId), priceAtAdd), product.displayPrice)
              : null;
          return {
            id: plain.id,
            productId: plain.productId,
            priceAtAdd,
            priceDropAmount,
            isAvailable: product?.isAvailable ?? false,
            unavailableReason: product?.unavailableReason ?? null,
            product,
          };
        }),
      ),
    };
  }

  async addToWishlist(userId: string, productId: string) {
    return sequelize.transaction(async (t) => {
      const product = await Product.findByPk(productId, {
        include: PURCHASABLE_PRODUCT_INCLUDE,
        transaction: t,
      });
      if (!product) throw new NotFoundError('Product');
      const vendor = (product as ProductWithRelations).vendor;
      if (!isProductCustomerVisible(product, vendor)) {
        throw new NotFoundError('Product');
      }

      const wishlist = await wishlistRepository.findOrCreateByUserId(userId);

      // Include soft-deleted rows — unique (wishlistId, productId) survives soft delete
      const existing = await WishlistItem.findOne({
        where: { wishlistId: wishlist.id, productId },
        paranoid: false,
        transaction: t,
      });

      if (existing && !existing.deletedAt) {
        throw new ValidationError(ERROR_MESSAGES.WISHLIST_ALREADY_HAS_PRODUCT);
      }

      if (existing?.deletedAt) {
        await existing.restore({ transaction: t });
        await existing.update({ priceAtAdd: Number(product.basePrice) }, { transaction: t });
        return existing;
      }

      const item = await WishlistItem.create(
        {
          wishlistId: wishlist.id,
          productId,
          priceAtAdd: Number(product.basePrice),
        },
        { transaction: t },
      );

      return item;
    });
  }

  async removeFromWishlist(userId: string, productId: string) {
    return sequelize.transaction(async (t) => {
      const wishlist = await wishlistRepository.findByUserId(userId);
      if (!wishlist) throw new NotFoundError('Wishlist');

      const item = await WishlistItem.findOne({
        where: { wishlistId: wishlist.id, productId },
        transaction: t,
      });

      if (!item) throw new NotFoundError('Wishlist item');

      await item.destroy({ transaction: t });
    });
  }

  async moveToCart(userId: string, productId: string, variantId?: string) {
    return sequelize.transaction(async (t) => {
      const wishlist = await wishlistRepository.findByUserId(userId);
      if (!wishlist) throw new NotFoundError('Wishlist');

      const wishlistItemResult = await WishlistItem.findOne({
        where: { wishlistId: wishlist.id, productId },
        include: [
          {
            model: Product,
            as: 'product',
            include: [...PURCHASABLE_PRODUCT_INCLUDE, { model: ProductVariant, as: 'variants' }],
          },
        ],
        transaction: t,
      });

      if (!wishlistItemResult) throw new NotFoundError('Wishlist item');

      const wishlistItem = wishlistItemResult as WishlistItem & { product?: ProductWithRelations | null };
      const product = wishlistItem.product;
      const vendor = product?.vendor ?? product?.Vendor ?? null;
      if (!product || !isProductCustomerVisible(product, vendor)) {
        throw new NotFoundError('Product');
      }
      await markProductAboveMrp(product);

      // A multi-option product requires the customer's explicit selection.
      const variants = (product.variants ?? [])
        .slice()
        .sort((a, b) => Number(a.price) - Number(b.price) || new Date(a.createdAt ?? 0).getTime() - new Date(b.createdAt ?? 0).getTime());
      if (variants.length === 0) {
        throw new ValidationError(ERROR_MESSAGES.WISHLIST_NO_VARIANTS);
      }
      if (!variantId && variants.length > 1) throw new ValidationError('Choose a product option before moving it to your cart.');
      let variant = variantId ? variants.find((v) => v.id === variantId) : variants[0];
      if (!variant) {
        throw new ValidationError(ERROR_MESSAGES.INSUFFICIENT_STOCK);
      }

      // Add to cart
      const cart = await cartRepository.findOrCreateByUser(userId, t, { lock: true });
      const saved = await WishlistItem.findOne({ where: { wishlistId: wishlist.id, productId }, transaction: t, lock: t.LOCK.UPDATE });
      if (!saved) throw new NotFoundError('Wishlist item');
      variant = await loadAddableVariant(variant.id, 1, t);

      const existingCartItem = await CartItem.findOne({
        where: { cartId: cart.id, variantId: variant.id },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });

      if (existingCartItem) {
        if (existingCartItem.quantity >= Math.min(Number(variant.stock), MAX_CART_LINE_QUANTITY))
          throw new ValidationError(ERROR_MESSAGES.INSUFFICIENT_STOCK);
        await existingCartItem.update({ quantity: existingCartItem.quantity + 1 }, { transaction: t });
      } else {
        // Create new cart item
        await CartItem.create(
          {
            cartId: cart.id,
            variantId: variant.id,
            quantity: 1,
          },
          { transaction: t },
        );
      }

      // Remove from wishlist
      await saved.destroy({ transaction: t });

      return (
        existingCartItem ??
        (await CartItem.findOne({
          where: { cartId: cart.id, variantId: variant.id },
          transaction: t,
        }))
      );
    });
  }
}

export const wishlistService = new WishlistService();
