import type { User } from '@database/models/user.model';

/** What only an admin sees about an account: why it is blocked or restricted, and when it was last used. */
export type AdminUserFields = {
  blockedReason: string | null;
  blockedAt: Date | null;
  blockedUntil: Date | null;
  lastLoginAt: Date | null;
  restrictedAt: Date | null;
  restrictedReason: string | null;
  anonymizedAt: Date | null;
};

export function adminUserFields(user: User): AdminUserFields {
  return {
    blockedReason: user.blockedReason ?? null,
    blockedAt: user.blockedAt ?? null,
    blockedUntil: user.blockedUntil ?? null,
    lastLoginAt: user.lastLoginAt ?? null,
    restrictedAt: user.restrictedAt ?? null,
    restrictedReason: user.restrictedReason ?? null,
    anonymizedAt: user.anonymizedAt ?? null,
  };
}
