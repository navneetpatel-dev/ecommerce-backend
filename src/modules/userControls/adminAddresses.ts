import { z } from 'zod';
import { sequelize } from '@database/models';
import { Address } from '@database/models/address.model';
import { User } from '@database/models/user.model';
import { NotFoundError, ValidationError } from '@core/errors';
import { optionalPhoneSchema } from '@core/validation/phone';
import { assertKnownDeliveryPincode, deliveryAddressPincodeSchema } from '@modules/shipping/deliveryPincode';
import { logAudit } from '@modules/audit/audit.service';
import { changesOf } from '@modules/audit/auditDiff';
import { assertCustomerVisible, assertNotSuperAdmin } from './adminTarget';
import { adminReason } from './userControls.dto';

export const AddressParamsSchema = z.object({ id: z.string().uuid(), addressId: z.string().uuid() }).strict();

const EDITABLE = ['line1', 'line2', 'city', 'state', 'pincode', 'recipientName', 'recipientPhone', 'deliveryInstructions'] as const;

const addressBaseFields = {
  line1: z
    .string()
    .trim()
    .min(1, 'Address line 1 is required')
    .max(255, 'Address line 1 cannot exceed 255 characters'),
  line2: z
    .string()
    .trim()
    .max(255, 'Address line 2 cannot exceed 255 characters')
    .nullable()
    .optional(),
  city: z
    .string()
    .trim()
    .min(1, 'City is required')
    .max(100, 'City cannot exceed 100 characters'),
  state: z
    .string()
    .trim()
    .min(1, 'State is required')
    .max(100, 'State cannot exceed 100 characters'),
  pincode: deliveryAddressPincodeSchema,
  recipientName: z
    .string()
    .trim()
    .min(1, 'Recipient name is required')
    .max(100, 'Recipient name must be at most 100 characters')
    .nullable()
    .optional(),
  recipientPhone: optionalPhoneSchema.optional().nullable(),
  deliveryInstructions: z
    .string()
    .trim()
    .max(500, 'Delivery instructions cannot exceed 500 characters')
    .nullable()
    .optional(),
};

export const CreateAddressSchema = z
  .object({
    ...addressBaseFields,
    reason: adminReason,
  })
  .strict();

export const EditAddressSchema = z
  .object({
    line1: addressBaseFields.line1.optional(),
    line2: addressBaseFields.line2,
    city: addressBaseFields.city.optional(),
    state: addressBaseFields.state.optional(),
    pincode: addressBaseFields.pincode.optional(),
    recipientName: addressBaseFields.recipientName,
    recipientPhone: addressBaseFields.recipientPhone,
    deliveryInstructions: addressBaseFields.deliveryInstructions,
    reason: adminReason,
  })
  .strict()
  .refine((value) => EDITABLE.some((key) => value[key] !== undefined), { message: 'Change at least one detail' });
export const BlacklistAddressSchema = z.object({ reason: adminReason }).strict();
export const VerifyAddressSchema = z.object({ reason: adminReason.optional() }).strict();

export type CreateAddressRequest = z.infer<typeof CreateAddressSchema>;
export type EditAddressRequest = z.infer<typeof EditAddressSchema>;
type Actor = { id: string };

export type AdminAddress = {
  id: string;
  line1: string;
  line2: string | null;
  city: string;
  state: string;
  pincode: string;
  country: string;
  recipientName: string | null;
  recipientPhone: string | null;
  deliveryInstructions: string | null;
  isDefault: boolean;
  verifiedAt: Date | null;
  blacklistedAt: Date | null;
  blacklistedReason: string | null;
};

const view = (a: Address): AdminAddress => ({
  id: a.id,
  line1: a.line1,
  line2: a.line2,
  city: a.city,
  state: a.state,
  pincode: a.pincode,
  country: a.country,
  recipientName: a.recipientName ?? null,
  recipientPhone: a.recipientPhone ?? null,
  deliveryInstructions: a.deliveryInstructions ?? null,
  isDefault: Boolean(a.isDefault),
  verifiedAt: a.verifiedAt ?? null,
  blacklistedAt: a.blacklistedAt ?? null,
  blacklistedReason: a.blacklistedReason ?? null,
});

export async function listCustomerAddresses(userId: string): Promise<AdminAddress[]> {
  if (!(await User.findByPk(userId, { attributes: ['id'] }))) throw new NotFoundError('User');
  await assertCustomerVisible(userId);
  return (await Address.findAll({ where: { userId }, order: [['isDefault', 'DESC'], ['createdAt', 'ASC']] })).map(view);
}

async function lockAddress(userId: string, addressId: string, t: import('sequelize').Transaction): Promise<Address> {
  await assertNotSuperAdmin(userId, t);
  const address = await Address.findOne({ where: { id: addressId, userId }, transaction: t, lock: t.LOCK.UPDATE });
  if (!address) throw new NotFoundError('Address');
  return address;
}

const audit = (actor: Actor, action: string, userId: string, addressId: string, extra: Record<string, unknown>, t: import('sequelize').Transaction) =>
  logAudit({ actorId: actor.id, action, entityType: 'Address', entityId: addressId, metadata: { userId, ...extra }, transaction: t });

/** Creates a saved delivery address for the customer, with the reason kept in the audit log. */
export async function createCustomerAddress(userId: string, data: CreateAddressRequest, actor: Actor): Promise<AdminAddress> {
  assertKnownDeliveryPincode(data.pincode);
  return sequelize.transaction(async (t) => {
    await assertNotSuperAdmin(userId, t);
    if (!(await User.findByPk(userId, { attributes: ['id'], transaction: t }))) throw new NotFoundError('User');
    await assertCustomerVisible(userId);
    const existingCount = await Address.count({ where: { userId }, transaction: t });
    const { reason, ...fields } = data;
    const address = await Address.create(
      {
        userId,
        line1: fields.line1,
        line2: fields.line2 ?? null,
        city: fields.city,
        state: fields.state,
        pincode: fields.pincode,
        country: 'India',
        recipientName: fields.recipientName ?? null,
        recipientPhone: fields.recipientPhone ?? null,
        deliveryInstructions: fields.deliveryInstructions ?? null,
        isDefault: existingCount === 0,
        verifiedAt: null,
        verifiedBy: null,
        blacklistedAt: null,
        blacklistedReason: null,
        blacklistedBy: null,
        createdBy: actor.id,
        updatedBy: null,
        deletedBy: null,
      },
      { transaction: t },
    );
    await audit(actor, 'ADDRESS_CREATED_BY_ADMIN', userId, address.id, { reason, after: view(address) }, t);
    return view(address);
  });
}

/** Corrects a saved address. Any change takes the "verified" mark off, since what was checked is no longer what is saved. */
export async function editCustomerAddress(userId: string, addressId: string, data: EditAddressRequest, actor: Actor): Promise<AdminAddress> {
  return sequelize.transaction(async (t) => {
    const address = await lockAddress(userId, addressId, t);
    const { reason, ...patch } = data;
    assertKnownDeliveryPincode(patch.pincode ?? address.pincode);
    const before = view(address) as unknown as Record<string, unknown>;
    await address.update({ ...patch, verifiedAt: null, verifiedBy: null, updatedBy: actor.id }, { transaction: t });
    const after = view(address) as unknown as Record<string, unknown>;
    await audit(actor, 'ADDRESS_EDITED_BY_ADMIN', userId, addressId, { reason, ...changesOf(before, after, EDITABLE) }, t);
    return view(address);
  });
}

export async function verifyCustomerAddress(userId: string, addressId: string, actor: Actor): Promise<AdminAddress> {
  return sequelize.transaction(async (t) => {
    const address = await lockAddress(userId, addressId, t);
    if (address.blacklistedAt) throw new ValidationError('Take this address off the blacklist before verifying it');
    await address.update({ verifiedAt: new Date(), verifiedBy: actor.id }, { transaction: t });
    await audit(actor, 'ADDRESS_VERIFIED', userId, addressId, { before: { verified: false }, after: { verified: true } }, t);
    return view(address);
  });
}

/** A blacklisted address can no longer be delivered to: checkout refuses it. The customer is not told why. */
export async function blacklistCustomerAddress(userId: string, addressId: string, reason: string, actor: Actor): Promise<AdminAddress> {
  return sequelize.transaction(async (t) => {
    const address = await lockAddress(userId, addressId, t);
    if (address.blacklistedAt) throw new ValidationError('This address is already blacklisted');
    await address.update({ blacklistedAt: new Date(), blacklistedReason: reason, blacklistedBy: actor.id, verifiedAt: null, verifiedBy: null }, { transaction: t });
    await audit(actor, 'ADDRESS_BLACKLISTED', userId, addressId, { reason, before: { blacklisted: false }, after: { blacklisted: true } }, t);
    return view(address);
  });
}

export async function unblacklistCustomerAddress(userId: string, addressId: string, actor: Actor): Promise<AdminAddress> {
  return sequelize.transaction(async (t) => {
    const address = await lockAddress(userId, addressId, t);
    if (!address.blacklistedAt) throw new ValidationError('This address is not blacklisted');
    await address.update({ blacklistedAt: null, blacklistedReason: null, blacklistedBy: null }, { transaction: t });
    await audit(actor, 'ADDRESS_UNBLACKLISTED', userId, addressId, { before: { blacklisted: true }, after: { blacklisted: false } }, t);
    return view(address);
  });
}

/** Checkout calls this on the address it is about to ship to. The message never says why. */
export function assertAddressDeliverable(address: Pick<Address, 'blacklistedAt'>): void {
  if (address.blacklistedAt) throw new ValidationError({ shippingAddressId: ['We cannot deliver to this address. Please choose another one.'] });
}
