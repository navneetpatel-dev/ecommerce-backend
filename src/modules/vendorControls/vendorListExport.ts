import type { Response } from 'express';
import { streamCsv } from '@core/export/sendCsv';
import { logAudit } from '@modules/audit/audit.service';
import { vendorsService } from '@modules/vendors/vendors.service';
import type { VendorListCursor } from '@modules/vendors/vendors.repository';
import { GetVendorsQuerySchema, type GetVendorsQuery } from '@modules/vendors/vendors.dto';

const PAGE = 100;

/** The latest time a row may have been created for this export: when it started, or the filter's own limit if that is earlier. */
const frozenAt = (limit: Date | undefined, startedAt: Date): Date => (limit && limit < startedAt ? limit : startedAt);


export const ExportVendorsQuerySchema = GetVendorsQuerySchema.omit({ page: true, limit: true });

const HEADERS = ['Business name', 'Status', 'Entity type', 'GSTIN', 'State', 'Commission rate %', 'COD', 'KYC verified', 'Restricted', 'Signed up'];

/** Every store the list's filters match, as a CSV download. The request is logged with its filters. */
export async function streamVendorsCsv(res: Response, filters: Omit<GetVendorsQuery, 'page' | 'limit'>, actorId: string): Promise<void> {
  // Stores created while the file is being written are left out, so the pages cannot shift and repeat or skip any.
  const frozen = { ...filters, createdTo: frozenAt(filters.createdTo, new Date()) };
  await logAudit({ actorId, action: 'VENDOR_LIST_EXPORTED', entityType: 'Vendor', entityId: actorId, metadata: { userId: actorId, started: true, filters: Object.keys(filters).filter((key) => (filters as Record<string, unknown>)[key] !== undefined) } });
  // Each page starts where the last one ended, so a long file never re-counts or skips past earlier rows.
  let after: VendorListCursor | null = null;
  await streamCsv(
    res,
    'vendors',
    HEADERS,
    async () => {
      const result = await vendorsService.getVendorsPageAfter(frozen, after, PAGE);
      after = result.next;
      return result.vendors.map((vendor) => [
        vendor.businessName as string,
        vendor.status as string,
        vendor.entityType as string | null,
        vendor.gstNumber as string | null,
        vendor.state as string | null,
        vendor.commissionRate as number | null,
        vendor.codEnabled as boolean,
        vendor.kycVerified as boolean,
        Boolean(vendor.restrictedAt),
        vendor.createdAt as Date,
      ]);
    },
    PAGE,
  );
}
