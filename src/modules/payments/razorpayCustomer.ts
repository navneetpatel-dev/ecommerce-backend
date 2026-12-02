import { razorpay } from '@config/razorpay';
import { User } from '@database/models/user.model';

type CustomerApi = Pick<typeof razorpay.customers, 'fetch' | 'create'>;

function isMissingCustomer(error: unknown): boolean {
  const response = error as {
    statusCode?: number;
    error?: { code?: string; description?: string };
  } | null;
  return response?.statusCode === 404 || (
    response?.statusCode === 400 &&
    response.error?.code === 'BAD_REQUEST_ERROR' &&
    /\bid provided does not exist\b|\bnot a valid id\b/i.test(response.error.description ?? '')
  );
}

/** Saved payment methods are optional. Never send unverified customer context to Checkout. */
export async function resolveRazorpayCustomerId(
  userId: string,
  customers: CustomerApi = razorpay.customers,
): Promise<string | null> {
  const user = await User.findByPk(userId, {
    attributes: ['id', 'name', 'email', 'phone', 'razorpayCustomerId'],
  });
  if (!user) return null;

  const storedId = user.razorpayCustomerId;
  if (storedId) {
    try {
      await customers.fetch(storedId);
      return storedId;
    } catch (error) {
      // A timeout or other lookup failure does not establish that the customer is stale.
      if (!isMissingCustomer(error)) return null;
    }
  }

  try {
    const customer = await customers.create({
      name: user.name,
      email: user.email,
      ...(user.phone ? { contact: user.phone } : {}),
      // Razorpay accepts the documented string here. Numeric 0 rejects an existing customer.
      fail_existing: '0',
    } as unknown as Parameters<CustomerApi['create']>[0]);
    // Another checkout may already have repaired the shopper's cached ID.
    const [updated] = await User.update(
      { razorpayCustomerId: customer.id },
      { where: { id: userId, razorpayCustomerId: storedId } },
    );
    return updated === 1 ? customer.id : null;
  } catch {
    return null;
  }
}
