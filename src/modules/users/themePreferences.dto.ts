import { z } from 'zod';

export const ThemePreferencesSchema = z.strictObject({
  colorMode: z.enum(['system', 'light', 'dark']),
  accent: z.enum(['default', 'cobalt', 'sage', 'brass', 'plum']),
});

export const UpdateThemePreferencesSchema = ThemePreferencesSchema.partial().refine(
  ({ colorMode, accent }) => colorMode !== undefined || accent !== undefined,
  'Choose a color mode or an accent color.',
);

export type ThemePreferences = z.infer<typeof ThemePreferencesSchema>;
export type UpdateThemePreferences = z.infer<typeof UpdateThemePreferencesSchema>;
