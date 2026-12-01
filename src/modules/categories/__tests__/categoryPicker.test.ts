import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildPickerList, listCategoriesForPicker } from '../categoryPicker';
import { Category } from '@database/models/category.model';
import { taxService } from '@modules/tax/tax.service';
import { CategoryPickerQuerySchema } from '../categories.dto';

const cat = (id: string, name: string, parentId: string | null, over: Record<string, unknown> = {}) =>
  ({
    id,
    name,
    parentId,
    imageUrl: null,
    displayOrder: 0,
    status: 'ACTIVE',
    ...over,
  }) as never;
const rates = new Map([
  ['home', { gstPercentage: 12, priceBandThreshold: null, gstPercentageAbove: null }],
  ['shoes', { gstPercentage: 5, priceBandThreshold: 1000, gstPercentageAbove: 12 }],
]);

const tree = [
  cat('home', 'Home & Kitchen', null, { displayOrder: 1 }),
  cat('cook', 'Cookware', 'home'),
  cat('pans', 'Frying Pans', 'cook'),
  cat('stor', 'Storage', 'home'),
  cat('apparel', 'Apparel', null, { displayOrder: 2 }),
  cat('tops', 'Tops', 'apparel'),
  cat('shoes', 'Footwear', null, { displayOrder: 3 }),
];

describe('buildPickerList', () => {
  it('walks the tree depth first: parents before children, siblings by order then name, with depth', () => {
    const list = buildPickerList(tree, rates, {});
    assert.deepEqual(
      list.map((row) => [row.name, row.depth]),
      [
        ['Home & Kitchen', 0],
        ['Cookware', 1],
        ['Frying Pans', 2],
        ['Storage', 1],
        ['Apparel', 0],
        ['Tops', 1],
        ['Footwear', 0],
      ],
    );
    assert.ok(list.every((row) => row.path === null));
  });

  it('each item carries its GST (default 18% when the rates have none)', () => {
    const list = buildPickerList(tree, rates, {});
    assert.equal(list.find((row) => row.id === 'home')!.gstPercentage, 12);
    assert.equal(list.find((row) => row.id === 'apparel')!.gstPercentage, 18);
    const shoes = list.find((row) => row.id === 'shoes')!;
    assert.deepEqual([shoes.gstPercentage, shoes.priceBandThreshold, shoes.gstPercentageAbove], [5, 1000, 12]);
  });

  it('archived categories and their descendants are left out', () => {
    const list = buildPickerList(
      [cat('a', 'Old', null, { status: 'ARCHIVED' }), cat('b', 'Child of old', 'a'), cat('c', 'Fine', null)],
      rates,
      {},
    );
    assert.deepEqual(
      list.map((row) => row.name),
      ['Fine'],
    );
    assert.equal(list[0]!.depth, 0);
  });

  it('a search lists matches flat with where they sit, case-insensitively', () => {
    const list = buildPickerList(tree, rates, { search: 'PAN' });
    assert.deepEqual(
      list.map((row) => [row.name, row.depth, row.path]),
      [['Frying Pans', 0, 'Home & Kitchen › Cookware']],
    );
    assert.deepEqual(buildPickerList(tree, rates, { search: 'zzz' }), []);
  });

  it('looks one category up by id (the closed field needs its name), only if it is active', () => {
    assert.deepEqual(
      buildPickerList(tree, rates, { id: 'tops' }).map((row) => [row.name, row.path]),
      [['Tops', 'Apparel']],
    );
    assert.deepEqual(buildPickerList([cat('x', 'Gone', null, { status: 'ARCHIVED' })], rates, { id: 'x' }), []);
  });

  it('a parent cycle cannot hang it', () => {
    const list = buildPickerList([cat('a', 'A', 'b'), cat('b', 'B', 'a')], rates, {});
    assert.ok(list.length <= 2);
  });

  it('is stable: the same input gives the same order, so pages never repeat', () => {
    const twins = [cat('b', 'Same', null), cat('a', 'Same', null)];
    assert.deepEqual(
      buildPickerList(twins, rates, {}).map((row) => row.id),
      buildPickerList([...twins].reverse(), rates, {}).map((row) => row.id),
    );
  });
  it('browses one level at a time with paths, active child counts and no deeper descendants', () => {
    const roots = buildPickerList(tree, rates, { parentId: 'root' });
    assert.deepEqual(
      roots.map((row) => [row.id, row.childCount]),
      [
        ['home', 2],
        ['apparel', 1],
        ['shoes', 0],
      ],
    );
    const children = buildPickerList(tree, rates, { parentId: 'home' });
    assert.deepEqual(
      children.map((row) => row.id),
      ['cook', 'stor'],
    );
    assert.deepEqual(children[0]!.ancestors, [{ id: 'home', name: 'Home & Kitchen' }]);
    assert.equal(children[0]!.path, 'Home & Kitchen');
    assert.equal(children[0]!.childCount, 1);
    assert.deepEqual(buildPickerList(tree, rates, { parentId: 'unknown' }), []);
  });

  it('reaches arbitrary nesting and supplies ancestry when a global search finds a deep category', () => {
    const deep = [...tree, cat('steel', 'Steel pans', 'pans'), cat('small', 'Small steel pans', 'steel')];
    assert.deepEqual(
      buildPickerList(deep, rates, { parentId: 'steel' }).map((row) => row.id),
      ['small'],
    );
    const match = buildPickerList(deep, rates, { search: 'Small steel' })[0]!;
    assert.equal(match.path, 'Home & Kitchen › Cookware › Frying Pans › Steel pans');
    assert.equal(match.ancestors.length, 4);
    assert.equal(match.parentId, 'steel');
  });

  it('does not list archived branches or their descendants', () => {
    const rows = [cat('parent', 'Parent', null), cat('off', 'Off', 'parent', { status: 'ARCHIVED' }), cat('orphan', 'Orphan', 'off')];
    const roots = buildPickerList(rows, rates, { parentId: 'root' });
    assert.deepEqual(
      roots.map((row) => row.name),
      ['Parent'],
    );
    assert.equal(roots.find((row) => row.id === 'parent')!.childCount, 0);
    assert.equal(
      roots.find((row) => row.id === 'orphan'),
      undefined,
    );
  });
});

describe('category picker pagination', () => {
  it('pages the chosen level and reports its total without mixing in descendants', async (t) => {
    const rows = [...tree, cat('more', 'Another child', 'home')];
    t.mock.method(Category, 'findAll', async () => rows);
    t.mock.method(taxService, 'categoryGstRates', async () => []);
    const first = await listCategoriesForPicker({ page: 1, limit: 2, parentId: 'home' });
    const second = await listCategoriesForPicker({ page: 2, limit: 2, parentId: 'home' });
    assert.deepEqual(
      first.categories.map((row) => row.id),
      ['more', 'cook'],
    );
    assert.deepEqual(
      second.categories.map((row) => row.id),
      ['stor'],
    );
    assert.deepEqual(second.pagination, { page: 2, limit: 2, total: 3, totalPages: 2 });
    const roots = await listCategoriesForPicker({ page: 2, limit: 2, parentId: 'root' });
    assert.deepEqual(
      roots.categories.map((row) => row.id),
      ['shoes'],
    );
    assert.equal(roots.pagination.total, 3);
    const found = await listCategoriesForPicker({ page: 1, limit: 1, search: 'Pans' });
    assert.deepEqual(
      found.categories.map((row) => row.id),
      ['pans'],
    );
    assert.equal(found.categories[0]!.path, 'Home & Kitchen › Cookware');
  });

  it('accepts root or a category UUID and rejects invalid parent ids and paging', () => {
    assert.equal(CategoryPickerQuerySchema.parse({ parentId: 'root' }).parentId, 'root');
    assert.equal(CategoryPickerQuerySchema.safeParse({ parentId: '11111111-2222-4333-8444-555555555555' }).success, true);
    assert.equal(CategoryPickerQuerySchema.safeParse({ parentId: 'invalid' }).success, false);
    assert.equal(CategoryPickerQuerySchema.safeParse({ page: 0 }).success, false);
    assert.equal(CategoryPickerQuerySchema.safeParse({ limit: 51 }).success, false);
  });
});
