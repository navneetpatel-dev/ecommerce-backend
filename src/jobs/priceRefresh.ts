import { logger } from '@core/logger';
import { refreshAllProductDisplayPrices } from '@modules/products/productPricingState';

/**
 * A tax or category change refreshes shown prices in the background, which a restart would
 * lose part way. Starting up runs the refresh again; products already right are left alone.
 */
export async function refreshPricesOnStart(): Promise<void> {
  try {
    await refreshAllProductDisplayPrices();
  } catch (error) {
    logger.warn('Refreshing shown prices at start-up failed', { reason: error instanceof Error ? error.message : String(error) });
  }
}
