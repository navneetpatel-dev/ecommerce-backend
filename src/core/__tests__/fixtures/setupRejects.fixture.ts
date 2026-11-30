/** Run by `testFailuresSurface.test.ts` only: async setup that fails before any test is declared. */
import '../../logger';

async function setUp(): Promise<void> {
  throw new Error('fixture: the setup failed');
}
void setUp();
