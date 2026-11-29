import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { SKIP_ON_DEV_DB, rows, startCatalogWorld, type CatalogWorld, type Json, type TestCategory } from '../../../testHelpers/catalogFixtures';

/** A tax rule change says why, and every vendor whose listings it re-rates is told the old and new rate. */
let world: CatalogWorld;
let parent: TestCategory;
let child: TestCategory;
let names: { live: string; draft: string };
let ruleId: string;

const REASON = 'GST council notification 12/2026';

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const queued = (userId: string) =>
  rows<{ payload: Json }>(
    `SELECT payload FROM notification_logs WHERE "userId" = :id AND type = 'VENDOR_TAX_RATE_CHANGED' ORDER BY "createdAt"`,
    { id: userId },
  );
/** The emails queued so far; they are written after the response, so wait for the number expected. */
const mails = async (userId: string, expected = 0) => {
  for (let tries = 0; tries < 50 && (await queued(userId)).length < expected; tries += 1) await pause(100);
  await pause(300);
  return queued(userId);
};
const lines = (mail: { payload: Json }) => mail.payload.templateData.details.map((line: Json) => [line.label, line.value]);

describe('telling vendors about a tax change', { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => {
    world = await startCatalogWorld();
    parent = await world.category();
    child = await world.category({ parentId: parent.id });
    const live = await world.liveProduct(world.a, { categoryId: child.id });
    // A vendor with only a draft there has nothing on sale to re-rate.
    const draft = await world.draftProduct(world.b, { categoryId: child.id });
    names = { live: live.name, draft: draft.name };
  });
  after(async () => {
    await world.close();
  });

  const effective = async () =>
    world.expectStatus(await world.call('GET', `/tax/rules/effective?categoryId=${child.id}`, world.admin), 200, 'effective').data;

  it('needs a reason to create, change or delete a rule, but not to preview one', async () => {
    const without = await world.call('POST', '/tax/rules', world.admin, { categoryId: parent.id, gstPercentage: 28 });
    assert.equal(without.status, 422, without.text);
    assert.ok(without.error.details.fieldErrors.reason, without.text);
    const preview = await world.call('POST', '/tax/rules/impact', world.admin, { action: 'create', rule: { categoryId: parent.id, gstPercentage: 28 } });
    assert.equal(preview.status, 200, preview.text);
    assert.equal((await mails(world.a.owner.id)).length, 0);
  });

  it('tells the vendor the old and new rate, and audits the reason', async () => {
    const was = (await effective()).gstPercentage;
    const created = world.expectStatus(
      await world.call('POST', '/tax/rules', world.admin, { categoryId: parent.id, gstPercentage: 28, reason: REASON }), 201, 'create',
    );
    ruleId = created.data.id;
    const [mail, ...more] = await mails(world.a.owner.id, 1);
    assert.equal(more.length, 0);
    assert.equal(mail!.payload.templateData.reason, REASON);
    assert.equal(mail!.payload.templateData.count, 1);
    assert.deepEqual(lines(mail!), [[child.name, `${was}% → 28% · ${names.live}`]]);
    assert.equal((await mails(world.b.owner.id)).length, 0);
    const [audit] = await rows<{ metadata: Json }>(`SELECT metadata FROM audit_logs WHERE action = 'TAX_RULE_CREATED' AND "entityId" = :id`, { id: ruleId });
    assert.equal(audit!.metadata.reason, REASON);
  });

  it('says how a price band changes the rate, and stays quiet when no rate changes', async () => {
    world.expectStatus(await world.call('PATCH', `/tax/rules/${ruleId}`, world.admin, { hsnCode: '7323', reason: REASON }), 200, 'hsn only');
    assert.equal((await mails(world.a.owner.id, 1)).length, 1);
    world.expectStatus(
      await world.call('PATCH', `/tax/rules/${ruleId}`, world.admin, { gstPercentage: 5, priceBandThreshold: 1000, gstPercentageAbove: 18, reason: REASON }),
      200, 'band',
    );
    const latest = (await mails(world.a.owner.id, 2)).at(-1)!;
    assert.deepEqual(lines(latest), [[child.name, `28% → 5% (18% above ₹1,000.00) · ${names.live}`]]);
  });

  it('tells the vendor when deleting a rule puts the inherited rate back', async () => {
    assert.equal((await world.call('DELETE', `/tax/rules/${ruleId}`, world.admin)).status, 422);
    world.expectStatus(await world.call('DELETE', `/tax/rules/${ruleId}`, world.admin, { reason: REASON }), 204, 'delete');
    const now = (await effective()).gstPercentage;
    const latest = (await mails(world.a.owner.id, 3)).at(-1)!;
    assert.deepEqual(lines(latest), [[child.name, `5% (18% above ₹1,000.00) → ${now}% · ${names.live}`]]);
  });
});
