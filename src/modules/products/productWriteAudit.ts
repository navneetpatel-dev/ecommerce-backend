import type { Transaction } from 'sequelize';
import type { Product } from '@database/models/product.model';
import type { ProductVariant } from '@database/models/productVariant.model';

/** Runs under the product lock before writing, so policy and provenance see the same revision. */
export type ProductWriteAudit = (transaction: Transaction, product: Product, variant?: ProductVariant) => Promise<void>;
