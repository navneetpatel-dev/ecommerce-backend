import assert from 'node:assert/strict';
import { s3Client } from '@config/s3';
import { importImages } from './importImageFixture';
import { after, before, describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import ExcelJS from 'exceljs';
import { startCatalogWorld, SKIP_ON_DEV_DB, rows, unique } from '../../../testHelpers/catalogFixtures';
import { processImportStep } from '../imports/import.worker';
import { writeImportGroup } from '../imports/import.writer';
import { sequelize, ProductVariant, Product } from '@database/models';
import { parseCsvRecords } from '@core/csv/parseCsv';
import { parseProductsCsv } from '../products.csv';
import { readImportSource } from '../imports/import.source';
import { templateWorkbook } from '../imports/import.template';
import type { ImportSession } from '../imports/import.types';

describe('Product import sessions over real HTTP', { skip: SKIP_ON_DEV_DB }, () => {
  let w: Awaited<ReturnType<typeof startCatalogWorld>>;
  before(async () => {
    w = await startCatalogWorld();
  });
  after(async () => {
    await w?.close();
  });
  const source = async (csv: string, actor: { token: string }, vendorId?: string) => {
    const form = new FormData();
    form.append('file', new Blob([csv], { type: 'text/csv' }), 'products.csv');
    if (vendorId) form.append('vendorId', vendorId);
    const res = await fetch(`${w.base}/products/imports`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${actor.token}` },
      body: form,
    });
    return { status: res.status, body: (await res.json()) as { data: ImportSession; error?: unknown } };
  };
  const validate = (session: ImportSession, actor = w.a.owner, extra = {}) =>
    w.call('POST', `/products/imports/${session.id}/validate`, actor, {
      revision: session.data.revision,
      mapping: session.data.mapping,
      assets: [],
      allowIncomplete: true,
      imageOverrides: {},
      ...extra,
    });
  const wait = async (id: string, actor = w.a.owner) => {
    for (let i = 0; i < 20; i++) {
      await processImportStep();
      const result = await w.call('GET', `/products/imports/${id}`, actor);
      if (result.data.status === 'COMPLETED') return result.data as ImportSession;
    }
    throw new Error('Import did not complete');
  };
  it('groups variants, previews taxes, creates drafts once, and keeps job results private', async () => {
    const cat = await w.category();
    const key = unique();
    const csv = `productKey,name,description,category,price,mrp,sku,stock,options\ntee,Import ${key},Cotton tee,${cat.slug},100,500,RED-${key},4,Colour: Red\ntee,,,,200,,BLUE-${key},6,Colour: Blue`;
    const created = await source(csv, w.a.owner);
    assert.equal(created.status, 201);
    const session = created.body.data;
    assert.equal((await w.call('GET', `/products/imports/${session.id}`, w.b.owner)).status, 404);
    const preview = await validate(session);
    assert.equal(preview.status, 200, preview.text);
    assert.equal(preview.data.data.groups.length, 1);
    assert.equal(preview.data.data.groups[0].status, 'READY');
    assert.equal(preview.data.data.groups[0].variants.length, 2);
    assert.equal(preview.data.data.groups[0].displayPrices.length, 2);
    const job = preview.data as ImportSession;
    assert.equal(
      (await w.call('POST', `/products/imports/${job.id}/commit`, w.a.owner, { revision: job.data.revision, allowPartial: false })).status,
      200,
    );
    const done = await wait(job.id);
    assert.equal(done.data.groups[0]!.status, 'CREATED', JSON.stringify(done.data.groups));
    const productId = done.data.groups[0]!.productId!;
    const product = await w.call('GET', `/products/${productId}`, w.a.owner);
    assert.equal(product.data.status, 'DRAFT');
    assert.equal(product.data.variants.length, 2);
    assert.equal(product.data.basePrice, 100);
    await w.call('POST', `/products/imports/${job.id}/commit`, w.a.owner, { revision: job.data.revision, allowPartial: false });
    assert.equal((await rows('SELECT id FROM products WHERE name=:name', { name: `Import ${key}` })).length, 1);
    assert.equal((await w.call('GET', `/products/${productId}?view=shop`, w.admin)).status, 404);
  });
  it('Super Admin chooses a vendor and retains platform provenance and audit', async () => {
    const cat = await w.category();
    const key = unique();
    assert.equal((await source('productKey,name\na,b', w.admin)).status, 422);
    const created = await source(
      `productKey,name,description,category,price,sku\n${key},Assisted ${key},Description,${cat.slug},100,SA-${key}`,
      w.admin,
      w.b.id,
    );
    assert.equal(created.status, 201);
    const preview = await validate(created.body.data, w.admin);
    assert.equal(preview.status, 200, preview.text);
    await w.call('POST', `/products/imports/${preview.data.id}/commit`, w.admin, { revision: preview.data.data.revision });
    const done = await wait(preview.data.id, w.admin);
    const id = done.data.groups[0]!.productId!;
    const detail = await w.call('GET', `/products/${id}`, w.admin);
    assert.equal(detail.data.vendorId, w.b.id);
    assert.equal(detail.data.listedByPlatform, true);
    assert.equal(detail.data.createdBy, w.admin.id);
    assert.equal((await rows(`SELECT id FROM audit_logs WHERE "entityId"=:id AND action='PRODUCT_CREATED_ON_BEHALF'`, { id })).length, 1);
    assert.equal((await source('productKey,name\na,b', w.a.owner, w.b.id)).status, 422);
  });
  it('reports source positions and blocks bad options, prices, booleans and unresolved images', async () => {
    const cat = await w.category();
    const key = unique();
    const created = await source(
      `productKey,name,description,category,price,sku,images,codEnabled\n\n${key},Broken ${key},"First\nsecond",${cat.slug},100.001,BAD-${key},missing.jpg,maybe`,
      w.a.owner,
    );
    assert.equal(created.status, 201);
    const preview = await validate(created.body.data);
    assert.equal(preview.status, 200, preview.text);
    const group = preview.data.data.groups[0];
    assert.equal(group.status, 'BLOCKED');
    assert.ok(group.issues.every((issue: { line: number }) => issue.line === 3));
    assert.ok(group.issues.some((issue: { field: string }) => issue.field === 'images'));
    const report = await fetch(`${w.base}/products/imports/${created.body.data.id}/errors`, {
      headers: { Authorization: `Bearer ${w.a.owner.token}` },
    });
    assert.match(await report.text(), /CSV,3,/);
    assert.equal(
      (await w.call('POST', `/products/imports/${created.body.data.id}/commit`, w.a.owner, { revision: preview.data.data.revision }))
        .status,
      422,
    );
  });
  it('rejects malformed CSV before creating a session or catalog rows', async () => {
    const bad = await source('productKey,name,description\np,Name,"never closed\nnext,row,description', w.a.owner);
    assert.equal(bad.status, 422);
    assert.throws(() => parseCsvRecords('a,b\n1,"x'), /not closed/);
  });
  it('parses multiline data and preserves original lines in legacy imports', () => {
    const records = parseCsvRecords('a,b\n\n1,"line\nline"\n2,end');
    assert.deepEqual(
      records.map((r) => r.line),
      [1, 3, 5],
    );
    const parsed = parseProductsCsv('name,description\n\nName,"line\nline"');
    assert.equal(parsed[0]!.sourceLine, 3);
  });
  it('supports XLSX templates and refuses formulas', async () => {
    const bytes = Buffer.from(await templateWorkbook());
    const file = { originalname: 'products.xlsx', buffer: bytes, size: bytes.length } as Express.Multer.File;
    const parsed = await readImportSource(file);
    assert.equal(parsed.sheet, 'Products');
    assert.equal(parsed.rows.length, 2);
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Products');
    sheet.addRow(['productKey', 'name']);
    sheet.addRow(['p', { formula: '1+1' }]);
    const formulas = Buffer.from(await workbook.xlsx.writeBuffer());
    await assert.rejects(() => readImportSource({ ...file, buffer: formulas, size: formulas.length }), /replace formulas/);
  });
  it('rolls back a parent and all earlier options when a later option cannot be written', async () => {
    const cat = await w.category();
    const key = unique();
    const product = {
      categoryId: cat.id,
      secondaryCategoryIds: [],
      name: `Rollback ${key}`,
      description: 'Description',
      basePrice: 100,
      tags: [],
      highlights: [],
      specs: {},
    };
    const variant = { sku: `ROLL-${key}`, price: 100, stock: 1, lowStockAt: 5, attributes: { Colour: 'Red' } };
    const session: ImportSession = {
      id: randomUUID(),
      actorId: w.a.owner.id,
      vendorId: w.a.id,
      status: 'RUNNING',
      createdAt: new Date(),
      updatedAt: new Date(),
      data: {
        source: { filename: '', sheet: '', headers: [], rows: [] },
        mapping: {},
        assets: [],
        groups: [],
        revision: 1,
        allowIncomplete: true,
        onBehalf: false,
        impersonatedBy: null,
        unusedAssets: [],
        imageOverrides: {},
      },
    };
    await assert.rejects(() =>
      sequelize.transaction((t) =>
        writeImportGroup(
          session,
          {
            key,
            category: cat.slug,
            name: product.name,
            lines: [2],
            status: 'READY',
            product,
            variants: [variant, { ...variant, attributes: { Colour: 'Blue' } }],
            images: [],
            issues: [],
            warnings: [],
            displayPrices: [],
          },
          t,
        ),
      ),
    );
    assert.equal(await Product.count({ where: { name: product.name }, paranoid: false }), 0);
    assert.equal(await ProductVariant.count({ where: { sku: variant.sku }, paranoid: false }), 0);
  });
  it('keeps successful groups while a corrected source retries only the remaining group', async () => {
    const cat = await w.category();
    const key = unique();
    const header = 'productKey,name,description,category,price,sku';
    const first = `good,Good ${key},Description,${cat.slug},100,GOOD-${key}`;
    const created = await source(`${header}\n${first}\nbad,Bad ${key},Description,${cat.slug},oops,BAD-${key}`, w.a.owner);
    const checked = await validate(created.body.data);
    assert.equal(checked.status, 200, checked.text);
    assert.equal(checked.data.data.groups.filter((g: { status: string }) => g.status === 'BLOCKED').length, 1);
    await w.call('POST', `/products/imports/${checked.data.id}/commit`, w.a.owner, {
      revision: checked.data.data.revision,
      allowPartial: true,
    });
    const partial = await wait(checked.data.id);
    assert.equal(partial.data.groups.filter((g) => g.status === 'CREATED').length, 1);
    const form = new FormData();
    form.append('file', new Blob([`${header}\n${first}\nbad,Bad ${key},Description,${cat.slug},100,BAD-${key}`]), 'corrected.csv');
    const replaced = await fetch(`${w.base}/products/imports/${partial.id}/file`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${w.a.owner.token}` },
      body: form,
    });
    assert.equal(replaced.status, 200);
    const next = (await replaced.json()).data as ImportSession;
    const revalidated = await validate(next);
    assert.equal(revalidated.status, 200, revalidated.text);
    await w.call('POST', `/products/imports/${next.id}/commit`, w.a.owner, { revision: revalidated.data.data.revision });
    const done = await wait(next.id);
    assert.equal(done.data.groups.filter((g) => g.status === 'CREATED').length, 2);
    assert.equal((await rows('SELECT id FROM products WHERE name=:name', { name: `Good ${key}` })).length, 1);
  });
  it('matches uploaded image files to product and variant references without image URLs in the source', async (t) => {
    const cat = await w.category();
    const key = unique();
    const created = await source(
      `productKey,name,description,category,price,sku,images,variantImages\np,Images ${key},Description,${cat.slug},100,IMAGE-${key},front.jpg,red.jpg`,
      w.a.owner,
    );
    const assets = await importImages(w.a.owner.id, created.body.data.id);
    if (s3Client) {
      t.mock.method(s3Client, 'send', async () => ({
        ContentType: 'image/jpeg',
        Body: { transformToByteArray: async () => Buffer.from([0xff, 0xd8, 0xff, 0xe0]) },
      }));
    }
    const uploaded = await w.call('PATCH', `/products/imports/${created.body.data.id}/assets`, w.a.owner, {
      revision: created.body.data.data.revision,
      assets,
    });
    assert.equal(uploaded.status, 200, uploaded.text);
    const checked = await validate(uploaded.data, w.a.owner, { assets, allowIncomplete: false });
    assert.equal(checked.status, 200, checked.text);
    assert.equal(checked.data.data.groups[0].images[1].sku, `IMAGE-${key}`);
    await w.call('POST', `/products/imports/${checked.data.id}/commit`, w.a.owner, { revision: checked.data.data.revision });
    const done = await wait(checked.data.id);
    const detail = await w.call('GET', `/products/${done.data.groups[0]!.productId}`, w.a.owner);
    assert.equal(detail.data.images.length, 2);
    assert.equal(detail.data.images.find((image: { isPrimary: boolean }) => image.isPrimary).url, assets[0]!.url);
    assert.equal(detail.data.images.find((image: { variantId?: string }) => image.variantId).variantId, detail.data.variants[0].id);
    assert.equal(
      (await w.call('PATCH', `/products/imports/${created.body.data.id}/assets`, w.b.owner, { revision: 1, assets })).status,
      404,
    );
  });
  it('cancels pending groups and resumes durable queued work after a worker restart', async () => {
    const cat = await w.category();
    const key = unique();
    const created = await source(
      `productKey,name,description,category,price,sku\np,Cancelled ${key},Description,${cat.slug},100,CANCEL-${key}`,
      w.a.owner,
    );
    const checked = await validate(created.body.data);
    assert.equal(checked.status, 200);
    await rows(
      `UPDATE product_import_sessions SET status='QUEUED', data=jsonb_set(data, '{groups,0,status}', '"PENDING"') WHERE id=:id RETURNING id`,
      { id: checked.data.id },
    );
    const cancelled = await w.call('POST', `/products/imports/${checked.data.id}/cancel`, w.a.owner, {});
    assert.equal(cancelled.data.status, 'CANCELLED');
    await processImportStep();
    assert.equal(await Product.count({ where: { name: `Cancelled ${key}` } }), 0);
    const again = await validate(cancelled.data);
    assert.equal(again.status, 200);
    await rows(
      `UPDATE product_import_sessions SET status='QUEUED', data=jsonb_set(data, '{groups,0,status}', '"PENDING"') WHERE id=:id RETURNING id`,
      { id: checked.data.id },
    );
    const done = await wait(checked.data.id);
    assert.equal(done.data.groups[0]!.status, 'CREATED');
  });
});
