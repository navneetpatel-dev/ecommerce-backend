import { assertVendorNameAvailable } from './vendorNameAvailability';
import type { Transaction } from 'sequelize';
import { stageCreationIntent } from '@modules/notifications/creationIntents';
import { lockEligibleVendorOwner } from './vendorOwnerAcquisition';
import bcrypt from 'bcrypt';

import { ROLES, USER_STATUS, VENDOR_STATUS } from '@core/constants/statuses';
import { ERROR_MESSAGES } from '@core/constants/errors';
import { NotFoundError } from '@core/errors/NotFoundError';
import { ValidationError } from '@core/errors/ValidationError';
import { fetchLastInviteForUser, type UserLastInvite } from '@modules/users/usersAdminCreate';
import { getVendorCategoryIds } from './vendorCategoryHelpers';
import { sequelize } from '@database/models';
import { Role } from '@database/models/role.model';
import { User } from '@database/models/user.model';
import { clearPermissionCache } from '@middleware/rbac.middleware';
import { logAudit } from '@modules/audit/audit.service';
import { authRepository } from '@modules/auth/auth.repository';

import { buildKycChecklist } from './documentRequirements';
import { validateBankDetailsChange } from './vendorBankDetails';
import { assertCategoriesExist, detectNameMismatch, generateSlug, syncVendorCategories } from './vendorCategoryHelpers';
import type { AdminCreateVendorRequest } from './vendors.dto';
import { vendorsRepository } from './vendors.repository';

export async function createVendorStoreByAdmin(
  actorId: string,
  data: AdminCreateVendorRequest,
  transaction?: Transaction,
): Promise<{
  vendorId: string;
  vendor: Record<string, unknown> & { id: string };
  requiredDocumentTypes: string[];
  checklistItems: unknown[];
  nameMismatchWarning: boolean;
}> {
  const nameMismatchWarning = detectNameMismatch(data.panHolderName, data.bankAccountHolderName);
  const bankDetails = validateBankDetailsChange(
    {
      ...(data.bankDetails ?? {}),
      ...(data.panHolderName ? { panHolderName: data.panHolderName } : {}),
      ...(data.bankAccountHolderName ? { accountHolderName: data.bankAccountHolderName } : {}),
    },
    null,
  );

  let newOwnerPasswordHash: string | null = null;
  let newOwnerEmailVerified = false;
  let newOwnerMustChangePassword = false;
  if (data.ownerMode === 'NEW_USER') {
    const existing = await authRepository.findByEmailIncludingDeleted(data.owner!.email);
    if (existing) {
      if (existing.deletedAt) {
        throw new ValidationError({
          'owner.email': ['An account with this email was previously deleted and cannot be re-created automatically'],
        });
      }
      throw new ValidationError({ 'owner.email': [ERROR_MESSAGES.EMAIL_ALREADY_REGISTERED] });
    }
    if (data.owner!.onboardingMode === 'PASSWORD' && data.owner!.password) {
      newOwnerPasswordHash = await bcrypt.hash(data.owner!.password, 12);
      newOwnerEmailVerified = Boolean(data.owner!.emailVerified);
      newOwnerMustChangePassword = data.owner!.mustChangePassword ?? true;
    }
  }

  const create = async (t: Transaction) => {
    const nameKey = await assertVendorNameAvailable(data.businessName, t);
    const slug = generateSlug(data.businessName);
    if (await vendorsRepository.findBySlug(slug)) {
      throw new ValidationError({ businessName: [ERROR_MESSAGES.VENDOR_BUSINESS_NAME_EXISTS] });
    }
    await assertCategoriesExist(data.categoryIds, t);
    const ownerRole = await Role.findOne({ where: { name: ROLES.VENDOR_OWNER }, transaction: t });
    if (!ownerRole) throw new ValidationError(ERROR_MESSAGES.VENDOR_NOT_LINKED);

    const eligibleOwner = data.ownerMode === 'EXISTING_USER' ? await lockEligibleVendorOwner(data.existingUserId!, t) : null;
    const createdVendor = await vendorsRepository.create(
      {
        businessName: data.businessName,
        businessNameKey: nameKey,
        gstNumber: data.gstNumber ?? null,
        state: data.state ?? null,
        addressLine1: data.addressLine1 ?? null,
        city: data.city ?? null,
        pincode: data.pincode ?? null,
        entityType: data.entityType,
        bankDetails,
        description: data.description ?? null,
        commissionRate: data.commissionRate ?? null,
        payoutFrequency: data.payoutFrequency ?? null,
        codEnabled: data.codEnabled ?? true,
        returnShippingFee: data.returnShippingFee ?? null,
        slug,
        status: VENDOR_STATUS.PENDING,
        kycVerified: false,
        createdBy: actorId,
        updatedBy: actorId,
      } as Parameters<typeof vendorsRepository.create>[0],
      { transaction: t },
    );

    await syncVendorCategories(createdVendor.id, data.categoryIds, t);

    let linkedOwner: User;
    if (data.ownerMode === 'EXISTING_USER') {
      const existingUser = eligibleOwner!;
      await existingUser.update({ vendorId: createdVendor.id, roleId: ownerRole.id, updatedBy: actorId }, { transaction: t });
      linkedOwner = existingUser;
    } else {
      linkedOwner = await User.create(
        {
          name: data.owner!.name,
          email: data.owner!.email,
          phone: data.owner!.phone ?? null,
          passwordHash: newOwnerPasswordHash,
          roleId: ownerRole.id,
          vendorId: createdVendor.id,
          status: USER_STATUS.ACTIVE,
          emailVerified: newOwnerEmailVerified,
          mustChangePassword: newOwnerMustChangePassword,
          createdBy: actorId,
          updatedBy: actorId,
        },
        { transaction: t },
      );

      await logAudit({
        actorId,
        action: 'USER_CREATED_BY_ADMIN',
        entityType: 'User',
        entityId: linkedOwner.id,
        metadata: {
          email: linkedOwner.email,
          name: linkedOwner.name,
          role: ROLES.VENDOR_OWNER,
          vendorId: createdVendor.id,
          onboardingMode: data.owner!.onboardingMode,
          emailVerified: newOwnerEmailVerified,
          createdByAdmin: true,
        },
        transaction: t,
      });
    }

    if (data.ownerMode === 'NEW_USER') {
      await stageCreationIntent(
        linkedOwner,
        data.owner!.onboardingMode === 'INVITE' ? 'setup' : newOwnerEmailVerified ? 'welcome' : 'verification',
        t,
        { vendorId: createdVendor.id, businessName: createdVendor.businessName, actorId },
      );
    }
    if (data.ownerMode === 'EXISTING_USER' || data.owner!.onboardingMode !== 'INVITE') {
      await stageCreationIntent(linkedOwner, 'application', t, {
        vendorId: createdVendor.id,
        businessName: createdVendor.businessName,
        actorId,
      });
    }

    await logAudit({
      actorId,
      action: 'VENDOR_CREATED_ON_BEHALF',
      entityType: 'Vendor',
      entityId: createdVendor.id,
      metadata: {
        vendorId: createdVendor.id,
        businessName: createdVendor.businessName,
        slug: createdVendor.slug,
        entityType: createdVendor.entityType,
        categoryIds: data.categoryIds,
        ownerUserId: linkedOwner.id,
        ownerEmail: linkedOwner.email,
        ownerMode: data.ownerMode,
        onBehalfOfVendor: true,
      },
      transaction: t,
    });

    const checklist = await buildKycChecklist(createdVendor.id, createdVendor.entityType, data.categoryIds, t);
    return { vendor: createdVendor, ownerUser: linkedOwner, checklist };
  };
  const { vendor, ownerUser, checklist } = transaction ? await create(transaction) : await sequelize.transaction(create);

  clearPermissionCache();

  return {
    vendorId: vendor.id,
    vendor: {
      ...(typeof vendor.get === 'function' ? vendor.get({ plain: true }) : vendor),
      id: vendor.id,
      categoryIds: [...new Set(data.categoryIds)],
      owner: {
        id: ownerUser.id,
        name: ownerUser.name,
        email: ownerUser.email,
        hasPassword: Boolean(ownerUser.passwordHash),
        hasGoogleAccount: Boolean(ownerUser.googleId),
        emailVerified: Boolean(ownerUser.emailVerified),
        mustChangePassword: Boolean(ownerUser.mustChangePassword),
        inviteRevokedAt: ownerUser.inviteRevokedAt ?? null,
        status: ownerUser.status,
      },
    },
    requiredDocumentTypes: checklist.requiredDocumentTypes,
    checklistItems: checklist.items,
    nameMismatchWarning,
  };
}

export type VendorDetailResult = Record<string, unknown> & {
  id: string;
  businessName: string;
  slug: string;
  entityType: string | null;
  status: string;
  kycComplete: boolean;
  commissionRate: number | null;
  categoryIds: string[];
  owner: {
    id: string;
    name: string;
    email: string;
    emailVerified: boolean;
    mustChangePassword: boolean;
    inviteRevokedAt: Date | null;
    hasPassword: boolean;
    hasGoogleAccount: boolean;
    status: string;
    lastInvite: UserLastInvite;
  } | null;
  createdByUser: { id: string; name: string; email: string } | null;
};

export async function fetchVendorDetailById(vendorId: string): Promise<VendorDetailResult> {
  const vendor = await vendorsRepository.findById(vendorId);
  if (!vendor) throw new NotFoundError('Vendor');
  const plain = vendor.get({ plain: true }) as unknown as Record<string, unknown>;
  const [categoryIds, ownerRow, creatorRow] = await Promise.all([
    getVendorCategoryIds(vendorId),
    User.findOne({
      where: { vendorId },
      attributes: ['id', 'name', 'email', 'emailVerified', 'mustChangePassword', 'inviteRevokedAt', 'passwordHash', 'googleId', 'status'],
    }),
    vendor.createdBy ? User.findByPk(vendor.createdBy, { attributes: ['id', 'name', 'email'] }) : Promise.resolve(null),
  ]);
  const [lastInvite, checklist] = await Promise.all([
    ownerRow ? fetchLastInviteForUser(ownerRow.id) : Promise.resolve(null),
    buildKycChecklist(vendorId, vendor.entityType, categoryIds),
  ]);
  return {
    ...plain,
    id: vendor.id,
    businessName: vendor.businessName,
    slug: vendor.slug,
    entityType: vendor.entityType,
    status: vendor.status,
    kycComplete: checklist.isComplete,
    commissionRate: vendor.commissionRate != null ? Number(vendor.commissionRate) : null,
    categoryIds,
    owner: ownerRow
      ? {
          id: ownerRow.id,
          name: ownerRow.name,
          email: ownerRow.email,
          emailVerified: Boolean(ownerRow.emailVerified),
          mustChangePassword: Boolean(ownerRow.mustChangePassword),
          inviteRevokedAt: ownerRow.inviteRevokedAt ?? null,
          hasPassword: Boolean(ownerRow.passwordHash),
          hasGoogleAccount: Boolean(ownerRow.googleId),
          status: ownerRow.status,
          lastInvite,
        }
      : null,
    createdByUser: creatorRow ? { id: creatorRow.id, name: creatorRow.name, email: creatorRow.email } : null,
  };
}
