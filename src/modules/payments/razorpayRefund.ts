import { razorpay } from '@config/razorpay';

type RefundClient = { payments: Pick<typeof razorpay.payments, 'fetchMultipleRefund' | 'refund'> };
type RefundNotes = Record<string, string>;

/** Bound each SDK call. A timed-out write may still settle, so check history before retrying. */
export async function withRefundDeadline<T>(request: Promise<T>, timeoutMs = 12_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      request,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Razorpay refund request timed out')), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Whether an existing refund is the one these notes and this amount describe. */
function isSameRefund(
  existing: { amount?: number | string; status?: string; notes?: unknown },
  amountPaise: number,
  notes: RefundNotes,
): boolean {
  if (existing.status === 'failed') return false;
  if (Number(existing.amount) !== amountPaise) return false;
  const existingNotes = (existing.notes ?? {}) as Record<string, unknown>;
  return Object.entries(notes).every(([key, value]) => existingNotes[key] === value);
}

async function findExistingRefund(client: RefundClient, paymentId: string, amount: number, notes: RefundNotes) {
  let lastId: string | undefined;
  for (let skip = 0; ; skip += 100) {
    const page = await withRefundDeadline(client.payments.fetchMultipleRefund(paymentId, { count: 100, skip }));
    if (!Array.isArray(page.items)) throw new Error('Invalid Razorpay refund history');
    const match = page.items.find((refund) => isSameRefund(refund as Parameters<typeof isSameRefund>[0], amount, notes));
    if (match) {
      if (!match.id) throw new Error('Missing Razorpay refund ID');
      return match.id;
    }
    if (page.items.length < 100) return null;
    const nextId = page.items[page.items.length - 1]?.id;
    if (!nextId || nextId === lastId) throw new Error('Incomplete Razorpay refund history');
    lastId = nextId;
  }
}

/** A retry adopts an existing transfer for the same payment, amount and purpose. */
export async function createIdempotentRazorpayRefund(
  paymentId: string,
  amountPaise: number,
  notes: RefundNotes,
  client: RefundClient = razorpay,
): Promise<string> {
  if (!client) throw new Error('Refund provider is not configured');
  const existing = await findExistingRefund(client, paymentId, amountPaise, notes);
  if (existing) return existing;
  try {
    const refund = await withRefundDeadline(client.payments.refund(paymentId, { amount: amountPaise, notes }));
    if (!refund.id || refund.status === 'failed') throw new Error('Razorpay refund was not accepted');
    return refund.id;
  } catch (error) {
    const status = Number((error as { statusCode?: number })?.statusCode);
    if (status >= 400 && status < 500 && status !== 408) throw error;
    // No second POST here. The first request may have reached the bank even if its reply was lost.
    const accepted = await findExistingRefund(client, paymentId, amountPaise, notes);
    if (accepted) return accepted;
    throw error;
  }
}

export type RefundLookup = (id: string) => Promise<{
  id: string;
  payment_id: string;
  amount?: number | string;
  status: string;
}>;

/** A provider lookup can settle only the recorded transfer, including its exact card share. */
export async function verifiedRefundStatus(
  refundId: string,
  paymentId: string,
  amount: number,
  lookup: RefundLookup = (id) => razorpay.refunds.fetch(id),
): Promise<string> {
  const refund = await withRefundDeadline(lookup(refundId));
  if (refund.id !== refundId || refund.payment_id !== paymentId || Number(refund.amount) !== amount) {
    throw new Error('Refund does not match the recorded transfer');
  }
  return refund.status;
}
