import { sequelize } from '@database/models';

/**
 * Runs one report query with Postgres's just-in-time compiler off. These are large one-off
 * statements (the GST documents union above all): compiling them took seconds and running them
 * milliseconds. `SET LOCAL` ends with the transaction, so no other query is affected.
 */
export function reportQuery(sql: string, replacements: Record<string, unknown>) {
  return sequelize.transaction(async (transaction) => {
    await sequelize.query('SET LOCAL jit = off', { transaction });
    return sequelize.query(sql, { replacements, transaction });
  });
}
