import { stageCreationIntent } from '@modules/notifications/creationIntents';
import { assertVendorNameAvailable } from './vendorNameAvailability';
import type { Transaction } from 'sequelize';
import { lockEligibleVendorOwner } from './vendorOwnerAcquisition';
import { forgetStandingAndFindOwner } from './vendorStanding';
import { createVendorStoreByAdmin, fetchVendorDetailById, type VendorDetailResult } from './vendorsAdminCreate';
import { NotFoundError } from '@core/errors/NotFoundError';
import { vendorDashboardOrderCounts } from './vendorDashboardCounts';
import { assertBankAccountReady, validateBankDetailsChange } from './vendorBankDetails';
import { ValidationError } from '@core/errors/ValidationError';
import { ForbiddenError } from '@core/errors/ForbiddenError';
import { AppError } from '@core/errors/AppError';
import { ROLES, VENDOR_STATUS, ORDER_STATUS, COMMISSION_STATUS, PRODUCT_STATUS } from '@core/constants/statuses';
import { ERROR_CODES, ERROR_MESSAGES } from '@core/constants/errors';
import { buildPaginationMeta, paginationOffset } from '@core/http/pagination';
import { fromPaise } from '@modules/pricing/money';
import { payoutRatesFromSettings, vendorPayoutBreakdown } from '@modules/pricing/vendorPayout';
import { istDateString, istStartOfDay, istStartOfMonth, sqlIstDay } from '@modules/pricing/istCalendar';
import { groupAnalyticsTrendByMonth } from '@modules/reports/engine/monthlyAnalyticsTrend';
import { assertReportRange } from '@modules/reports/engine/queryHelpers';
import { settingsService } from '@modules/settings/settings.service';
import { cancelSuspendedVendorOrders } from './cancelSuspendedVendorOrders';
import { CommissionLedger } from '@database/models/commissionLedger.model';
import { GMV_SUB_ORDER_SQL, PAID_OR_COD_ORDER_SQL, sqlGmvPaise, sqlLineSubtotalPaise } from '@modules/pricing/frozenMoneySql';
import { deleteS3ObjectIfReplaced, cascadeDeleteEntityMedia, S3_ENTITY_TYPES } from '@core/s3';
import { extractS3KeyFromUrl, signedGetObjectUrl } from '@config/s3';
import { vendorsRepository, type VendorListCursor } from './vendors.repository';
import { vendorListFilters } from './vendorListFilters';
import { VendorDocument } from '@database/models/vendorDocument.model';
import { VendorCategory } from '@database/models/vendorCategory.model';
import { SubOrder } from '@database/models/subOrder.model';
import { Product } from '@database/models/product.model';
import { Role } from '@database/models/role.model';
import { sequelize } from '@database/models';
import { Op, QueryTypes, literal } from 'sequelize';
import type {
  RegisterVendorRequest,
  AdminCreateVendorRequest,
  UpdateVendorRequest,
  ApproveVendorRequest,
  RejectVendorRequest,
  SuspendVendorRequest,
  GetVendorsQuery,
  VendorDirectoryQuery,
  UploadDocumentRequest,
  RejectDocumentRequest,
  ResolveDocumentsQuery,
} from './vendors.dto';
import { User } from '@database/models/user.model';
import { RefreshToken } from '@database/models/refreshToken.model';
import { notificationsService } from '@modules/notifications/notifications.service';
import { formatBlockDate } from '@modules/notifications/events/accountEvents';
import { findSuperAdminUserIds, findVendorOwnerUserId } from '@modules/notifications/orderNotifications';
import { logAudit } from '@modules/audit/audit.service';
import { clearPermissionCache, resolvePermissionsForUser, userHasPermission } from '@middleware/rbac.middleware';
import { PERMISSIONS } from '@core/permissions/permissionKeys';
import { areCategoryDocumentsSatisfied, buildKycChecklist, loadVendorListKyc, refreshVendorKycStatus, resolveRequiredDocuments } from './documentRequirements';

/**
 * Hours from suborder creation to delivery counted as "on time" for the vendor
 * analytics fulfillment SLA. No platform-wide SLA constant exists yet to reuse
 * (see `reportVendorFulfillmentSla`, which reports raw hours-to-deliver per row
 * without an on-time/late split) — 72h (3 days) is a reasonable e-commerce default.
 */
const VENDOR_FULFILLMENT_SLA_HOURS = 72;

import {
  generateSlug,
  detectNameMismatch,
  assertCategoriesExist,
  syncVendorCategories,
} from './vendorCategoryHelpers';
import { notifyKycDocumentApproved, notifyKycDocumentReceived } from '@modules/notifications/events/vendorEvents';

export class VendorsService {
  async getPublicVendorProfile(slug: string): Promise<{
    id: string;
    businessName: string;
    slug: string;
    logoUrl: string | null;
    bannerUrl: string | null;
    description: string | null;
  }> {
    // A storefront is public only while the vendor can sell (every KYC document verified).
    const vendor = await vendorsRepository.findOne({
      slug,
      status: VENDOR_STATUS.APPROVED,
      kycVerified: true,
    });
    if (!vendor) throw new NotFoundError('Vendor');
    return {
      id: vendor.id,
      businessName: vendor.businessName,
      slug: vendor.slug,
      logoUrl: vendor.logoUrl,
      bannerUrl: vendor.bannerUrl ?? null,
      description: vendor.description,
    };
  }

  async previewRequiredDocuments(query: ResolveDocumentsQuery) {
    const requiredDocumentTypes = await resolveRequiredDocuments(query.entityType, query.categoryIds);
    return { requiredDocumentTypes };
  }

  async registerVendor(userId: string, data: RegisterVendorRequest) {
    const existingUser = await User.findByPk(userId);
    if (existingUser?.vendorId) {
      throw new ValidationError('Your account is already linked to a registered vendor store');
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

    const vendor = await sequelize.transaction(async (t) => {
      const lockedOwner = await lockEligibleVendorOwner(userId, t);
      const nameKey = await assertVendorNameAvailable(data.businessName, t);
      const slug = generateSlug(data.businessName);
      const existing = await vendorsRepository.findBySlug(slug);
      if (existing) {
        throw new ValidationError(ERROR_MESSAGES.VENDOR_BUSINESS_NAME_EXISTS);
      }

      await assertCategoriesExist(data.categoryIds, t);

      const created = await vendorsRepository.create(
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

      await syncVendorCategories(created.id, data.categoryIds, t);

      const ownerRole = await Role.findOne({
        where: { name: ROLES.VENDOR_OWNER },
        transaction: t,
      });
      if (!ownerRole) {
        throw new ValidationError(ERROR_MESSAGES.VENDOR_NOT_LINKED);
      }

      await lockedOwner.update({ vendorId: created.id, roleId: ownerRole.id }, { transaction: t });
      const checklist = await buildKycChecklist(created.id, created.entityType, data.categoryIds, t);
      await stageCreationIntent(lockedOwner, 'application', t, { vendorId: created.id, businessName: created.businessName });
      return { vendor: created, requiredDocumentTypes: checklist.requiredDocumentTypes, checklist: checklist.items, nameMismatchWarning };
    });
    clearPermissionCache();
    // Administrative alerts are advisory: an outage must not reverse a committed registration.
    void findSuperAdminUserIds()
      .then((ids) =>
        Promise.allSettled(
          ids.map((adminId) =>
            notificationsService.sendAdminNewVendorPending(adminId, vendor.vendor.id, { businessName: vendor.vendor.businessName }),
          ),
        ),
      )
      .catch(() => undefined);
    return vendor;
  }

  async createVendorByAdmin(actorId: string, data: AdminCreateVendorRequest, transaction?: Transaction) {
    const { vendor, requiredDocumentTypes, checklistItems, nameMismatchWarning } = await createVendorStoreByAdmin(
      actorId,
      data,
      transaction,
    );
    return {
      vendor,
      creation: { outcome: 'CREATED' as const, notification: { state: 'SCHEDULED' as string } },
      requiredDocumentTypes,
      checklist: checklistItems,
      nameMismatchWarning,
    };
  }

  async getVendors(query: GetVendorsQuery) {
    const offset = paginationOffset(query.page, query.limit);
    const { rows, count } = await vendorsRepository.findWithFilters({ ...vendorListFilters(query), limit: query.limit, offset });

    const kycByVendor = await loadVendorListKyc(rows);
    const vendors = rows.map((row) => ({
      ...row.get({ plain: true }),
      ...kycByVendor.get(row.id),
    }));

    return {
      vendors,
      pagination: buildPaginationMeta(count, query.page, query.limit),
    };
  }

  /**
   * One page of the CSV export after `after` (newest first), and where the next page starts. No total is counted,
   * and the KYC checklist is not worked out: the file reports the stored KYC flag.
   */
  async getVendorsPageAfter(
    query: Omit<GetVendorsQuery, 'page' | 'limit'>,
    after: VendorListCursor | null,
    limit: number,
  ): Promise<{ vendors: Record<string, unknown>[]; next: VendorListCursor | null }> {
    const rows = await vendorsRepository.findPageAfter(vendorListFilters(query), after, limit);
    const last = rows.at(-1);
    return {
      vendors: rows.map((row) => row.get({ plain: true }) as Record<string, unknown>),
      next: last ? last.id : null,
    };
  }

  async listApprovedDirectory(query: VendorDirectoryQuery) {
    const offset = paginationOffset(query.page, query.limit);
    const { rows, count } = await vendorsRepository.findWithFilters({
      status: VENDOR_STATUS.APPROVED,
      search: query.search,
      ...(query.id ? { id: query.id } : {}),
      light: true,
      limit: query.limit,
      offset,
    });

    const vendors = rows.map((row) => {
      const plain = row.get({ plain: true });
      return {
        id: plain.id as string,
        businessName: plain.businessName as string,
      };
    });

    return {
      vendors,
      pagination: buildPaginationMeta(count, query.page, query.limit),
    };
  }

  /** Public storefront vendor index — shops that can sell (APPROVED, KYC verified) only. */
  async listStorefrontVendors(query: VendorDirectoryQuery) {
    const offset = paginationOffset(query.page, query.limit);
    const { rows, count } = await vendorsRepository.findWithFilters({
      status: VENDOR_STATUS.APPROVED,
      kycVerified: true,
      search: query.search,
      limit: query.limit,
      offset,
    });

    const vendors = rows.map((row) => {
      const plain = row.get({ plain: true });
      return {
        id: plain.id as string,
        businessName: plain.businessName as string,
        slug: plain.slug as string,
        logoUrl: (plain.logoUrl as string | null) ?? null,
        description: (plain.description as string | null) ?? null,
      };
    });

    return {
      vendors,
      pagination: buildPaginationMeta(count, query.page, query.limit),
    };
  }

  async getVendorById(vendorId: string): Promise<VendorDetailResult> {
    return fetchVendorDetailById(vendorId);
  }

  async getMyVendor(userVendorId: string | null | undefined) {
    if (!userVendorId) {
      throw new ForbiddenError(ERROR_MESSAGES.VENDOR_NOT_LINKED);
    }
    return this.getVendorById(userVendorId);
  }

  async updateMyVendor(userVendorId: string | null | undefined, data: UpdateVendorRequest) {
    if (!userVendorId) {
      throw new ForbiddenError(ERROR_MESSAGES.VENDOR_NOT_LINKED);
    }
    // commissionRate is admin-only (set via approval or PATCH /vendors/:id) — strip it
    // here so a vendor owner can't self-set their own commission via PATCH /vendors/me.
    const { commissionRate: _commissionRate, ...selfServiceData } = data;
    return this.updateVendor(userVendorId, selfServiceData);
  }

  async updateVendor(vendorId: string, data: UpdateVendorRequest) {
    await sequelize.transaction(async (t) => {
      const vendor = await vendorsRepository.findById(vendorId, { transaction: t });
      if (!vendor) throw new NotFoundError('Vendor');

      if (data.categoryIds) {
        await assertCategoriesExist(data.categoryIds, t);
        await syncVendorCategories(vendorId, data.categoryIds, t);
      }

      const { categoryIds: _categoryIds, ...vendorFields } = data;
      const nameKey = data.businessName ? await assertVendorNameAvailable(data.businessName, t, vendorId) : undefined;
      if (vendorFields.bankDetails !== undefined) {
        vendorFields.bankDetails = validateBankDetailsChange(
          vendorFields.bankDetails,
          vendor.bankDetails as Record<string, unknown> | null,
        );
      }
      await vendorsRepository.update(
        vendorId,
        { ...vendorFields, ...(nameKey ? { businessNameKey: nameKey } : {}) } as Parameters<typeof vendorsRepository.update>[1],
        { transaction: t },
      );

      if (data.logoUrl !== undefined) {
        await deleteS3ObjectIfReplaced(vendor.logoUrl, data.logoUrl);
      }
      if (data.bannerUrl !== undefined) {
        await deleteS3ObjectIfReplaced(vendor.bannerUrl, data.bannerUrl);
      }
    });

    // New categories or a new entity type can require more documents: selling stops
    // until they are verified.
    if (data.categoryIds || data.entityType !== undefined) {
      await refreshVendorKycStatus(vendorId);
    }
    // Reload after commit — uncommitted vendor_categories are invisible on another connection.
    return this.getVendorById(vendorId);
  }

  async getKycChecklist(vendorId: string) {
    const vendor = await vendorsRepository.findById(vendorId);
    if (!vendor) throw new NotFoundError('Vendor');
    return buildKycChecklist(vendorId, vendor.entityType);
  }

  async getMyKycChecklist(userVendorId: string | null | undefined) {
    if (!userVendorId) {
      throw new ForbiddenError(ERROR_MESSAGES.VENDOR_NOT_LINKED);
    }
    return this.getKycChecklist(userVendorId);
  }

  async approveVendor(vendorId: string, data: ApproveVendorRequest, actorId: string) {
    await sequelize.transaction(async (t) => {
      const vendor = await vendorsRepository.findById(vendorId, { transaction: t, lock: true });
      if (!vendor) throw new NotFoundError('Vendor');
      if (vendor.status !== VENDOR_STATUS.PENDING) {
        throw new ValidationError(ERROR_MESSAGES.VENDOR_NOT_PENDING);
      }
      const checklist = await buildKycChecklist(vendorId, vendor.entityType, undefined, t);
      if (!checklist.isComplete) {
        throw new AppError(ERROR_MESSAGES.VENDOR_KYC_INCOMPLETE, 422, ERROR_CODES.VENDOR_KYC_INCOMPLETE);
      }
      assertBankAccountReady(vendor.bankDetails);

      await vendorsRepository.update(
        vendorId,
        {
          status: VENDOR_STATUS.APPROVED,
          kycVerified: true,
          commissionRate: data.commissionRate ?? vendor.commissionRate,
          rejectionReason: null,
          suspensionReason: null,
        },
        { transaction: t },
      );
      await logAudit({
        actorId,
        action: 'VENDOR_APPROVE',
        entityType: 'Vendor',
        entityId: vendorId,
        metadata: { vendorId, commissionRate: data.commissionRate ?? null, before: { status: 'PENDING' }, after: { status: 'APPROVED' } },
        transaction: t,
      });
    });

    const updated = await this.getVendorById(vendorId);
    const ownerId = await findVendorOwnerUserId(vendorId);
    if (ownerId) {
      void notificationsService.sendVendorApproved(ownerId, vendorId, {
        businessName: updated.businessName,
      });
    }
    return updated;
  }

  async rejectVendor(vendorId: string, data: RejectVendorRequest, actorId: string) {
    await sequelize.transaction(async (t) => {
      const vendor = await vendorsRepository.findById(vendorId, { transaction: t, lock: true });
      if (!vendor) throw new NotFoundError('Vendor');
      if (vendor.status !== VENDOR_STATUS.PENDING) {
        throw new ValidationError(ERROR_MESSAGES.VENDOR_NOT_PENDING);
      }

      await vendorsRepository.update(
        vendorId,
        {
          status: VENDOR_STATUS.REJECTED,
          rejectionReason: data.reason,
        },
        { transaction: t },
      );
      await logAudit({
        actorId,
        action: 'VENDOR_REJECT',
        entityType: 'Vendor',
        entityId: vendorId,
        metadata: { vendorId, reason: data.reason, before: { status: 'PENDING' }, after: { status: 'REJECTED' } },
        transaction: t,
      });
    });

    const updated = await this.getVendorById(vendorId);
    const ownerId = await findVendorOwnerUserId(vendorId);
    if (ownerId) {
      void notificationsService.sendVendorRejected(ownerId, vendorId, {
        businessName: updated.businessName,
        reason: data.reason,
      });
    }
    return updated;
  }

  suspendVendor(vendorId: string, data: SuspendVendorRequest, actorId: string): Promise<VendorDetailResult>;
  suspendVendor(vendorId: string, data: SuspendVendorRequest, actorId: string, options: { returnDetails: false }): Promise<void>;
  async suspendVendor(vendorId: string, data: SuspendVendorRequest, actorId: string, options?: { returnDetails: false }): Promise<VendorDetailResult | void> {
    const businessName = await sequelize.transaction(async (t) => {
      const vendor = await vendorsRepository.findById(vendorId, { transaction: t, lock: true });
      if (!vendor) throw new NotFoundError('Vendor');
      // Otherwise suspending and unsuspending would approve a vendor nobody had reviewed.
      if (vendor.status !== VENDOR_STATUS.APPROVED) throw new ValidationError(ERROR_MESSAGES.VENDOR_SUSPEND_NEEDS_APPROVED);

      await vendorsRepository.update(
        vendorId,
        { status: VENDOR_STATUS.SUSPENDED, suspensionReason: data.reason, suspendedUntil: data.suspendedUntil ?? null },
        { transaction: t },
      );
      await logAudit({
        actorId,
        action: 'VENDOR_SUSPEND',
        entityType: 'Vendor',
        entityId: vendorId,
        metadata: { vendorId, reason: data.reason, before: { status: 'APPROVED' }, after: { status: 'SUSPENDED', suspendedUntil: data.suspendedUntil?.toISOString() ?? null } },
        transaction: t,
      });

      if (data.cancelActiveOrders) {
        await cancelSuspendedVendorOrders(vendorId, actorId, t);
      }
      return vendor.businessName;
    });
    // Signed-in sessions are refused from the next request.
    const ownerId = await forgetStandingAndFindOwner(vendorId);
    if (ownerId) {
      void notificationsService.sendVendorSuspended(ownerId, vendorId, {
        businessName,
        reason: data.reason,
        untilSuffix: data.suspendedUntil ? ` It will be restored automatically on ${formatBlockDate(data.suspendedUntil)}.` : '',
      });
    }
    if (options?.returnDetails !== false) return this.getVendorById(vendorId);
  }

  unsuspendVendor(vendorId: string, actorId: string): Promise<VendorDetailResult>;
  unsuspendVendor(vendorId: string, actorId: string, options: { returnDetails: false }): Promise<void>;
  async unsuspendVendor(vendorId: string, actorId: string, options?: { returnDetails: false }): Promise<VendorDetailResult | void> {
    const businessName = await sequelize.transaction(async (t) => {
      const vendor = await vendorsRepository.findById(vendorId, { transaction: t, lock: true });
      if (!vendor) throw new NotFoundError('Vendor');
      if (vendor.status !== VENDOR_STATUS.SUSPENDED) {
        throw new ValidationError('Only suspended vendors can be unsuspended');
      }

      await vendorsRepository.update(
        vendorId,
        { status: VENDOR_STATUS.APPROVED, suspensionReason: null, suspendedUntil: null },
        { transaction: t },
      );
      await logAudit({
        actorId,
        action: 'VENDOR_UNSUSPEND',
        entityType: 'Vendor',
        entityId: vendorId,
        metadata: { vendorId, before: { status: 'SUSPENDED' }, after: { status: 'APPROVED' } },
        transaction: t,
      });
      return vendor.businessName;
    });
    const ownerId = await forgetStandingAndFindOwner(vendorId);
    if (ownerId) {
      void notificationsService.sendVendorApproved(ownerId, vendorId, {
        businessName,
      });
    }
    if (options?.returnDetails !== false) return this.getVendorById(vendorId);
  }

  async uploadDocument(vendorId: string, data: UploadDocumentRequest, actorId?: string) {
    const { document, previousUrl } = await sequelize.transaction(async (t) => {
      const vendor = await vendorsRepository.findById(vendorId, { transaction: t, lock: true });
      if (!vendor) throw new NotFoundError('Vendor');

      const existing = await VendorDocument.findOne({
        where: { vendorId, type: data.type },
        transaction: t,
      });

      if (existing) {
        const previousUrl = existing.url;
        await existing.update(
          {
            url: data.url,
            verified: false,
            verifiedById: null,
            // Clear rejectedAt so checklist returns to PENDING_REVIEW; keep reason visible.
            rejectedAt: null,
          },
          { transaction: t },
        );
        return { document: existing, previousUrl };
      }

      const created = await VendorDocument.create(
        {
          vendorId,
          type: data.type,
          url: data.url,
          verified: false,
          verifiedById: null,
          rejectionReason: null,
          rejectedAt: null,
        },
        { transaction: t },
      );
      return { document: created, previousUrl: null as string | null };
    });

    await deleteS3ObjectIfReplaced(previousUrl, data.url);
    // A new or replaced document is unverified: the vendor stops selling until it is.
    await refreshVendorKycStatus(vendorId);
    if (actorId) {
      await logAudit({
        actorId,
        action: 'KYC_DOCUMENT_UPLOADED_ON_BEHALF',
        entityType: 'VendorDocument',
        entityId: document.id,
        metadata: { vendorId, type: data.type, onBehalfOfVendor: true },
      });
    }
    void notifyKycDocumentReceived(document.id);
    return document;
  }

  async getVendorDocuments(vendorId: string) {
    const vendor = await vendorsRepository.findById(vendorId);
    if (!vendor) throw new NotFoundError('Vendor');

    return VendorDocument.findAll({ where: { vendorId } });
  }

  async uploadMyDocument(userVendorId: string | null | undefined, data: UploadDocumentRequest) {
    if (!userVendorId) {
      throw new ForbiddenError(ERROR_MESSAGES.VENDOR_NOT_LINKED);
    }
    return this.uploadDocument(userVendorId, data);
  }

  async getMyDocuments(userVendorId: string | null | undefined) {
    if (!userVendorId) {
      throw new ForbiddenError(ERROR_MESSAGES.VENDOR_NOT_LINKED);
    }
    return this.getVendorDocuments(userVendorId);
  }

  async deleteVendor(vendorId: string, actorId?: string, reason?: string) {
    const media = await sequelize.transaction(async (t) => {
      const vendor = await vendorsRepository.findById(vendorId, { transaction: t });
      if (!vendor) throw new NotFoundError('Vendor');

      const activeSubOrdersCount = await SubOrder.count({
        where: {
          vendorId,
          status: {
            [Op.in]: [ORDER_STATUS.PENDING, ORDER_STATUS.CONFIRMED, ORDER_STATUS.SHIPPED],
          },
        },
        transaction: t,
      });

      if (activeSubOrdersCount > 0) {
        throw new ValidationError('Cannot delete vendor with active suborders in progress. Settle or cancel all active orders first.');
      }

      await Product.update(
        { status: PRODUCT_STATUS.ARCHIVED },
        {
          where: {
            vendorId,
            status: { [Op.ne]: PRODUCT_STATUS.ARCHIVED },
          },
          transaction: t,
        },
      );

      const docs = await VendorDocument.findAll({
        where: { vendorId },
        attributes: ['url'],
        transaction: t,
        paranoid: false,
      });

      await VendorDocument.destroy({ where: { vendorId }, transaction: t });
      await VendorCategory.destroy({ where: { vendorId }, transaction: t });
      await vendorsRepository.softDelete(vendorId, { transaction: t });

      const vendorUsers = await User.findAll({ where: { vendorId }, transaction: t });
      const userIds = vendorUsers.map((u) => u.id);
      if (userIds.length > 0) {
        const customerRole = await Role.findOne({ where: { name: ROLES.CUSTOMER }, transaction: t });
        await User.update(
          {
            vendorId: null,
            ...(customerRole ? { roleId: customerRole.id } : {}),
          },
          { where: { vendorId }, transaction: t },
        );
        await RefreshToken.destroy({
          where: { userId: { [Op.in]: userIds } },
          transaction: t,
        });
        clearPermissionCache();
      }

      if (actorId) {
        await logAudit({
          actorId,
          action: 'VENDOR_DELETED',
          entityType: 'Vendor',
          entityId: vendorId,
          metadata: {
            vendorId,
            businessName: vendor.businessName,
            before: { deleted: false },
            after: { deleted: true },
            ...(reason ? { reason } : {}),
          },
          transaction: t,
        });
      }

      return {
        urls: [vendor.logoUrl, vendor.bannerUrl, ...docs.map((d) => d.url)],
      };
    });

    await cascadeDeleteEntityMedia(S3_ENTITY_TYPES.VENDORS, vendorId, media.urls);
  }

  async verifyDocument(documentId: string, actorId: string) {
    const document = await sequelize.transaction(async (t) => {
      const row = await VendorDocument.findByPk(documentId, { transaction: t });
      if (!row) throw new NotFoundError('VendorDocument');
      await vendorsRepository.findById(row.vendorId, { transaction: t, lock: true });
      await row.reload({ transaction: t, lock: true });

      await row.update(
        {
          verified: true,
          verifiedById: actorId,
          rejectionReason: null,
          rejectedAt: null,
        },
        { transaction: t },
      );
      return row;
    });

    // The last missing verification lets the vendor sell again.
    await refreshVendorKycStatus(document.vendorId);

    await logAudit({
      actorId,
      action: 'VENDOR_DOCUMENT_VERIFY',
      entityType: 'VendorDocument',
      entityId: document.id,
      metadata: { vendorId: document.vendorId, type: document.type, before: { verified: false }, after: { verified: true } },
    });
    void notifyKycDocumentApproved(document.id);
    return document;
  }

  async rejectDocument(
    documentId: string,
    data: RejectDocumentRequest,
    actorId: string,
  ): Promise<{ id: string; rejected: boolean; rejectionReason: string }> {
    const document = await sequelize.transaction(async (t) => {
      const row = await VendorDocument.findByPk(documentId, { transaction: t });
      if (!row) throw new NotFoundError('VendorDocument');
      await vendorsRepository.findById(row.vendorId, { transaction: t, lock: true });
      await row.reload({ transaction: t, lock: true });
      await row.update(
        {
          verified: false,
          verifiedById: null,
          rejectionReason: data.reason,
          rejectedAt: new Date(),
        },
        { transaction: t },
      );
      return row;
    });

    // A rejected document stops the vendor's sales until a new one is verified.
    await refreshVendorKycStatus(document.vendorId);

    await logAudit({
      actorId,
      action: 'VENDOR_DOCUMENT_REJECT',
      entityType: 'VendorDocument',
      entityId: document.id,
      metadata: {
        vendorId: document.vendorId,
        type: document.type,
        reason: data.reason,
      },
    });

    const ownerId = await findVendorOwnerUserId(document.vendorId);
    if (ownerId) {
      void notificationsService.sendKycDocumentRejected(ownerId, document.id, {
        reason: data.reason,
      });
    }
    return { id: document.id, rejected: true, rejectionReason: data.reason };
  }

  /** Used by products module to gate LIVE for category-specific KYC. */
  /** Nothing is submitted or approved for a suspended vendor. */
  async assertNotSuspended(vendorId: string) {
    const vendor = await vendorsRepository.findById(vendorId);
    if (vendor?.status === VENDOR_STATUS.SUSPENDED) throw new ValidationError(ERROR_MESSAGES.VENDOR_SUSPENDED_NO_PUBLISH);
  }

  async assertCategoriesKycSatisfied(vendorId: string, categoryIds: string[]) {
    const vendor = await vendorsRepository.findById(vendorId);
    if (!vendor) throw new NotFoundError('Vendor');
    const ok = await areCategoryDocumentsSatisfied(vendorId, vendor.entityType, categoryIds);
    if (!ok) {
      throw new AppError(ERROR_MESSAGES.VENDOR_KYC_BLOCKS_PRODUCT, 422, ERROR_CODES.VENDOR_KYC_BLOCKS_PRODUCT);
    }
  }

  /**
   * Returns a short-lived signed GET URL for a KYC document.
   * Allowed for the owning vendor or admins with vendor manage/approve.
   */
  async getDocumentViewUrl(documentId: string, actor: { vendorId?: string | null; roleId: string; role: { name: string } }) {
    const document = await VendorDocument.findByPk(documentId);
    if (!document) throw new NotFoundError('VendorDocument');

    const ownsDocument = Boolean(actor.vendorId && actor.vendorId === document.vendorId);
    if (!ownsDocument) {
      const perms = await resolvePermissionsForUser(actor);
      const canManage = perms.some((key) => key === PERMISSIONS.VENDOR_MANAGE || key === PERMISSIONS.VENDOR_APPROVE);
      if (!canManage) {
        throw new ForbiddenError(ERROR_MESSAGES.AUTH_REQUIRED);
      }
    }

    const key = extractS3KeyFromUrl(document.url);
    if (!key) {
      return { url: document.url };
    }
    const url = await signedGetObjectUrl(key);
    return { url };
  }

  async getDashboardSummary(
    vendorId: string,
    actor?: { id: string; role: { name: string }; roleId?: string },
  ): Promise<{
    todayOrders: number;
    pendingShipments: number;
    monthRevenue: number | null;
    pendingPayouts: number | null;
    performanceScore: number | null;
  }> {
    const vendor = await vendorsRepository.findById(vendorId);
    if (!vendor) throw new NotFoundError('Vendor');

    const { today, pending } = await vendorDashboardOrderCounts(vendorId);

    const canViewFinancials = !actor || (await userHasPermission(actor, PERMISSIONS.PAYOUT_VIEW));

    let monthRevenue: number | null = null;
    let pendingPayouts: number | null = null;

    if (canViewFinancials) {
      const [month] = await sequelize.query<{ revenuePaise: string | null }>(
        `SELECT COALESCE(SUM(${sqlGmvPaise('s')}), 0)::bigint AS "revenuePaise"
         FROM sub_orders s
         INNER JOIN orders o ON o.id = s."orderId"
         WHERE s."vendorId" = :vendorId
           AND o."createdAt" >= :monthStart
           AND ${GMV_SUB_ORDER_SQL}`,
        { replacements: { vendorId, monthStart: istStartOfMonth(new Date()) }, type: QueryTypes.SELECT },
      );
      // What the vendor will be paid for pending commission: net less 194-O TDS, GST on
      // commission and vendor-borne cashback cost — the payout run's own breakdown
      // (pricing/vendorPayout).
      const [pendingLedgers, settings] = await Promise.all([
        CommissionLedger.findAll({
          where: {
            vendorId,
            status: COMMISSION_STATUS.PENDING,
            // Not an online checkout still awaiting its payment: that is no sale yet.
            subOrderId: {
              [Op.in]: literal(`(
                SELECT s.id FROM sub_orders s INNER JOIN orders o ON o.id = s."orderId"
                WHERE s."vendorId" = ${sequelize.escape(vendorId)} AND ${PAID_OR_COD_ORDER_SQL}
              )`),
            },
          },
          attributes: [
            'netPayoutAmountPaise',
            'commissionAmountPaise',
            'taxableAmountPaise',
            'supplyTaxablePaise',
            'tdsRatePercent',
            'referenceType',
          ],
        }),
        settingsService.getPlatformSettings(),
      ]);
      const pendingPayout = vendorPayoutBreakdown(pendingLedgers, payoutRatesFromSettings(settings, vendor.state ?? null));
      monthRevenue = fromPaise(Number(month?.revenuePaise ?? 0));
      pendingPayouts = fromPaise(pendingPayout.payoutPaise);
    }

    return {
      todayOrders: Number(today?.orders ?? 0),
      pendingShipments: Number(pending?.shipments ?? 0),
      monthRevenue,
      pendingPayouts,
      performanceScore: vendor.performanceScore == null ? null : Number(vendor.performanceScore),
    };
  }

  /**
   * Vendor sales analytics for `VendorAnalytics` (revenue trend, top products,
   * fulfillment SLA). Trailing `windowDays` window (default 30) or explicit `from`/`to`
   * range, with optional category, payment method, and sort filters.
   *
   * Delivery SLA measures 72 hours from order placement to recorded delivery.
   */
  async getDashboardAnalytics(
    vendorId: string,
    options?: number | {
      from?: Date;
      to?: Date;
      windowDays?: number;
      categoryId?: string;
      paymentMethod?: string;
      sortBy?: 'revenue' | 'units';
    },
  ): Promise<{
    revenue: { date: string; amount: number }[];
    monthlyRevenue: { date: string; amount: number }[];
    topProducts: { id: string; name: string; unitsSold: number; revenue: number }[];
    fulfillmentSLA: { targetHours: number; deliveredCount: number; onTimePercent: number | null; latePercent: number | null };
  }> {
    const vendor = await vendorsRepository.findById(vendorId);
    if (!vendor) throw new NotFoundError('Vendor');

    const opts = typeof options === 'number' ? { windowDays: options } : (options ?? {});
    const windowDays = opts.windowDays ?? 30;

    // Days in India time: the window starts at midnight IST, and each day's revenue is
    // the sales between IST midnights.
    const now = new Date();
    const to = opts.to ?? now;
    const from =
      opts.from ??
      istStartOfDay(new Date(to.getTime() - (windowDays - 1) * 86_400_000));
    if (opts.from || opts.to) {
      assertReportRange({ from, to });
    }
    const fromDay = istDateString(from);
    const toDay = istDateString(to);

    const categoryJoin = opts.categoryId
      ? `INNER JOIN order_items oi ON oi."subOrderId" = s.id AND oi."deletedAt" IS NULL
         LEFT JOIN product_variants pv ON pv.id = oi."variantId"
         LEFT JOIN products p ON p.id = pv."productId"`
      : '';
    const revenueExpr = opts.categoryId ? sqlLineSubtotalPaise('oi') : sqlGmvPaise('s');
    const sharedFilters = [
      's."vendorId" = :vendorId',
      'o."createdAt" BETWEEN :from AND :to',
      GMV_SUB_ORDER_SQL,
      opts.paymentMethod ? 'o."paymentMethod" = :paymentMethod' : '',
      opts.categoryId ? 'COALESCE(oi."categoryId", p."categoryId") = :categoryId' : '',
    ]
      .filter(Boolean)
      .join(' AND ');

    const commonReplacements = {
      vendorId,
      from,
      to,
      ...(opts.categoryId ? { categoryId: opts.categoryId } : {}),
      ...(opts.paymentMethod ? { paymentMethod: opts.paymentMethod } : {}),
    };

    const topProductsOrderBy =
      opts.sortBy === 'units'
        ? '"unitsSold" DESC, "revenuePaise" DESC, pv."productId"'
        : '"revenuePaise" DESC, pv."productId"';

    const [revenueRows, topProductRows, [sla]] = await Promise.all([
      sequelize.query<{ day: string; revenuePaise: string }>(
        `WITH days AS (
           SELECT generate_series(:fromDay::date, :toDay::date, interval '1 day')::date AS day
         ),
         daily_revenue AS (
           SELECT ${sqlIstDay('o."createdAt"')}::date AS day,
                  SUM(${revenueExpr}) AS "revenuePaise"
           FROM sub_orders s
           INNER JOIN orders o ON o.id = s."orderId"
           ${categoryJoin}
           WHERE ${sharedFilters}
           GROUP BY 1
         )
         SELECT d.day::text AS day, COALESCE(r."revenuePaise", 0)::bigint AS "revenuePaise"
         FROM days d
         LEFT JOIN daily_revenue r ON r.day = d.day
         ORDER BY d.day ASC`,
        { replacements: { ...commonReplacements, fromDay, toDay }, type: QueryTypes.SELECT },
      ),
      sequelize.query<{
        productId: string;
        name: string;
        unitsSold: string;
        revenuePaise: string;
      }>(
        `SELECT pv."productId" AS "productId",
                (ARRAY_AGG(oi."productName" ORDER BY oi."createdAt" DESC))[1] AS "name",
                SUM(oi.quantity)::int AS "unitsSold",
                SUM(${sqlLineSubtotalPaise('oi')})::bigint AS "revenuePaise"
         FROM order_items oi
         INNER JOIN sub_orders s ON s.id = oi."subOrderId"
         INNER JOIN orders o ON o.id = s."orderId"
         INNER JOIN product_variants pv ON pv.id = oi."variantId"
         LEFT JOIN products p ON p.id = pv."productId"
         WHERE s."vendorId" = :vendorId
           AND oi."deletedAt" IS NULL
           AND o."createdAt" BETWEEN :from AND :to
           AND ${GMV_SUB_ORDER_SQL}
           ${opts.paymentMethod ? 'AND o."paymentMethod" = :paymentMethod' : ''}
           ${opts.categoryId ? 'AND COALESCE(oi."categoryId", p."categoryId") = :categoryId' : ''}
         GROUP BY pv."productId"
         HAVING SUM(oi.quantity) > 0
         ORDER BY ${topProductsOrderBy}
         LIMIT 10`,
        { replacements: commonReplacements, type: QueryTypes.SELECT },
      ),
      sequelize.query<{ delivered: string; onTime: string }>(
        // Use recorded delivery times so subsequent updates cannot change the SLA.
        `SELECT COUNT(DISTINCT s.id) AS delivered,
           COUNT(DISTINCT s.id) FILTER (
             WHERE sh."deliveredAt" <= s."createdAt" + :slaHours * interval '1 hour'
           ) AS "onTime"
         FROM sub_orders s
         INNER JOIN orders o ON o.id = s."orderId" AND o."deletedAt" IS NULL
         INNER JOIN shipments sh ON sh."subOrderId" = s.id AND sh."deletedAt" IS NULL
         ${categoryJoin}
         WHERE s."vendorId" = :vendorId
           AND s."deletedAt" IS NULL
           AND s.status = :delivered
           AND sh."deliveredAt" >= s."createdAt"
           AND s."createdAt" BETWEEN :from AND :to
           ${opts.paymentMethod ? 'AND o."paymentMethod" = :paymentMethod' : ''}
           ${opts.categoryId ? 'AND COALESCE(oi."categoryId", p."categoryId") = :categoryId' : ''}`,
        {
          replacements: {
            ...commonReplacements,
            delivered: ORDER_STATUS.DELIVERED,
            slaHours: VENDOR_FULFILLMENT_SLA_HOURS,
          },
          type: QueryTypes.SELECT,
        },
      ),
    ]);

    const deliveredCount = Number(sla?.delivered ?? 0);
    const onTimeCount = Number(sla?.onTime ?? 0);
    const onTimePercent = deliveredCount > 0 ? Math.round((onTimeCount / deliveredCount) * 10000) / 100 : null;
    const latePercent = deliveredCount > 0 ? Math.round(((deliveredCount - onTimeCount) / deliveredCount) * 10000) / 100 : null;

    return {
      revenue: revenueRows.map((row) => ({
        date: row.day,
        amount: fromPaise(Number(row.revenuePaise ?? 0)),
      })),
      monthlyRevenue: groupAnalyticsTrendByMonth(
        revenueRows.map(({ day, revenuePaise }) => ({ date: day, revenuePaise })),
      ).map(({ date, revenuePaise }) => ({ date, amount: fromPaise(revenuePaise) })),
      topProducts: topProductRows.map((row) => ({
        id: row.productId,
        name: row.name ?? '',
        unitsSold: Number(row.unitsSold ?? 0),
        revenue: fromPaise(Number(row.revenuePaise ?? 0)),
      })),
      fulfillmentSLA: { targetHours: VENDOR_FULFILLMENT_SLA_HOURS, deliveredCount, onTimePercent, latePercent },
    };
  }
}

export const vendorsService = new VendorsService();
