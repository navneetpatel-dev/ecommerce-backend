import { z } from 'zod';
import { pageLimitQuerySchema } from '@core/http/pagination';
import { PRODUCT_STATUS_VALUES } from '@core/constants/statuses';

export const UpdateStockSchema = z.object({
  stock: z.number().int().nonnegative(),
  /** The stock the editor showed: the edit is applied as a change on top of the stock now. */
  expectedStock: z.number().int().nonnegative(),
});

export type UpdateStockRequest = z.infer<typeof UpdateStockSchema>;

/** The low-stock list. Without `threshold`, each variant's own alert level decides. */
export const LowStockQuerySchema = pageLimitQuerySchema.extend({
  threshold: z.coerce.number().int().nonnegative().optional(),
  search: z.string().trim().max(100).optional(),
  level: z.enum(['OUT_OF_STOCK', 'CRITICAL']).optional(),
  sort: z.enum(['stock_asc', 'stock_desc', 'name_asc']).default('stock_asc'),
  vendorId: z.string().uuid().optional(),
});

export type LowStockQuery = z.infer<typeof LowStockQuerySchema>;

/** Every variant, not only the low ones. */
export const StockListQuerySchema = LowStockQuerySchema.omit({ threshold: true, level: true }).extend({
  level: z.enum(['OUT_OF_STOCK', 'CRITICAL', 'LOW']).optional(),
  status: z.enum(PRODUCT_STATUS_VALUES).optional(),
});

export type StockListQuery = z.infer<typeof StockListQuerySchema>;

export const StockHistoryQuerySchema = pageLimitQuerySchema;

export const CreateStockAlertSchema = z.object({
  variantId: z.string().uuid(),
  guestEmail: z.string().trim().max(255, 'Email address must be at most 255 characters').email('Enter a valid email address').optional(),
});

export type CreateStockAlertRequest = z.infer<typeof CreateStockAlertSchema>;

export const CancelStockAlertSchema = z.object({ token: z.string().trim().min(1).max(2000) });
