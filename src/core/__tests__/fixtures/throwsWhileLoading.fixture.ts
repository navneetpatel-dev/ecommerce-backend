/** Run by `testFailuresSurface.test.ts` only: a test file that cannot load, with the logger in place. */
import { it } from 'node:test';
import '../../logger';

const broken = (): never => {
  throw new Error('fixture: this file could not load');
};
broken();

it('never gets to run', () => undefined);
