import bcrypt from 'bcrypt';
import { UniqueConstraintError } from 'sequelize';
import { ERROR_MESSAGES } from '@core/constants/errors';
import { ROLES, USER_STATUS, VENDOR_STATUS } from '@core/constants/statuses';
import { ValidationError } from '@core/errors/ValidationError';
import { generateSlug, detectNameMismatch, assertCategoriesExist, syncVendorCategories } from './vendorCategoryHelpers';
import { buildKycChecklist } from './documentRequirements';
import { findSuperAdminUserIds } from '@modules/notifications/orderNotifications';
import { sequelize } from '@database/models';
import { Role } from '@database/models/role.model';
import { User } from '@database/models/user.model';
import type { Vendor } from '@database/models/vendor.model';
import { clearPermissionCache } from '@middleware/rbac.middleware';
import { stageCreationIntent } from '@modules/notifications/creationIntents';
import { notificationsService } from '@modules/notifications/notifications.service';
import type { SignupVendorRequest } from './vendors.dto';
import { validateBankDetailsChange } from './vendorBankDetails';
import { assertVendorNameAvailable } from './vendorNameAvailability';
import { vendorsRepository } from './vendors.repository';

/**
 * Public vendor onboarding: creates a brand-new User (VENDOR_OWNER, unverified
 * email) and their PENDING Vendor store in one transaction, then sends the
 * verification email + application confirmation.
 */
export async function signupVendorStore(data: SignupVendorRequest): Promise<{
  vendor: Vendor;
  user: { id: string; email: string; name: string };
  requiresVerification: boolean;
  requiredDocumentTypes: string[];
  checklist: unknown[];
  nameMismatchWarning: boolean;
}> {
  const existingUser = await User.findOne({ where: { email: data.email }, paranoid: false });
  if (existingUser) {
    throw new ValidationError({ email: [ERROR_MESSAGES.EMAIL_ALREADY_REGISTERED] });
  }

  const nameMismatchWarning = detectNameMismatch(data.panHolderName, data.bankAccountHolderName);
  const bankDetails = validateBankDetailsChange(
    {
      ...(data.bankDetails ?? {}),
      ...(data.panHolderName ? { panHolderName: data.panHolderName } : {}),
      ...(data.bankAccountHolderName ? { accountHolderName: data.bankAccountHolderName } : {}),
    },
    null,
  );
  const passwordHash = await bcrypt.hash(data.password, 12);

  let result;
  try {
    result = await sequelize.transaction(async (t) => {
      const ownerRole = await Role.findOne({ where: { name: ROLES.VENDOR_OWNER }, transaction: t });
      if (!ownerRole) throw new ValidationError(ERROR_MESSAGES.VENDOR_NOT_LINKED);

      const nameKey = await assertVendorNameAvailable(data.businessName, t);
      const slug = generateSlug(data.businessName);
      const existingSlug = await vendorsRepository.findBySlug(slug);
      if (existingSlug) throw new ValidationError(ERROR_MESSAGES.VENDOR_BUSINESS_NAME_EXISTS);

      await assertCategoriesExist(data.categoryIds, t);

      const createdVendor = await vendorsRepository.create(
        {
          businessName: data.businessName,
          businessNameKey: nameKey,
          gstNumber: data.gstNumber ?? null,
          state: data.state ?? null,
          entityType: data.entityType,
          bankDetails,
          description: data.description ?? null,
          slug,
          status: VENDOR_STATUS.PENDING,
        } as Parameters<typeof vendorsRepository.create>[0],
        { transaction: t },
      );

      await syncVendorCategories(createdVendor.id, data.categoryIds, t);

      const createdUser = await User.create(
        {
          email: data.email,
          passwordHash,
          mustChangePassword: false,
          inviteRevokedAt: null,
          name: data.name,
          phone: null,
          status: USER_STATUS.ACTIVE,
          roleId: ownerRole.id,
          vendorId: createdVendor.id,
          emailVerified: false,
          emailMarketingConsent: false,
          emailSuppressed: false,
          avatarUrl: null,
        },
        { transaction: t },
      );

      const checklist = await buildKycChecklist(createdVendor.id, data.entityType, data.categoryIds, t);
      await stageCreationIntent(createdUser, 'verification', t);
      await stageCreationIntent(createdUser, 'application', t, {
        vendorId: createdVendor.id,
        businessName: createdVendor.businessName,
      });

      return {
        vendor: createdVendor,
        user: { id: createdUser.id, email: createdUser.email, name: createdUser.name },
        requiresVerification: true,
        requiredDocumentTypes: checklist.requiredDocumentTypes,
        checklist: checklist.items,
        nameMismatchWarning,
      };
    });
  } catch (err) {
    if (err instanceof UniqueConstraintError) {
      throw new ValidationError({ email: [ERROR_MESSAGES.EMAIL_ALREADY_REGISTERED] });
    }
    throw err;
  }

  clearPermissionCache();
  void findSuperAdminUserIds()
    .then((ids) =>
      Promise.allSettled(
        ids.map((adminId) =>
          notificationsService.sendAdminNewVendorPending(adminId, result.vendor.id, {
            businessName: result.vendor.businessName,
          }),
        ),
      ),
    )
    .catch(() => undefined);

  return result;
}
