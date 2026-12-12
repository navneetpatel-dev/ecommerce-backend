import { Op, type Transaction } from 'sequelize';
import { DocumentRequirement } from '@database/models/documentRequirement.model';
import { Category } from '@database/models/category.model';
import { VendorDocument } from '@database/models/vendorDocument.model';
import { VendorCategory } from '@database/models/vendorCategory.model';
import { Vendor } from '@database/models/vendor.model';
import {
  VENDOR_DOCUMENT_CHECKLIST_STATUS,
  VENDOR_DOCUMENT_TYPE,
  type VendorDocumentChecklistStatus,
  type VendorDocumentType,
  type VendorEntityType,
} from '@core/constants/statuses';

const UNIVERSAL_BASE_TYPES: VendorDocumentType[] = [
  VENDOR_DOCUMENT_TYPE.GST_CERT,
  VENDOR_DOCUMENT_TYPE.PAN,
  VENDOR_DOCUMENT_TYPE.AADHAAR,
  VENDOR_DOCUMENT_TYPE.BANK_PROOF,
  VENDOR_DOCUMENT_TYPE.ADDRESS_PROOF,
  VENDOR_DOCUMENT_TYPE.AUTHORIZED_SIGNATORY_ID,
];

async function loadCategoryParents(categoryIds: string[], transaction?: Transaction) {
  const parentsById = new Map<string, string | null>();
  const seen = new Set(categoryIds.filter(Boolean));
  let frontier = [...seen];
  while (frontier.length > 0) {
    const parents = await Category.findAll({
      where: { id: { [Op.in]: frontier } },
      attributes: ['id', 'parentId'],
      transaction,
    });
    frontier = [];
    for (const row of parents) {
      parentsById.set(row.id, row.parentId);
      if (row.parentId && !seen.has(row.parentId)) {
        seen.add(row.parentId);
        frontier.push(row.parentId);
      }
    }
  }
  return parentsById;
}

function categoryIdsWithAncestors(categoryIds: string[], parentsById: Map<string, string | null>) {
  const ids = new Set(categoryIds.filter(Boolean));
  for (const id of ids) {
    const parentId = parentsById.get(id);
    if (parentId) ids.add(parentId);
  }
  return [...ids];
}

/** Walk parentId chain so child categories inherit food/regulated requirements. */
export async function expandCategoryIdsWithAncestors(categoryIds: string[], transaction?: Transaction): Promise<string[]> {
  return categoryIdsWithAncestors(categoryIds, await loadCategoryParents(categoryIds, transaction));
}

/**
 * Single source of truth for required KYC document types for a vendor context.
 * Queries DocumentRequirement — not hardcoded if/else — so new regulated categories
 * only need seed/data changes.
 */
export async function resolveRequiredDocuments(
  entityType: VendorEntityType | null | undefined,
  selectedCategoryIds: string[] = [],
  transaction?: Transaction,
): Promise<VendorDocumentType[]> {
  const categoryIds = await expandCategoryIdsWithAncestors(selectedCategoryIds, transaction);

  const orClauses: Record<string, unknown>[] = [{ entityType: null, categoryId: null }];
  if (entityType) {
    orClauses.push({ entityType, categoryId: null });
  }
  if (categoryIds.length > 0) {
    orClauses.push({ categoryId: { [Op.in]: categoryIds } });
  }

  const rows = await DocumentRequirement.findAll({
    where: {
      isMandatory: true,
      [Op.or]: orClauses,
    },
    attributes: ['documentType'],
    transaction,
  });

  const types = new Set<VendorDocumentType>(rows.map((row) => row.documentType));

  // Safety: if seeder not run yet, still require the universal base set.
  if (types.size === 0) {
    for (const type of UNIVERSAL_BASE_TYPES) types.add(type);
  }

  return [...types].sort();
}

/** Resolve list badges together so a paginated directory does not fetch KYC per vendor. */
export async function loadVendorListKyc(
  vendors: Pick<Vendor, 'id' | 'entityType'>[],
): Promise<Map<string, { categoryIds: string[]; kycComplete: boolean }>> {
  if (!vendors.length) return new Map<string, { categoryIds: string[]; kycComplete: boolean }>();
  const vendorIds = vendors.map(({ id }) => id);
  const [links, documents, rules] = await Promise.all([
    VendorCategory.findAll({ where: { vendorId: { [Op.in]: vendorIds } }, attributes: ['vendorId', 'categoryId'] }),
    VendorDocument.findAll({ where: { vendorId: { [Op.in]: vendorIds } }, attributes: ['vendorId', 'type', 'verified'] }),
    DocumentRequirement.findAll({ where: { isMandatory: true }, attributes: ['entityType', 'categoryId', 'documentType'] }),
  ]);
  const parents = await loadCategoryParents(links.map(({ categoryId }) => categoryId));
  const categoriesByVendor = new Map<string, string[]>();
  for (const { vendorId, categoryId } of links) {
    const categories = categoriesByVendor.get(vendorId) ?? [];
    categories.push(categoryId);
    categoriesByVendor.set(vendorId, categories);
  }
  const documentsByVendor = new Map<string, Map<VendorDocumentType, boolean>>();
  for (const { vendorId, type, verified } of documents) {
    const byType = documentsByVendor.get(vendorId) ?? new Map<VendorDocumentType, boolean>();
    byType.set(type, verified);
    documentsByVendor.set(vendorId, byType);
  }

  return new Map(vendors.map(({ id, entityType }) => {
    const categoryIds = categoriesByVendor.get(id) ?? [];
    const inherited = new Set(categoryIdsWithAncestors(categoryIds, parents));
    const required = rules
      .filter((rule) => rule.categoryId ? inherited.has(rule.categoryId) : !rule.entityType || rule.entityType === entityType)
      .map(({ documentType }) => documentType);
    const documents = documentsByVendor.get(id);
    const kycComplete = (required.length ? required : UNIVERSAL_BASE_TYPES).every((type) => documents?.get(type));
    return [id, { categoryIds, kycComplete }] as const;
  }));
}

export type KycChecklistItem = {
  documentType: VendorDocumentType;
  status: VendorDocumentChecklistStatus;
  documentId: string | null;
  url: string | null;
  verified: boolean;
  rejectionReason: string | null;
  verifiedById: string | null;
  /** The day the document lapses (a licence, a certificate), if it has one. */
  expiresAt: string | null;
};

export async function buildKycChecklist(
  vendorId: string,
  entityType: VendorEntityType | null | undefined,
  categoryIds?: string[],
  transaction?: Transaction,
): Promise<{
  requiredDocumentTypes: VendorDocumentType[];
  items: KycChecklistItem[];
  isComplete: boolean;
}> {
  let selectedCategoryIds = categoryIds;
  if (!selectedCategoryIds) {
    const links = await VendorCategory.findAll({
      where: { vendorId },
      attributes: ['categoryId'],
      transaction,
    });
    selectedCategoryIds = links.map((link) => link.categoryId);
  }

  const requiredDocumentTypes = await resolveRequiredDocuments(entityType, selectedCategoryIds, transaction);
  const documents = await VendorDocument.findAll({ where: { vendorId }, transaction });
  const byType = new Map(documents.map((doc) => [doc.type, doc]));

  const items: KycChecklistItem[] = requiredDocumentTypes.map((documentType) => {
    const doc = byType.get(documentType);
    if (!doc) {
      return {
        documentType,
        status: VENDOR_DOCUMENT_CHECKLIST_STATUS.NOT_UPLOADED,
        documentId: null,
        url: null,
        verified: false,
        rejectionReason: null,
        verifiedById: null,
        expiresAt: null,
      };
    }
    if (doc.verified) {
      return {
        documentType,
        status: VENDOR_DOCUMENT_CHECKLIST_STATUS.VERIFIED,
        documentId: doc.id,
        url: doc.url,
        verified: true,
        rejectionReason: null,
        verifiedById: doc.verifiedById,
        expiresAt: doc.expiresAt ?? null,
      };
    }
    if (doc.rejectedAt) {
      return {
        documentType,
        status: VENDOR_DOCUMENT_CHECKLIST_STATUS.REJECTED,
        documentId: doc.id,
        url: doc.url,
        verified: false,
        rejectionReason: doc.rejectionReason,
        verifiedById: null,
        expiresAt: doc.expiresAt ?? null,
      };
    }
    return {
      documentType,
      status: VENDOR_DOCUMENT_CHECKLIST_STATUS.PENDING_REVIEW,
      documentId: doc.id,
      url: doc.url,
      verified: false,
      rejectionReason: doc.rejectionReason,
      verifiedById: null,
      expiresAt: doc.expiresAt ?? null,
    };
  });

  const isComplete = items.every((item) => item.status === VENDOR_DOCUMENT_CHECKLIST_STATUS.VERIFIED);
  return { requiredDocumentTypes, items, isComplete };
}

/** True when every required doc for these categories is verified (for product LIVE gate). */
export async function areCategoryDocumentsSatisfied(
  vendorId: string,
  entityType: VendorEntityType | null | undefined,
  categoryIds: string[],
): Promise<boolean> {
  const required = await resolveRequiredDocuments(entityType, categoryIds);
  if (required.length === 0) return true;

  const documents = await VendorDocument.findAll({
    where: { vendorId, type: { [Op.in]: required }, verified: true },
    attributes: ['type'],
  });
  const verified = new Set(documents.map((doc) => doc.type));
  return required.every((type) => verified.has(type));
}

/**
 * Recompute and store whether every KYC document the vendor needs is verified
 * (`vendors.kycVerified`). A vendor sells only while it is APPROVED and this holds, so
 * call it after anything that changes the answer: a document uploaded, replaced,
 * verified or rejected, or the vendor's categories or entity type changed. Returns the
 * new value.
 */
export async function refreshVendorKycStatus(vendorId: string): Promise<boolean> {
  const vendor = await Vendor.findByPk(vendorId, { attributes: ['id', 'entityType', 'kycVerified'] });
  if (!vendor) return false;
  const { isComplete } = await buildKycChecklist(vendorId, vendor.entityType);
  if (vendor.kycVerified !== isComplete) {
    await vendor.update({ kycVerified: isComplete });
  }
  return isComplete;
}
