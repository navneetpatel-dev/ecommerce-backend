import { ok } from '@core/http/ApiResponse';
import { asyncHandler } from '@core/http/asyncHandler';
import { publishThemePreferencesChange } from '@realtime/themePreferencesEvents';
import { UpdateThemePreferencesSchema } from './themePreferences.dto';
import { getThemePreferences, saveThemePreferences } from './themePreferences.service';

export const getOwnThemePreferences = asyncHandler(async (req, res) => {
  const preferences = await getThemePreferences(req.user!.id);
  res.set('Cache-Control', 'private, no-store').json(ok(preferences));
});

export const updateOwnThemePreferences = asyncHandler(async (req, res) => {
  const userId = req.user!.id;
  const preferences = await saveThemePreferences(userId, UpdateThemePreferencesSchema.parse(req.body));
  publishThemePreferencesChange(userId);
  res.set('Cache-Control', 'private, no-store').json(ok(preferences));
});
