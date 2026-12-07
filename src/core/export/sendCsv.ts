import { once } from 'node:events';
import type { Response } from 'express';
import { CSV_BOM, csvLine, type CsvCell } from './csvText';
import { formatDateForFilename } from './exportFilenames';

/** Fetches one page of rows; an empty or short page ends the file. */
export type CsvPageSource = (page: number) => Promise<CsvCell[][]>;

/**
 * Sends every row of a list as a CSV download, a page at a time, so a very large list never sits in memory
 * and nothing is left out. The first page is fetched before anything is sent, so a bad request still gets a
 * proper error. If something fails after the file has started, the connection is cut, so the person sees a
 * failed download rather than a file that looks complete but is not. Returns how many rows were sent.
 */
export async function streamCsv(res: Response, name: string, headers: string[], source: CsvPageSource, pageSize: number): Promise<number> {
  let page = 1;
  let rows = await source(page);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${name}-${formatDateForFilename(new Date())}.csv"`);
  res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
  res.setHeader('Cache-Control', 'no-store');
  res.write(`${CSV_BOM}${csvLine(headers)}\r\n`);
  let sent = 0;
  try {
    for (;;) {
      for (const row of rows) {
        sent += 1;
        if (!res.write(`${csvLine(row)}\r\n`)) await once(res, 'drain');
      }
      if (rows.length < pageSize || res.destroyed) break;
      page += 1;
      rows = await source(page);
    }
    res.end();
  } catch (error) {
    res.destroy(error instanceof Error ? error : undefined);
  }
  return sent;
}
