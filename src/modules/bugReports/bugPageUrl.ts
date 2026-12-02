import { env } from '@config/env';

export function sanitizeBugPageUrl(value?: string | null): string | null {
  if (!value || value.length > 2048) return null;
  try {
    const url = new URL(value);
    if (url.origin !== new URL(env.CLIENT_URL).origin || url.username || url.password) return null;
    if (/\/(bug-reports|tickets|support-tickets)\/new\/?$/i.test(url.pathname)) return null;
    return `${url.origin}${url.pathname}`;
  } catch {
    return null;
  }
}
