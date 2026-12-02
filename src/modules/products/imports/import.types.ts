import type { CreateProductRequest, AddVariantRequest } from '../products.dto';
export type SourceRow = { line: number; cells: string[] };
export type ImportSource = { filename: string; sheet: string; headers: string[]; rows: SourceRow[] };
export type ImportIssue = {
  sku?: string;
  line: number;
  field: string;
  value: string;
  message: string;
};
export type ImportAsset = { filename: string; url: string };
export type ImportImage = { filename: string; url: string; sku?: string };
export type ImportGroup = {
  category: string;
  key: string;
  lines: number[];
  name: string;
  status: 'READY' | 'BLOCKED' | 'PENDING' | 'CREATED' | 'FAILED';
  product?: CreateProductRequest;
  variants: AddVariantRequest[];
  images: ImportImage[];
  issues: ImportIssue[];
  warnings: string[];
  displayPrices: number[];
  productId?: string;
  error?: string;
};
export type ImportData = {
  source: ImportSource;
  mapping: Record<string, string>;
  assets: ImportAsset[];
  groups: ImportGroup[];
  revision: number;
  allowIncomplete: boolean;
  onBehalf: boolean;
  impersonatedBy: string | null;
  unusedAssets: string[];
  imageOverrides: Record<string, { filename: string; sku?: string }[]>;
};
export type ImportSession = {
  id: string;
  actorId: string;
  vendorId: string;
  status: 'DRAFT' | 'VALIDATED' | 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'CANCELLED';
  data: ImportData;
  createdAt: Date;
  updatedAt: Date;
};
export type ImportActor = { id: string; vendorId: string | null; canManage: boolean; impersonatedBy?: string | null };
