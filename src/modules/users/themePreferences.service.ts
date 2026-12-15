import { QueryTypes } from 'sequelize';
import { sequelize } from '@config/db';
import type { ThemePreferences, UpdateThemePreferences } from './themePreferences.dto';

const DEFAULT_PREFERENCES: ThemePreferences = { colorMode: 'system', accent: 'default' };

export async function getThemePreferences(userId: string): Promise<ThemePreferences> {
  const [row] = await sequelize.query<ThemePreferences>(
    'SELECT "colorMode", accent FROM user_theme_preferences WHERE "userId" = $userId',
    { bind: { userId }, type: QueryTypes.SELECT },
  );
  return row ?? DEFAULT_PREFERENCES;
}

export async function saveThemePreferences(
  userId: string,
  { colorMode, accent }: UpdateThemePreferences,
): Promise<ThemePreferences> {
  const [saved] = await sequelize.query<ThemePreferences>(
    `INSERT INTO user_theme_preferences ("userId", "colorMode", accent)
     VALUES ($userId, COALESCE($colorMode, 'system'), COALESCE($accent, 'default'))
     ON CONFLICT ("userId") DO UPDATE
     SET "colorMode" = COALESCE($colorMode, user_theme_preferences."colorMode"),
         accent = COALESCE($accent, user_theme_preferences.accent)
     RETURNING "colorMode", accent`,
    { bind: { userId, colorMode: colorMode ?? null, accent: accent ?? null }, type: QueryTypes.SELECT },
  );
  return saved!;
}
