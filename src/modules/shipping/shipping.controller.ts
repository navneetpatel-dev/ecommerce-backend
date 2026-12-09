import { Request, Response } from 'express';
import { asyncHandler } from '@core/http/asyncHandler';
import { ok } from '@core/http/ApiResponse';
import { COOKIES } from '@core/constants/http';
import { isKnownDeliveryPincode } from './deliveryPincode';
import { shippingService } from './shipping.service';
import { adminShipmentStatusService } from './adminShipmentStatus.service';
import { confirmRedelivery } from './redeliveryOperations';
import { listAdminRatesPage as readAdminRatesPage } from './adminShippingRatesPage';
import { pendingRedeliveries, rtoDetail, rtoQueue } from './adminShipmentQueues';
import { redeliveryQueueQuerySchema, rtoQueueQuerySchema, shippingRatesPageQuerySchema, zoneCoverageQuerySchema } from './shippingAdminListQuery';
import { RescheduleDeliverySchema, resolveRedeliverySlot } from './redeliverySlot';
import { GetPincodeValidationSchema, GetShippingRatesSchema, GetServiceabilitySchema, UpdateRateSchema } from './shipping.dto';

export const getRates = asyncHandler(async (req: Request, res: Response) => {
  const query = GetShippingRatesSchema.parse(req.query);
  const userId = req.user?.id ?? null;
  const sessionId = (req.cookies?.[COOKIES.SESSION_ID] as string | undefined) ?? null;
  const rates = await shippingService.quotePublicRates(query, { userId, sessionId });
  res.json(ok(rates));
});

export const checkPincode = asyncHandler(async (req: Request, res: Response) => {
  const { pincode } = GetPincodeValidationSchema.parse(req.query);
  res.json(ok({ valid: isKnownDeliveryPincode(pincode) }));
});

export const getServiceability = asyncHandler(async (req: Request, res: Response) => {
  const query = GetServiceabilitySchema.parse(req.query);
  res.json(ok(await shippingService.checkServiceability(query)));
});

export const getShipmentByTracking = asyncHandler(async (req: Request, res: Response) => {
  const shipment = await shippingService.getShipmentByTracking(req.params.trackingNumber!, req.user ?? null);
  res.json(ok(shipment));
});

export const rescheduleDelivery = asyncHandler(async (req: Request, res: Response) => {
  const slot = resolveRedeliverySlot(RescheduleDeliverySchema.parse(req.body));
  const shipment = await shippingService.rescheduleDelivery(req.params.trackingNumber!, req.user!.id, slot);
  res.json(ok(shipment));
});

export const listZones = asyncHandler(async (req: Request, res: Response) => {
  const query = zoneCoverageQuerySchema.parse(req.query);
  const result = await shippingService.listZones(query);
  res.json(ok(result.zones, { pagination: result.pagination }));
});

export const createZone = asyncHandler(async (req: Request, res: Response) => {
  const zone = await shippingService.createZone(req.body, req.user!.id);
  res.status(201).json(ok(zone));
});

export const updateZone = asyncHandler(async (req: Request, res: Response) => {
  const zone = await shippingService.updateZone(req.params.id!, req.body, req.user!.id);
  res.json(ok(zone));
});

export const deleteZone = asyncHandler(async (req: Request, res: Response) => {
  await shippingService.deleteZone(req.params.id!, req.user!.id);
  res.status(204).send();
});

export const adminUpdateShipmentStatus = asyncHandler(async (req: Request, res: Response) => {
  const shipment = await adminShipmentStatusService.updateStatus(req.params.shipmentId!, req.user!.id, req.body);
  res.json(ok(shipment));
});

export const adminRtoQueue = asyncHandler(async (req: Request, res: Response) => {
  const result = await rtoQueue(rtoQueueQuerySchema.parse(req.query));
  res.json(ok(result.rows, { pagination: result.pagination, pendingCount: result.pendingCount }));
});

export const adminRtoDetail = asyncHandler(async (req: Request, res: Response) => {
  res.json(ok(await rtoDetail(req.params.shipmentId!)));
});

export const adminRedeliveryQueue = asyncHandler(async (req: Request, res: Response) => {
  const result = await pendingRedeliveries(redeliveryQueueQuerySchema.parse(req.query));
  res.json(ok(result.rows, { pagination: result.pagination }));
});

export const adminConfirmRedelivery = asyncHandler(async (req: Request, res: Response) => {
  res.json(ok(await confirmRedelivery(req.params.shipmentId!, req.body.slot, req.user!.id)));
});

export const listAdminRates = asyncHandler(async (_req: Request, res: Response) => {
  res.json(ok(await shippingService.listAdminRates()));
});

export const listAdminRatesPage = asyncHandler(async (req: Request, res: Response) => {
  const result = await readAdminRatesPage(shippingRatesPageQuerySchema.parse(req.query));
  res.json(ok(result.rows, { pagination: result.pagination }));
});

export const createRate = asyncHandler(async (req: Request, res: Response) => {
  const rate = await shippingService.createRate(req.body, req.user!.id);
  res.status(201).json(ok(rate));
});

export const updateRate = asyncHandler(async (req: Request, res: Response) => {
  const dto = UpdateRateSchema.parse(req.body);
  const rate = await shippingService.updateRate(req.params.id!, dto, req.user!.id);
  res.json(ok(rate));
});

export const deleteRate = asyncHandler(async (req: Request, res: Response) => {
  await shippingService.deleteRate(req.params.id!, req.user!.id);
  res.status(204).send();
});

export const processWebhook = asyncHandler(async (req: Request, res: Response) => {
  const result = await shippingService.handleWebhook(
    req.params.carrier!,
    req.body as Buffer | string,
    req.header('x-shipping-signature'),
    req.header('x-shipping-event-id'),
  );
  res.json(ok(result));
});
