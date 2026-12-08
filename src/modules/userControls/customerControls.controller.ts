import type { Request, Response } from 'express';
import { asyncHandler } from '@core/http/asyncHandler';
import { ok } from '@core/http/ApiResponse';
import { blacklistCustomerAddress, createCustomerAddress, editCustomerAddress, listCustomerAddresses, unblacklistCustomerAddress, verifyCustomerAddress } from './adminAddresses';
import { addToCustomerCart, cancelCustomerOrder, changeCustomerCartLine, customerCart, issueSupportCoupon, placeAssistedOrder, quoteAssistedOrder, removeCustomerCartLine } from './assistedCheckout';
import { contentCounts, listCustomerContentItems, moderateCustomerContent } from './contentModeration';
import { adjustCustomerBalance, customerReturns, customerTickets, customerWallet } from './customerViews';
import { cashbackView } from './rewardsView';

const actor = (req: Request) => ({ id: req.user!.id });
const id = (req: Request) => req.params.id!;
const page = (req: Request) => req.query as unknown as { page: number; limit: number };
const idempotencyKey = (req: Request) => {
  const raw = req.headers['idempotency-key'];
  return typeof raw === 'string' && raw.trim() ? raw.trim().slice(0, 128) : undefined;
};

export const customerControls = {
  returns: asyncHandler(async (req: Request, res: Response) => {
    const result = await customerReturns(id(req), page(req));
    res.json(ok(result.items, { pagination: result.pagination }));
  }),
  tickets: asyncHandler(async (req: Request, res: Response) => {
    const result = await customerTickets(id(req), page(req));
    res.json(ok(result.items, { pagination: result.pagination }));
  }),
  wallet: asyncHandler(async (req: Request, res: Response) => res.json(ok(await customerWallet(id(req), page(req))))),
  cashback: asyncHandler(async (req: Request, res: Response) => res.json(ok(await cashbackView(id(req))))),
  adjustBalance: asyncHandler(async (req: Request, res: Response) => res.json(ok(await adjustCustomerBalance(id(req), req.body, actor(req))))),

  addresses: asyncHandler(async (req: Request, res: Response) => res.json(ok(await listCustomerAddresses(id(req))))),
  createAddress: asyncHandler(async (req: Request, res: Response) => res.status(201).json(ok(await createCustomerAddress(id(req), req.body, actor(req))))),
  editAddress: asyncHandler(async (req: Request, res: Response) => res.json(ok(await editCustomerAddress(id(req), req.params.addressId!, req.body, actor(req))))),
  verifyAddress: asyncHandler(async (req: Request, res: Response) => res.json(ok(await verifyCustomerAddress(id(req), req.params.addressId!, actor(req))))),
  blacklistAddress: asyncHandler(async (req: Request, res: Response) => res.json(ok(await blacklistCustomerAddress(id(req), req.params.addressId!, req.body.reason, actor(req))))),
  unblacklistAddress: asyncHandler(async (req: Request, res: Response) => res.json(ok(await unblacklistCustomerAddress(id(req), req.params.addressId!, actor(req))))),

  cart: asyncHandler(async (req: Request, res: Response) => res.json(ok(await customerCart(id(req))))),
  addCartLine: asyncHandler(async (req: Request, res: Response) => res.json(ok(await addToCustomerCart(id(req), req.body, actor(req))))),
  changeCartLine: asyncHandler(async (req: Request, res: Response) => res.json(ok(await changeCustomerCartLine(id(req), req.params.itemId!, req.body, actor(req))))),
  removeCartLine: asyncHandler(async (req: Request, res: Response) => res.json(ok(await removeCustomerCartLine(id(req), req.params.itemId!, req.body.reason, actor(req))))),
  quote: asyncHandler(async (req: Request, res: Response) => res.json(ok(await quoteAssistedOrder(id(req), req.body)))),
  placeOrder: asyncHandler(async (req: Request, res: Response) => res.status(201).json(ok(await placeAssistedOrder(id(req), req.body, actor(req), idempotencyKey(req))))),
  cancelOrder: asyncHandler(async (req: Request, res: Response) => res.json(ok(await cancelCustomerOrder(id(req), req.params.orderId!, req.body.reason, actor(req))))),
  supportCoupon: asyncHandler(async (req: Request, res: Response) => res.status(201).json(ok(await issueSupportCoupon(id(req), req.body, actor(req))))),

  contentCounts: asyncHandler(async (req: Request, res: Response) => res.json(ok(await contentCounts(id(req))))),
  contentItems: asyncHandler(async (req: Request, res: Response) => {
    const result = await listCustomerContentItems(id(req), req.query as never);
    res.json(ok(result.items, { pagination: result.pagination }));
  }),
  moderateContent: asyncHandler(async (req: Request, res: Response) => res.json(ok(await moderateCustomerContent(id(req), req.body, actor(req))))),
};
