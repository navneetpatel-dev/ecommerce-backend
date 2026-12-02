import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { productReviewRevision } from '../productRevision';

describe('reviewed listing revision', () => {
  const product = { id: 'p', name: 'Lamp', variants: [{ id: 'a', price: '10.00', stock: 2, attributes: { Size: 'M' } }, { id: 'b', price: '20.00', stock: 3 }], images: [{ id: 'i', url: 'photo' }], secondaryCategories: [{ id: 'c' }] };
  it('is stable across join ordering, object key ordering, and stock-only changes', () => {
    assert.equal(productReviewRevision(product), productReviewRevision({ ...product, variants: [...product.variants].reverse().map((variant) => ({ ...variant, stock: 0 })) }));
  });
  it('changes when text, prices, option values, media or category membership changes', () => {
    for (const patch of [{ name: 'New lamp' }, { variants: [{ ...product.variants[0], price: '11.00' }] }, { variants: [{ ...product.variants[0], attributes: { Size: 'L' } }] }, { images: [{ id: 'i', url: 'new' }] }, { secondaryCategories: [] }]) {
      assert.notEqual(productReviewRevision(product), productReviewRevision({ ...product, ...patch }));
    }
  });
});
