import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { sequelize } from '@database/models';
import { WishlistItem } from '@database/models/wishlistItem.model';
import { cartRepository } from '@modules/cart/cart.repository';
import { ProductVariant } from '@database/models/productVariant.model';
import { CartItem } from '@database/models/cartItem.model';
import { wishlistRepository } from '../wishlist.repository';
import { wishlistService } from '../wishlist.service';
import { ValidationError } from '@core/errors/ValidationError';
import { taxService } from '@modules/tax/tax.service';

describe('WishlistService.moveToCart stock clamp', () => {
  afterEach(() => {
    mock.restoreAll();
  });

  function stubMove(opts: { stock: number; cartQuantity: number }) {
    mock.method(sequelize, 'transaction', async (callback: (t: unknown) => Promise<unknown>) => {
      return callback({ LOCK: { UPDATE: 'UPDATE' } });
    });
    mock.method(wishlistRepository, 'findByUserId', async () => ({ id: 'wl-1' }));
    mock.method(
      WishlistItem,
      'findOne',
      async () =>
        ({
          id: 'wi-1',
          product: {
            status: 'LIVE',
            Category: { status: 'ACTIVE' },
            vendor: { status: 'APPROVED', kycVerified: true },
            variants: [{ id: 'var-1', stock: opts.stock, createdAt: new Date() }],
          },
          destroy: async () => undefined,
        }) as unknown as WishlistItem,
    );
    mock.method(cartRepository, 'findOrCreateByUser', async () => ({ id: 'cart-1' }));
    mock.method(
      ProductVariant,
      'findByPk',
      async (id: string) =>
        ({
          id,
          stock: opts.stock,
          price: 100,
          product: { status: 'LIVE', Category: { status: 'ACTIVE' }, vendor: { status: 'APPROVED', kycVerified: true } },
        }) as never,
    );

    const cartItem = {
      quantity: opts.cartQuantity,
      update: async (fields: { quantity: number }) => {
        cartItem.quantity = fields.quantity;
      },
    };
    mock.method(CartItem, 'findOne', async () => cartItem as unknown as CartItem);
    return cartItem;
  }

  it('does not increment past variant.stock and signals insufficient stock', async () => {
    stubMove({ stock: 2, cartQuantity: 2 });
    await assert.rejects(
      () => wishlistService.moveToCart('user-1', 'prod-1'),
      (err: unknown) => err instanceof ValidationError,
    );
  });

  it('increments to exactly variant.stock and not beyond', async () => {
    const cartItem = stubMove({ stock: 3, cartQuantity: 2 });
    await wishlistService.moveToCart('user-1', 'prod-1');
    assert.equal(cartItem.quantity, 3);
  });
});

describe('WishlistService.moveToCart variant choice', () => {
  afterEach(() => mock.restoreAll());

  it('adds the explicitly selected variant', async () => {
    mock.method(sequelize, 'transaction', async (callback: (t: unknown) => Promise<unknown>) => callback({ LOCK: { UPDATE: 'UPDATE' } }));
    mock.method(wishlistRepository, 'findByUserId', async () => ({ id: 'wl-1' }));
    mock.method(
      WishlistItem,
      'findOne',
      async () =>
        ({
          id: 'wi-1',
          product: {
            status: 'LIVE',
            Category: { status: 'ACTIVE' },
            vendor: { status: 'APPROVED', kycVerified: true },
            variants: [
              { id: 'oldest-dear', price: 899, stock: 3, createdAt: new Date('2026-01-01') },
              { id: 'cheap-sold-out', price: 499, stock: 0, createdAt: new Date('2026-02-01') },
              { id: 'cheap-in-stock', price: 599, stock: 2, createdAt: new Date('2026-03-01') },
            ],
          },
          destroy: async () => undefined,
        }) as unknown as WishlistItem,
    );
    mock.method(cartRepository, 'findOrCreateByUser', async () => ({ id: 'cart-1' }));
    mock.method(
      ProductVariant,
      'findByPk',
      async (id: string) =>
        ({
          id,
          stock: 3,
          price: 100,
          product: { status: 'LIVE', Category: { status: 'ACTIVE' }, vendor: { status: 'APPROVED', kycVerified: true } },
        }) as never,
    );
    mock.method(CartItem, 'findOne', async () => null);
    const created = mock.method(CartItem, 'create', async () => ({}) as never);

    await wishlistService.moveToCart('user-1', 'product-1', 'cheap-in-stock');

    assert.equal((created.mock.calls[0]?.arguments[0] as { variantId: string }).variantId, 'cheap-in-stock');
  });
});

describe('WishlistService.getWishlist price drop', () => {
  afterEach(() => {
    mock.restoreAll();
  });

  function item(priceAtAdd: string, basePrice: string, displayPrice: string) {
    return {
      get: () => ({
        id: `wi-${priceAtAdd}-${basePrice}`,
        productId: 'p-1',
        priceAtAdd,
        product: {
          id: 'p-1',
          status: 'ACTIVE',
          basePrice,
          displayPrice,
          reviewCount: '3',
          categoryId: 'c-1',
          compareAtPrice: null,
          images: [],
          variants: [],
          stock: 5,
          vendor: { id: 'v-1', status: 'APPROVED' },
        },
      }),
    };
  }

  it('returns the server-computed drop, or null when the price did not fall', async () => {
    mock.method(wishlistRepository, 'findByUserId', async () => ({ id: 'wl-1' }));
    mock.method(taxService, 'getGstRateRule', async () => ({ gstPercentage: 18, gstPriceBand: null }));
    mock.method(WishlistItem, 'findAll', async () => [item('1299.00', '999.50', '1179.41'), item('999.00', '1099.00', '1296.82')] as never);

    const { items } = await wishlistService.getWishlist('user-1');

    // Saved at ₹1,299 before GST (₹1,532.82 with 18%), now ₹1,179.41 with GST: the drop
    // is in the prices the customer sees.
    assert.equal(items[0]?.priceDropAmount, 353.41);
    assert.equal(items[0]?.product?.reviewCount, 3);
    assert.equal(items[1]?.priceDropAmount, null);
  });
});
