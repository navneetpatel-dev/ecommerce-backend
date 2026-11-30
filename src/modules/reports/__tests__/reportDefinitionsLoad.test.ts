import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, it } from 'node:test';

/**
 * A test file that imports the report definitions first must be able to load them. When an import
 * cycle broke that, the logger swallowed the error and the file "passed" without running a test,
 * so this has to be checked from outside, in a process of its own.
 */
describe('the report definitions', () => {
  it('load when nothing else has been imported first', () => {
    const file = path.resolve(__dirname, '../definitions');
    const script = `process.stdout.write('count=' + require(${JSON.stringify(file)}).ALL_REPORT_DEFINITIONS.length, () => process.exit(0))`;
    const child = spawnSync(process.execPath, ['--require', 'tsx/cjs', '-e', script], {
      cwd: path.resolve(__dirname, '../../../..'),
      encoding: 'utf8',
      env: process.env,
      timeout: 60_000,
    });
    assert.match(child.stdout, /count=[1-9]\d+/, `${child.stdout.slice(-800)}\n${child.stderr.slice(-800)}`);
  });
});
