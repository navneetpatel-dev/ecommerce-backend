import { blockWhenRestricted } from '@modules/userControls/restrictMode';
import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { authenticate } from '@middleware/auth.middleware';
import { authorize } from '@middleware/rbac.middleware';
import { requireApprovedVendor } from '@modules/vendors/vendorApprovalGate';
import { PERMISSIONS } from '@core/permissions/permissionKeys';
import { asyncHandler } from '@core/http/asyncHandler';
import { ok } from '@core/http/ApiResponse';
import { ValidationError } from '@core/errors/ValidationError';
import { escapeCsvField, neutralizeCsvFormula } from '@core/export/csvCell';
import { productActor } from '../productActor';
import { loadImport, listImports } from './import.store';
import { createImport, replaceImportSource, validateImport, commitImport, cancelImport, updateImportAssets } from './import.service';
import { IMPORT_FIELDS, REQUIRED_IMPORT_FIELDS } from './import.fields';
import { IMPORT_INSTRUCTIONS, templateCsv, templateWorkbook } from './import.template';
const router = Router();
router.use(authenticate, requireApprovedVendor, authorize(PERMISSIONS.PRODUCT_CREATE));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024, files: 1, fields: 2 } }).single('file');
router.param('importId', (req, _res, next, id) => {
  if (!z.string().uuid().safeParse(id).success) return next(new ValidationError('Invalid import session id.'));
  next();
});
const uploadFile: typeof upload = (req, res, next) =>
  upload(req, res, (error: unknown) => next(error ? new ValidationError('Choose one CSV or XLSX file up to 2MB.') : undefined));
const requireFile = (file?: Express.Multer.File) => {
  if (!file) throw new ValidationError('Choose a CSV or XLSX file.');
  return file;
};
const actorFor: typeof productActor = async (req) => ({ ...(await productActor(req)), impersonatedBy: req.user?.impersonatedBy ?? null });
router.get('/fields', (_req, res) => {
  res.json(ok({ fields: IMPORT_FIELDS, required: REQUIRED_IMPORT_FIELDS, instructions: IMPORT_INSTRUCTIONS }));
});
router.get(
  '/template',
  asyncHandler(async (req, res) => {
    const xlsx = req.query.format === 'xlsx';
    res.attachment(`products-template.${xlsx ? 'xlsx' : 'csv'}`);
    res.type(xlsx ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'text/csv');
    res.send(xlsx ? Buffer.from(await templateWorkbook()) : await templateCsv());
  }),
);
router.get(
  '/',
  asyncHandler(async (req, res) => {
    const { vendorId } = z.object({ vendorId: z.string().uuid().optional() }).parse(req.query);
    res.json(ok(await listImports(await actorFor(req), vendorId)));
  }),
);
router.post(
  '/',
  blockWhenRestricted('vendor'),
  uploadFile,
  asyncHandler(async (req, res) => {
    const vendorId = req.body.vendorId ? z.string().uuid().parse(req.body.vendorId) : undefined;
    res.status(201).json(ok(await createImport(await actorFor(req), requireFile(req.file), vendorId)));
  }),
);
router.get(
  '/:importId',
  asyncHandler(async (req, res) => {
    res.json(ok(await loadImport(req.params.importId!, await actorFor(req))));
  }),
);
router.post(
  '/:importId/file',
  uploadFile,
  asyncHandler(async (req, res) => {
    res.json(ok(await replaceImportSource(req.params.importId!, await actorFor(req), requireFile(req.file))));
  }),
);
const validation = z.object({
  revision: z.number().int().positive(),
  mapping: z.record(z.string().max(100), z.string().max(50)),
  assets: z.array(z.object({ filename: z.string().min(1).max(255), url: z.string().url().max(2048) })).max(1000),
  allowIncomplete: z.boolean().default(false),
  imageOverrides: z
    .record(
      z.string().max(100),
      z.array(z.object({ filename: z.string().min(1).max(255), sku: z.string().min(1).max(64).optional() })).max(10),
    )
    .default({}),
});
router.patch(
  '/:importId/assets',
  asyncHandler(async (req, res) => {
    const body = z.object({ revision: z.number().int().positive(), assets: validation.shape.assets }).parse(req.body);
    res.json(ok(await updateImportAssets(req.params.importId!, await actorFor(req), body.revision, body.assets)));
  }),
);
router.post(
  '/:importId/validate',
  asyncHandler(async (req, res) => {
    res.json(ok(await validateImport(req.params.importId!, await actorFor(req), validation.parse(req.body))));
  }),
);
router.post(
  '/:importId/commit',
  asyncHandler(async (req, res) => {
    const body = z.object({ revision: z.number().int().positive(), allowPartial: z.boolean().default(false) }).parse(req.body);
    res.json(ok(await commitImport(req.params.importId!, await actorFor(req), body.revision, body.allowPartial)));
  }),
);
router.post(
  '/:importId/cancel',
  asyncHandler(async (req, res) => {
    res.json(ok(await cancelImport(req.params.importId!, await actorFor(req))));
  }),
);
router.get(
  '/:importId/errors',
  asyncHandler(async (req, res) => {
    const session = await loadImport(req.params.importId!, await actorFor(req));
    const rows = session.data.groups.flatMap((group) => [
      ...group.issues.map((issue) => [
        session.data.source.sheet,
        String(issue.line),
        group.key,
        issue.sku ?? '',
        issue.field,
        issue.value,
        issue.message,
      ]),
      ...(group.error ? [[session.data.source.sheet, String(group.lines[0]), group.key, '', 'commit', '', group.error]] : []),
    ]);
    res
      .attachment('product-import-errors.csv')
      .type('text/csv')
      .send(
        [['sheet', 'sourceRow', 'productKey', 'sku', 'field', 'value', 'message'], ...rows]
          .map((row) => row.map((cell) => escapeCsvField(neutralizeCsvFormula(cell))).join(','))
          .join('\r\n'),
      );
  }),
);
export default router;
