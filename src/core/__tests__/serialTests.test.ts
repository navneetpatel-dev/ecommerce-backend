import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

/**
 * Test files run side by side against one database. A price refresh covers the whole catalog, so
 * any file's refresh can send another file's above-MRP email, in its own process, before the
 * refresh that file is waiting for. Files that check for that email are `*.serial-test.ts`, which
 * `npm test` runs one at a time after the rest.
 */
const root = path.resolve(__dirname, '../../..');
const files = (readdirSync(path.join(root, 'src'), { recursive: true }) as string[]).filter((file) => file.includes('__tests__'));
const waitsForRefreshEmail = (file: string) => /['"]PRODUCT_ABOVE_MRP['"]/.test(readFileSync(path.join(root, 'src', file), 'utf8'));

describe('tests that must run alone', () => {
  it('are named so when they wait for an email a catalog-wide refresh sends', () => {
    const together = files.filter((file) => file.endsWith('.test.ts') && file !== path.join('core', '__tests__', 'serialTests.test.ts'));
    assert.deepEqual(together.filter(waitsForRefreshEmail), []);
  });

  it('are run by npm test, one at a time, after the others', () => {
    const { scripts } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    assert.match(scripts.test!, /\*\.test\.ts' && npm run test:serial$/);
    assert.match(scripts['test:serial']!, /--test-concurrency=1 .*\*\.serial-test\.ts'$/);
    assert.ok(files.some((file) => file.endsWith('.serial-test.ts')), 'the second run must have something to run');
  });
});
