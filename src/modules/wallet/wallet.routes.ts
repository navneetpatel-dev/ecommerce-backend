import { Router } from 'express';
import { authenticate } from '@middleware/auth.middleware';
import { requireCustomer } from '@middleware/rbac.middleware';
import { blockNewPurchasesDuringMaintenance } from '@middleware/maintenance.middleware';
import { validate } from '@middleware/validate.middleware';
import { validateCreateWalletRecharge } from './walletRecharge.middleware';
import { reportExportGuard } from '@modules/reports/reportExportGuard';
import { blockWhenRestricted } from '@modules/userControls/restrictMode';
import * as walletController from './wallet.controller';
import { VerifyWalletRechargeSchema, WalletRechargePreviewSchema } from './walletRecharge.dto';
import { WalletStatementSchema } from './walletStatement.dto';
import { ListTransactionsSchema } from './wallet.dto';

const router = Router();

router.use(authenticate, requireCustomer);

router.get('/balance', authenticate, walletController.getBalance);

router.post(
  '/recharge',
  authenticate,
  blockWhenRestricted('customer'),
  blockNewPurchasesDuringMaintenance,
  validateCreateWalletRecharge,
  walletController.createRecharge,
);

router.get(
  '/recharge/preview',
  authenticate,
  validate(WalletRechargePreviewSchema, 'query'),
  walletController.previewRecharge,
);

router.post(
  '/recharge/verify',
  authenticate,
  validate(VerifyWalletRechargeSchema),
  walletController.verifyRecharge,
);

router.get('/recharge/:id', authenticate, walletController.getRecharge);

router.get('/recharge/:id/invoice', authenticate, walletController.downloadRechargeInvoice);

router.get(
  '/transactions',
  authenticate,
  validate(ListTransactionsSchema, 'query'),
  walletController.listTransactions,
);

// Order by order: what cashback is pending, credited or cancelled, and when it lands.
router.get('/cashback', authenticate, validate(ListTransactionsSchema, 'query'), walletController.listCashback);

router.get(
  '/statement',
  authenticate,
  validate(WalletStatementSchema, 'query'),
  reportExportGuard,
  walletController.exportStatement,
);

export default router;
