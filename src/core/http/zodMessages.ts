import { z } from 'zod';

/**
 * A missing field reads "Required", as it did before zod 4 (whose default is
 * "Invalid input: expected string, received undefined"). Clients show these
 * messages next to the field, so they stay short. Schema-specific messages win.
 */
z.config({
  customError: (issue) => {
    if (issue.code === 'invalid_type' && issue.input === undefined) return 'Required';
    if (issue.code === 'too_small' && issue.origin === 'string') {
      return issue.minimum <= 1
        ? 'This field is required'
        : `Must be at least ${issue.minimum} characters`;
    }
    if (issue.code === 'too_big' && issue.origin === 'string') {
      return `Must be at most ${issue.maximum} characters`;
    }
    if (issue.code === 'invalid_format') {
      if (issue.format === 'email') return 'Enter a valid email address';
      if (issue.format === 'url') return 'Enter a valid URL';
      if (issue.format === 'uuid') return 'Enter a valid identifier';
    }
    return undefined;
  },
});
