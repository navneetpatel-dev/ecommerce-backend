/** Email copy for what a Super Admin does to an account: restrict it, lift that, write to the person, erase their details. */
export const ADMIN_CONTROL_SUBJECTS = {
  ACCOUNT_RESTRICTED: 'Some actions are limited on your account',
  ACCOUNT_RESTRICTION_LIFTED: 'The limits on your account have been lifted',
  ADMIN_MESSAGE: '{subject}',
  USER_ANONYMIZED: 'Your account has been deleted',
  VENDOR_BANK_CHANGE_RECEIVED: 'We received your new bank details',
  VENDOR_BANK_CHANGE_DECISION: 'Your new bank details were {decision}',
  ADMIN_VENDOR_BANK_CHANGE_PENDING: 'Bank details change awaiting approval',
  KYC_DOCUMENT_EXPIRING: '{documentLabel} {expiryPhrase}',
} as const;

export const ADMIN_CONTROL_BODIES = {
  ACCOUNT_RESTRICTED:
    'Your account has been placed under limits{reasonSuffix}. You can still sign in and see your history, but {limitedActions} are turned off for now. Orders and listings already in progress carry on as normal. If you think this is a mistake, please contact support.',
  ACCOUNT_RESTRICTION_LIFTED: 'The limits on your account have been lifted. You can {limitedActions} again.',
  ADMIN_MESSAGE: '{message}',
  VENDOR_BANK_CHANGE_RECEIVED:
    'Your request to change the payout bank account for {businessName} is with our team. Payouts keep going to the account already on file until it is approved.',
  VENDOR_BANK_CHANGE_DECISION: 'The new payout bank account for {businessName} was {decision}.{noteSuffix} {nextStep}',
  ADMIN_VENDOR_BANK_CHANGE_PENDING: '{businessName} asked to change its payout bank account. Review and approve or reject it. Payouts stay on the old account until you do.',
  KYC_DOCUMENT_EXPIRING: '{documentLabel} for {businessName} {expiryPhrase}. Upload a renewed document so your store can keep selling.',
  USER_ANONYMIZED:
    'As requested, your account and the personal details on it have been deleted. Orders and invoices we must keep by law stay on file without your name or contact details. This is the last email we will send to this address.',
} as const;
