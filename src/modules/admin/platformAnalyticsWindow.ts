import { istDateString, istStartOfDay } from '@modules/pricing/istCalendar';

export function platformAnalyticsWindow(now = new Date(), days = 30) {
  const day = 86_400_000;
  const today = istStartOfDay(now);
  const start = new Date(today.getTime() - (days - 1) * day);
  const end = new Date(today.getTime() + day);
  return { start, end, from: istDateString(start), to: istDateString(today) };
}
