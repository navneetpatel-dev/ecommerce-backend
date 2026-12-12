import type { Response } from 'express';
import { streamCsv } from '@core/export/sendCsv';
import { logAudit } from '@modules/audit/audit.service';
import { usersService } from '@modules/users/users.service';
import type { UserListCursor } from '@modules/users/users.repository';
import { GetUsersQuerySchema, type GetUsersQuery } from '@modules/users/users.dto';

const PAGE = 100;

/** The latest time a row may have been created for this export: when it started, or the filter's own limit if that is earlier. */
const frozenAt = (limit: Date | undefined, startedAt: Date): Date => (limit && limit < startedAt ? limit : startedAt);


export const ExportUsersQuerySchema = GetUsersQuerySchema.omit({ page: true, limit: true });

const HEADERS = ['Name', 'Email', 'Phone', 'Role', 'Status', 'Email verified', 'Marketing email', 'Signed up', 'Last sign-in', 'Blocked until', 'Restricted'];

/** Every user the list's filters match, as a CSV download. The request is logged with its filters (no personal data). */
export async function streamUsersCsv(res: Response, filters: Omit<GetUsersQuery, 'page' | 'limit'>, actorId: string): Promise<void> {
  // People who sign up while the file is being written are left out, so the pages cannot shift and repeat or skip anyone.
  const frozen = { ...filters, createdTo: frozenAt(filters.createdTo, new Date()) };
  await logAudit({ actorId, action: 'USER_LIST_EXPORTED', entityType: 'User', entityId: actorId, metadata: { userId: actorId, started: true, filters: Object.keys(filters).filter((key) => (filters as Record<string, unknown>)[key] !== undefined) } });
  // Each page starts where the last one ended, so a long file never re-counts or skips past earlier rows.
  let after: UserListCursor | null = null;
  await streamCsv(
    res,
    'users',
    HEADERS,
    async () => {
      const result = await usersService.getUsersPageAfter(frozen, after, PAGE);
      after = result.next;
      return (result.users as unknown as Array<Record<string, unknown>>).map((user) => [
        user.name as string,
        user.email as string,
        user.phone as string | null,
        user.role as string,
        user.status as string | null,
        user.emailVerified as boolean,
        user.emailMarketingConsent as boolean,
        user.createdAt as Date,
        user.lastLoginAt as Date | null,
        user.blockedUntil as Date | null,
        Boolean(user.restrictedAt),
      ]);
    },
    PAGE,
  );
}
