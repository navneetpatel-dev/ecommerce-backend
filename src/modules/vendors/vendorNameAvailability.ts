import { Vendor } from '@database/models/vendor.model';
import { businessNameKey } from './vendorBusinessName';
import { ValidationError } from '@core/errors/ValidationError';
import type { Transaction } from 'sequelize';
export async function assertVendorNameAvailable(name: string, transaction: Transaction, vendorId?: string) {
  const existing = await Vendor.findOne({
    where: { businessNameKey: businessNameKey(name) },
    attributes: ['id'],
    paranoid: false,
    transaction,
  });
  if (existing && existing.id !== vendorId)
    throw new ValidationError({ businessName: ['A vendor with this business name already exists'] });
  return businessNameKey(name);
}
