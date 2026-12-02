import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { UniqueConstraintError } from 'sequelize';
import { parseProductsCsv } from '../products.csv';
import { CreateProductSchema } from '../products.dto';
import { withProductSlugRetry } from '../productNames';

describe('CSV boolean and header validation', () => {
  const product = { categoryId: '11111111-1111-4111-8111-111111111111', name: 'Mug', description: 'A mug', basePrice: 100 };
  it('accepts only explicit boolean tokens; blanks keep defaults', () => {
    for (const [input, expected] of [
      ['true', true],
      ['TRUE', true],
      ['1', true],
      ['false', false],
      ['FALSE', false],
      ['0', false],
      ['', undefined],
    ]) {
      const [row] = parseProductsCsv(`name,codEnabled\nMug,${input}`);
      assert.equal(row!.codEnabled, expected);
      assert.equal(CreateProductSchema.safeParse({ ...product, ...row }).success, true);
    }
    for (const value of ['truue', 'yes', 'no', '2']) {
      const [row] = parseProductsCsv(`name,codEnabled\nMug,${value}`);
      assert.equal(CreateProductSchema.safeParse({ ...product, ...row }).success, false);
    }
  });
  it('rejects repeated headers after trimming', () => {
    for (const header of ['name,basePrice,basePrice', 'name,basePrice, basePrice ']) {
      assert.throws(() => parseProductsCsv(`${header}\nMug,100,1`), /Duplicate CSV columns: basePrice/);
    }
  });
});

describe('slug conflict retry boundaries', () => {
  it('does not retry another unique constraint or ordinary failures', async () => {
    for (const error of [new UniqueConstraintError({ fields: { sku: 'taken' } }), new Error('audit unavailable')]) {
      let calls = 0;
      await assert.rejects(
        withProductSlugRetry(async () => {
          calls++;
          throw error;
        }),
        (actual) => actual === error,
      );
      assert.equal(calls, 1);
    }
  });
  it('caps retries on a persistent slug conflict', async () => {
    const error = new UniqueConstraintError({ fields: { slug: 'taken' } });
    let calls = 0;
    await assert.rejects(
      withProductSlugRetry(async () => {
        calls++;
        throw error;
      }),
      (actual) => actual === error,
    );
    assert.equal(calls, 5);
  });
});
