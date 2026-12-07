import { startProductImportWorker, stopProductImportWorker } from '@modules/products/imports/import.worker';
import type { Worker } from 'bullmq';
import { areQueuesReady } from '@config/queue';
import { logger } from '@core/logger';
import { startEmailWorkers, stopEmailWorkers } from './email.processor';
import { startAdminExpirySweeper, stopAdminExpirySweeper } from './adminExpiry.job';
import { startKycExpiryJob, stopKycExpiryJob } from './kycExpiry.job';
import { startEmailSweeper, stopEmailSweeper } from './emailSweeper.job';
import { startNotificationScheduler, stopNotificationScheduler } from './notificationScheduler.job';
import { startProductAffinityScheduler, stopProductAffinityScheduler } from './productAffinity.processor';
import { startReportExportWorker, stopReportExportWorker } from './reportExport.processor';
import { startExportWorker, stopExportWorker } from './export.processor';
import { scheduleS3OrphanCleanupJob, startS3OrphanCleanupWorker, stopS3OrphanCleanupWorker } from './s3OrphanCleanup.processor';
import { scheduleWeeklyReportsJob } from './scheduledReports.processor';
import { refreshPricesOnStart } from './priceRefresh';

let emailWorkers: Worker[] = [];
let reportExportWorker: Worker | null = null;
let exportWorker: Worker | null = null;
let s3OrphanCleanupWorker: Worker | null = null;
let workersStarted = false;

export async function startBackgroundWorkers(): Promise<void> {
  if (workersStarted) return;

  emailWorkers = startEmailWorkers();
  s3OrphanCleanupWorker = startS3OrphanCleanupWorker();
  await scheduleS3OrphanCleanupJob();

  if (areQueuesReady()) {
    await scheduleWeeklyReportsJob();
    reportExportWorker = startReportExportWorker();
    exportWorker = startExportWorker();
  }

  startProductImportWorker();
  startNotificationScheduler();
  void refreshPricesOnStart();
  startEmailSweeper();
  startAdminExpirySweeper();
  startKycExpiryJob();
  startProductAffinityScheduler();
  workersStarted = true;
  logger.info('Background workers ready');
}

export async function stopBackgroundWorkers(): Promise<void> {
  stopProductImportWorker();
  stopNotificationScheduler();
  stopEmailSweeper();
  stopAdminExpirySweeper();
  stopKycExpiryJob();
  stopProductAffinityScheduler();
  await stopEmailWorkers(emailWorkers);
  await stopReportExportWorker(reportExportWorker);
  await stopExportWorker(exportWorker);
  await stopS3OrphanCleanupWorker(s3OrphanCleanupWorker);
  emailWorkers = [];
  reportExportWorker = null;
  exportWorker = null;
  s3OrphanCleanupWorker = null;
  workersStarted = false;
}
