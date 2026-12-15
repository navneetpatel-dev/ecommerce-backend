import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { UpdateThemePreferencesSchema } from '../themePreferences.dto';

describe('personal appearance payload', () => {
  it('accepts each approved mode and accent, including changes to only one field', () => {
    for (const colorMode of ['system', 'light', 'dark']) {
      assert.equal(UpdateThemePreferencesSchema.safeParse({ colorMode }).success, true);
    }
    for (const accent of ['default', 'cobalt', 'sage', 'brass', 'plum']) {
      assert.equal(UpdateThemePreferencesSchema.safeParse({ accent }).success, true);
    }
  });

  it('rejects account targeting, arbitrary styles, and empty changes', () => {
    for (const body of [
      {}, { userId: 'someone-else', colorMode: 'dark' }, { role: 'SUPER_ADMIN', accent: 'plum' },
      { colorMode: 'night' }, { colorMode: null }, { accent: '#123456' },
    ]) {
      assert.equal(UpdateThemePreferencesSchema.safeParse(body).success, false);
    }
  });
});
