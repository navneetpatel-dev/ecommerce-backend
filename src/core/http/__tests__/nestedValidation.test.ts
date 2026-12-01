import assert from 'node:assert/strict';
import { it } from 'node:test';
import { z } from 'zod';
import { zodValidationDetails } from '../zodValidationDetails';
import { ValidationError } from '@core/errors/ValidationError';
it('preserves flat clients while giving new clients nested paths', () => {
  const parsed = z.object({ owner: z.object({ email: z.string().email() }) }).safeParse({ owner: { email: 'bad' } });
  assert.equal(parsed.success, false);
  if (parsed.success) return;
  const error = new ValidationError(zodValidationDetails(parsed.error));
  assert.ok(error.validationDetails.fieldErrors.owner);
  assert.ok(error.validationDetails.pathErrors?.['owner.email']);
});
