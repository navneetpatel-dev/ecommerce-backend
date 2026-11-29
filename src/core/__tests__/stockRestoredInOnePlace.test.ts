import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const ROOT = path.resolve(__dirname, '../..');

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) return entry === '__tests__' ? [] : sources(full);
    return full.endsWith('.ts') ? [full] : [];
  });
}

const offenders = (pattern: RegExp, allowed: string[]) =>
  sources(ROOT)
    .filter((file) => !allowed.some((name) => file.endsWith(name)))
    .filter((file) => pattern.test(readFileSync(file, 'utf8')))
    .map((file) => path.relative(ROOT, file));

describe('stock given back', () => {
  it('goes through restoreStock only, so waiting shoppers are always told', () => {
    // The ledger is what moves stock; only restoreStock may ask it to add.
    assert.deepEqual(offenders(/increment\(\s*'stock'/, ['inventory/stockLedger.ts']), []);
    assert.deepEqual(offenders(/\bchangeStock\([^,()]+,\s*(?!-)[\w.]/, ['inventory/stockLedger.ts', 'inventory/restoreStock.ts']), []);
  });
});
