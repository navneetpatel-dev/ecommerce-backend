/** Keys that hold an email address wherever they appear in an audit entry: kept masked, so the log shows which address without storing it. */
const EMAIL_KEYS = new Set(['email', 'targetemail', 'confirmemail', 'newemail', 'oldemail', 'previousemail', 'recipientemail', 'guestemail']);
/** Keys that hold a phone number. */
const PHONE_KEYS = new Set(['phone', 'mobile', 'newphone', 'oldphone', 'previousphone', 'recipientphone']);
/** Keys that are never stored in a log, whatever the entry is about. */
const REMOVED_KEYS = new Set(['line1', 'line2', 'address', 'recipientname', 'passwordhash', 'password', 'token', 'deliveryinstructions']);
/** A person's name is personal on a user record, but a product's or a category's name is not. */
const NAME_KEYS = new Set(['name', 'fullname']);

/** Entries about a person or a store: the only ones this masking applies to. */
const PEOPLE_ENTITIES = new Set(['User', 'UserWallet', 'Vendor', 'Address']);
const NAMED_PEOPLE = new Set(['User', 'UserWallet', 'Address']);

export const REDACTED = '[removed]';
const MAX_DEPTH = 6;

function maskEmail(value: string): string {
  const at = value.indexOf('@');
  return at < 1 ? REDACTED : `${value[0]}•••${value.slice(at)}`;
}

function maskPhone(value: string): string {
  const digits = value.replace(/\D/g, '');
  return digits.length < 4 ? REDACTED : `•••${digits.slice(-2)}`;
}

function walk(value: unknown, entityType: string, depth: number): unknown {
  if (depth > MAX_DEPTH || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => walk(item, entityType, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    const lower = key.toLowerCase();
    if (EMAIL_KEYS.has(lower)) out[key] = typeof inner === 'string' && inner ? maskEmail(inner) : REDACTED;
    else if (PHONE_KEYS.has(lower)) out[key] = typeof inner === 'string' && inner ? maskPhone(inner) : REDACTED;
    else if (REMOVED_KEYS.has(lower) || (NAME_KEYS.has(lower) && NAMED_PEOPLE.has(entityType) && typeof inner === 'string')) out[key] = REDACTED;
    else out[key] = walk(inner, entityType, depth + 1);
  }
  return out;
}

/**
 * An audit entry's details as they may be stored: for entries about a person or a store, contact
 * details are masked and addresses and secrets removed. Entries about anything else are left as written.
 */
export function sanitizeAuditMetadata(metadata: Record<string, unknown> | undefined, entityType: string): Record<string, unknown> {
  if (!metadata) return {};
  return PEOPLE_ENTITIES.has(entityType) ? ((walk(metadata, entityType, 0) as Record<string, unknown>) ?? {}) : metadata;
}
