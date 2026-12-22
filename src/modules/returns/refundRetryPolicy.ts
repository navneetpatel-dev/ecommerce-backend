/** Includes the original failure. An administrator may retry after automatic retries stop. */
export const RETURN_REFUND_MAX_ATTEMPTS = 5;

export function refundFailureMessage(attempts: number): string {
  return attempts >= RETURN_REFUND_MAX_ATTEMPTS
    ? 'Automatic retries have stopped. Your bank refund needs manual review.'
    : 'There was an issue processing your bank refund. Our team is retrying.';
}
