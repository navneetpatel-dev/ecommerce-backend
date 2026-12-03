import { randomUUID } from 'node:crypto';
import { sequelize } from '@database/models';
import { ValidationError } from '@core/errors/ValidationError';
import { readImportSource } from './import.source';
import { suggestMapping } from './import.fields';
import { loadImport, insertImport, saveImport } from './import.store';
import { planImport } from './import.plan';
import { assertImportVendor, assertImportAuthority } from './import.authority';
import { validateImportAssets } from './import.images';
import { drainProductImports } from './import.worker';
import type { ImportActor, ImportSession, ImportAsset } from './import.types';
export async function createImport(actor: ImportActor, file: Express.Multer.File, targetVendorId?: string) {
  const vendorId = actor.canManage ? targetVendorId : actor.vendorId;
  if (!vendorId || (!actor.canManage && targetVendorId && targetVendorId !== vendorId))
    throw new ValidationError('Choose the approved vendor for this import.');
  await assertImportVendor(vendorId);
  const source = await readImportSource(file);
  const session: ImportSession = {
    id: randomUUID(),
    actorId: actor.id,
    vendorId,
    status: 'DRAFT',
    createdAt: new Date(),
    updatedAt: new Date(),
    data: {
      source,
      mapping: suggestMapping(source.headers),
      assets: [],
      groups: [],
      revision: 1,
      allowIncomplete: false,
      onBehalf: actor.canManage,
      impersonatedBy: actor.impersonatedBy ?? null,
      unusedAssets: [],
      imageOverrides: {},
    },
  };
  await insertImport(session);
  return session;
}
function assertEditable(session: ImportSession) {
  if (session.status === 'QUEUED' || session.status === 'RUNNING')
    throw new ValidationError('Wait for this import to finish, or cancel pending groups first.');
}
export async function replaceImportSource(id: string, actor: ImportActor, file: Express.Multer.File) {
  const source = await readImportSource(file);
  return sequelize.transaction(async (t) => {
    const session = await loadImport(id, actor, t);
    assertEditable(session);
    session.data.source = source;
    session.data.mapping = suggestMapping(source.headers);
    session.data.groups = session.data.groups.filter((g) => g.status === 'CREATED');
    session.data.revision++;
    session.status = 'DRAFT';
    await saveImport(session, t);
    return session;
  });
}
export type ValidateImportInput = {
  revision: number;
  mapping: Record<string, string>;
  assets: ImportAsset[];
  allowIncomplete: boolean;
  imageOverrides: ImportSession['data']['imageOverrides'];
};
export async function validateImport(id: string, actor: ImportActor, input: ValidateImportInput) {
  return sequelize.transaction(async (t) => {
    const session = await loadImport(id, actor, t);
    assertEditable(session);
    if (input.revision !== session.data.revision)
      throw new ValidationError('This import changed in another tab. Reload it and validate again.');
    await assertImportAuthority(session, actor.canManage ? actor.id : null);
    Object.assign(session.data, input); // revision is incremented by the planner
    await validateImportAssets(id, session.data, actor);
    await planImport(session.data, session.vendorId);
    session.status = 'VALIDATED';
    await saveImport(session, t);
    return session;
  });
}
export async function commitImport(id: string, actor: ImportActor, revision: number, allowPartial: boolean) {
  const result = await sequelize.transaction(async (t) => {
    const session = await loadImport(id, actor, t);
    if (session.status === 'RUNNING' || session.status === 'QUEUED') return session;
    if (session.status === 'COMPLETED' && session.data.groups.every((g) => g.status === 'CREATED')) return session;
    if (session.status !== 'VALIDATED' || revision !== session.data.revision)
      throw new ValidationError('Validate the current file and images before creating drafts.');
    await assertImportAuthority(session, actor.canManage ? actor.id : null);
    if (!allowPartial && session.data.groups.some((g) => g.status === 'BLOCKED'))
      throw new ValidationError('Fix blocked products or explicitly choose to import only ready products.');
    if (!session.data.groups.some((g) => g.status === 'READY')) throw new ValidationError('There are no ready products to import.');
    for (const group of session.data.groups) if (group.status === 'READY') group.status = 'PENDING';
    session.data.committedByManagerId = actor.canManage ? actor.id : undefined;
    session.data.impersonatedBy = actor.impersonatedBy ?? null;
    session.status = 'QUEUED';
    await saveImport(session, t);
    return session;
  });
  void drainProductImports();
  return result;
}
export async function cancelImport(id: string, actor: ImportActor) {
  return sequelize.transaction(async (t) => {
    const session = await loadImport(id, actor, t);
    if (session.status === 'COMPLETED' || session.status === 'CANCELLED') return session;
    session.status = 'CANCELLED';
    for (const group of session.data.groups)
      if (group.status === 'PENDING') {
        group.status = 'READY';
        group.warnings.push('Cancelled before creation.');
      }
    await saveImport(session, t);
    return session;
  });
}

/** Persist successful uploads immediately so reloading the page does not lose image matching. */
export async function updateImportAssets(id: string, actor: ImportActor, revision: number, assets: ImportAsset[]) {
  return sequelize.transaction(async (t) => {
    const session = await loadImport(id, actor, t);
    assertEditable(session);
    if (revision !== session.data.revision) throw new ValidationError('This import changed. Reload before uploading more files.');
    const previous = new Set(session.data.assets.map((asset) => asset.url));
    session.data.assets = assets;
    await validateImportAssets(
      id,
      session.data,
      actor,
      new Set(assets.filter((asset) => !previous.has(asset.url)).map((asset) => asset.url)),
    );
    session.data.revision++;
    session.status = 'DRAFT';
    await saveImport(session, t);
    return session;
  });
}
