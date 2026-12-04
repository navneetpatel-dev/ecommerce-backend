interface DailyTrendRow {
  date: string;
  revenuePaise: string;
  count?: string;
}

/** Group IST calendar dates and keep GMV in integer paise until display conversion. */
export function groupAnalyticsTrendByMonth(rows: DailyTrendRow[]) {
  const months = new Map<string, { date: string; revenuePaise: number; count: number }>();
  for (const row of rows) {
    const date = `${row.date.slice(0, 7)}-01`;
    const month = months.get(date) ?? { date, revenuePaise: 0, count: 0 };
    month.revenuePaise += Number(row.revenuePaise ?? 0);
    month.count += Number(row.count ?? 0);
    months.set(date, month);
  }
  return [...months.values()];
}
