import type { ReportExportFormat } from './engine/csvExporter';
import { ValidationError } from '@core/errors/ValidationError';

export function panelExportFormat(format: string): ReportExportFormat {
  if (format === 'csv' || format === 'pdf' || format === 'xlsx') return format;
  throw new ValidationError(`Unsupported export format: ${format}`);
}
