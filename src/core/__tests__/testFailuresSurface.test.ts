import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, it } from 'node:test';

/**
 * The logger catches uncaught errors so a running server logs them. Under the test runner that
 * once turned a test file that could not load into a pass with no tests, so these are checked from
 * outside, each in a test run of its own.
 */
function testRun(fixture: string) {
  // Without this the inner run would think it is one of this run's own child processes.
  const { NODE_TEST_CONTEXT: _outer, ...env } = process.env;
  const result = spawnSync(
    process.execPath,
    ['--require', 'tsx/cjs', '--test', '--test-force-exit', path.join(__dirname, 'fixtures', fixture)],
    { cwd: path.resolve(__dirname, '../../..'), encoding: 'utf8', env, timeout: 60_000 },
  );
  return { status: result.status, output: `${result.stdout}\n${result.stderr}` };
}

describe('a failure while testing', () => {
  for (const [fixture, message] of [
    ['throwsWhileLoading.fixture.ts', 'fixture: this file could not load'],
    ['setupRejects.fixture.ts', 'fixture: the setup failed'],
  ] as const) {
    it(`fails the run: ${fixture}`, () => {
      const run = testRun(fixture);
      assert.notEqual(run.status, 0, run.output.slice(-1500));
      assert.ok(run.output.includes(message), run.output.slice(-1500));
    });
  }
});
