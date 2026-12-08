import { QueryTypes } from 'sequelize';
import { sequelize } from '@database/models';
import { buildPaginationMeta, paginationOffset, type PaginationMeta } from '@core/http/pagination';
import { describeDevice } from '@modules/auth/loginDevices';

export type SessionView = {
  family: string;
  device: string;
  ipAddress: string | null;
  signedInAt: Date;
  lastUsedAt: Date | null;
  expiresAt: Date;
};

export type SessionPage<T> = { sessions: T[]; pagination: PaginationMeta };

type Row = { userId: string; family: string; userAgent: string | null; ipAddress: string | null; createdAt: Date; lastUsedAt: Date | null; expiresAt: Date };

const LIVE = `"userId" IN (:userIds) AND "expiresAt" > NOW() AND "deletedAt" IS NULL`;

/**
 * The live sessions of these accounts, newest first, one row per sign-in. Each renewal adds a token to
 * the same family, so the database picks the latest per family rather than sending them all here.
 */
export async function pageSessions(userIds: string[], { page, limit }: { page: number; limit: number }): Promise<SessionPage<SessionView & { userId: string }>> {
  if (!userIds.length) return { sessions: [], pagination: buildPaginationMeta(0, page, limit) };
  const replacements = { userIds, limit, offset: paginationOffset(page, limit) };
  const [rows, counted] = await Promise.all([
    sequelize.query<Row>(
      `SELECT * FROM (
         SELECT DISTINCT ON (family) "userId", family, "userAgent", "ipAddress", "createdAt", "lastUsedAt", "expiresAt"
         FROM refresh_tokens WHERE ${LIVE}
         ORDER BY family, "createdAt" DESC
       ) AS latest
       ORDER BY "createdAt" DESC, family
       LIMIT :limit OFFSET :offset`,
      { replacements, type: QueryTypes.SELECT },
    ),
    sequelize.query<{ total: string }>(`SELECT COUNT(DISTINCT family) AS total FROM refresh_tokens WHERE ${LIVE}`, { replacements, type: QueryTypes.SELECT }),
  ]);
  return {
    sessions: rows.map((row) => ({
      userId: row.userId,
      family: row.family,
      device: describeDevice(row.userAgent),
      ipAddress: row.ipAddress,
      signedInAt: row.createdAt,
      lastUsedAt: row.lastUsedAt,
      expiresAt: row.expiresAt,
    })),
    pagination: buildPaginationMeta(Number(counted[0]?.total ?? 0), page, limit),
  };
}
