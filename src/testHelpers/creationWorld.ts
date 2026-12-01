/* Test HTTP envelopes intentionally exercise dynamic public JSON. */
/* eslint-disable @typescript-eslint/no-explicit-any */
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { env } from '@config/env';
import { sequelize, Role, User, Category } from '@database/models';
import { SKIP_ON_DEV_DB } from './catalogFixtures';
export interface CreationWorld {
  call: (
    method: string,
    path: string,
    body?: unknown,
    token?: string | null,
    headers?: Record<string, string>,
  ) => Promise<{ status: number; body: any; headers: Headers }>;
  user: () => { name: string; email: string; onboardingMode: string };
  vendor: () => {
    ownerMode: string;
    owner: { name: string; email: string; onboardingMode: string };
    businessName: string;
    entityType: string;
    categoryIds: string[];
    bankDetails: Record<string, string>;
  };
  actor: User;
  other: User;
  tokenFor: (user: User) => string;
  customerRole: Role;
  category: Category;
  close: () => Promise<void>;
}
export async function creationWorld(): Promise<CreationWorld> {
  if (SKIP_ON_DEV_DB) throw new Error(String(SKIP_ON_DEV_DB));
  await sequelize.authenticate();
  const [customerRole] = await Role.findOrCreate({ where: { name: 'CUSTOMER' } });
  await Role.findOrCreate({ where: { name: 'VENDOR_OWNER' } });
  const [adminRole] = await Role.findOrCreate({ where: { name: 'SUPER_ADMIN' } });
  const actor = await User.create({
    email: `world-admin-${randomUUID()}@example.invalid`,
    name: 'Admin fixture',
    roleId: adminRole.id,
    status: 'ACTIVE',
    emailVerified: true,
  } as never);
  const other = await User.create({
    email: `world-admin-${randomUUID()}@example.invalid`,
    name: 'Other fixture',
    roleId: adminRole.id,
    status: 'ACTIVE',
    emailVerified: true,
  } as never);
  const tokenFor = (user: User) =>
    jwt.sign(
      {
        sub: user.id,
        email: user.email,
        roleId: user.roleId,
        roleName: 'SUPER_ADMIN',
        vendorId: user.vendorId,
        sessionVersion: user.sessionVersion ?? 0,
      },
      env.JWT_SECRET,
      { expiresIn: '10m' },
    );
  const category = await Category.create({
    name: `HTTP category ${randomUUID()}`,
    slug: `http-${randomUUID()}`,
    status: 'ACTIVE',
  } as never);
  const { app } = await import('../app');
  const server: Server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  const call = async (
    method: string,
    path: string,
    body?: unknown,
    token: string | null = tokenFor(actor),
    headers: Record<string, string> = {},
  ) => {
    const response = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as any, headers: response.headers };
  };
  const user = () => ({ name: 'Customer fixture', email: `http-customer-${randomUUID()}@example.invalid`, onboardingMode: 'INVITE' });
  const vendor = () => ({
    ownerMode: 'NEW_USER',
    owner: { name: 'Owner fixture', email: `http-owner-${randomUUID()}@example.invalid`, onboardingMode: 'INVITE' },
    businessName: `HTTP store ${randomUUID()}`,
    entityType: 'SOLE_PROPRIETORSHIP',
    categoryIds: [String(category.id)],
    bankDetails: { bankName: 'Test Bank', accountHolderName: 'Owner fixture', accountNumber: '123456789', ifscCode: 'TEST0000001' },
  });
  return {
    call,
    user,
    vendor,
    actor,
    other,
    tokenFor,
    customerRole,
    category,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    },
  };
}
