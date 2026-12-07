import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Router } from 'express';
import { authenticate } from '@middleware/auth.middleware';
import adminNotesRoutes from '@modules/adminNotes/adminNotes.routes';
import adminTagsRoutes from '@modules/adminTags/adminTags.routes';
import { customerControlsRouter } from '../customerControls.routes';
import { userControlsRouter, vendorControlsRouter } from '../entityControls.routes';
import { vendorExtrasRouter } from '@modules/vendorControls/vendorExtras.routes';

type Layer = { route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: unknown }> } };

/** Every route a router answers, with the functions that run before its handler. */
function routesOf(router: Router) {
  return (router as unknown as { stack: Layer[] }).stack
    .filter((layer) => layer.route)
    .map((layer) => ({
      label: `${Object.keys(layer.route!.methods).join(',').toUpperCase()} ${layer.route!.path}`,
      handlers: layer.route!.stack.map((entry) => entry.handle),
    }));
}

const asksForPermission = (handle: unknown) =>
  typeof handle === 'function' && Array.isArray((handle as { requiresPermissions?: unknown }).requiresPermissions) && (handle as { requiresPermissions: unknown[] }).requiresPermissions.length > 0;

function problems(router: Router): string[] {
  return routesOf(router).flatMap((route) => {
    const found: string[] = [];
    if (route.handlers[0] !== authenticate) found.push(`${route.label} does not start with authenticate`);
    if (!route.handlers.some(asksForPermission)) found.push(`${route.label} has no authorize(...) with a permission`);
    return found;
  });
}

describe('Super Admin control routes are never left open', () => {
  const routers: Array<[string, Router, number]> = [
    ['notes', adminNotesRoutes, 4],
    ['tags', adminTagsRoutes, 3],
    ['user controls', userControlsRouter, 10],
    ['vendor controls', vendorControlsRouter, 9],
    ['customer controls', customerControlsRouter, 15],
    ['vendor extras', vendorExtrasRouter, 4],
  ];
  for (const [name, router, minimum] of routers) {
    it(`${name}: every route needs a signed-in admin with a permission`, () => {
      assert.deepEqual(problems(router), []);
      assert.ok(routesOf(router).length >= minimum, `${name} has fewer routes than expected`);
    });
  }
});
