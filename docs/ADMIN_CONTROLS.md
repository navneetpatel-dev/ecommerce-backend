# Super Admin controls on customers and stores

What a Super Admin can do to a customer or a store, and the rule each action follows. Every rule is enforced by the
API. The web pages only mirror it. All of this lives on the **Users** and **Vendors** pages; there are no separate
admin pages for it.

## Rules every action follows

- **Super Admin only.** Routes need `authenticate` plus `authorize(...)` with `user.manage` or `vendor.manage`
  (`wallet.adjust` for balance changes, `audit.view` for activity). A guard test (`adminRoutesGuarded.test.ts`) fails
  if any control route ships without both.
- **A written reason** (10 to 500 characters) on every action that changes something. It goes to the activity log, and
  to the person where it makes sense.
- **Nothing may target a Super Admin.** The target is refused with `403 SUPER_ADMIN_PROTECTED`. Read-only customer views
  answer `404` for a Super Admin, exactly like an account that does not exist. An admin also cannot act on their own
  account.
- **Strict bodies.** Unknown fields are refused (`422`). Admin rate limiter on actions that sign people out, restrict,
  erase or message.
- **Before and after.** Every action writes an audit entry with `before` and `after` holding only what changed. For
  entries about a person or a store, contact details are masked and addresses and secrets are removed before they are
  stored.

## Both customers and stores

| Action | Route (`/users/:id/…` and `/vendors/:id/…`) | Notes |
|---|---|---|
| Block / suspend | `PATCH /users/:id/status`, `PATCH /vendors/:id/suspend` | Reason required, optional end date up to a year ahead. The person is emailed, sessions end at once. A timed block or suspension lifts itself (checked on sign-in and by a 5-minute sweep). |
| Restrict mode | `POST …/restrict`, `POST …/unrestrict` | They can sign in and look at history. The API refuses new checkouts, reviews and questions (customer) or new product listings (store), with a plain message that never says why. Existing orders and live products carry on. The person is emailed. |
| Delete (soft) | `DELETE /users/:id`, `DELETE /vendors/:id` | Refused while orders are in progress, commission is unsettled or a payout is in flight. Never a Super Admin. |
| Anonymize | `POST …/anonymize` | Customer: type the email. Store: type the store name. Erases personal data across profile, addresses, devices, tickets, reviews, notes and logs; keeps orders, payouts, ledgers and tax invoices (with the GSTIN). Refused while orders, refunds, wallet money or payouts are open. Irreversible. |
| Sessions | `GET …/sessions`, `DELETE …/sessions/:family` | Device and IP. |
| Force logout | `POST …/force-logout` | One person, or every login of a store. |
| Force password reset | `POST …/force-password-reset` | `REQUIRE_CHANGE` or `SEND_LINK`. For a store, its owner. |
| Message | `POST …/message` | Email, in-app, or both. |
| Notes and tags | `/admin-notes/…`, `/admin-tags/…` | Private to admins. |
| Activity | `GET …/activity` | Newest first, with before and after. |
| Bulk | `POST /users/bulk`, `POST /vendors/bulk` | At most 100 ids. Tag, untag, message, change status. Each row is reported on its own; one failure never stops the rest. |
| Filtered CSV | `GET /users/export`, `GET /vendors/export` | Everything the list's filters match, safe to open in a spreadsheet. Lists also filter by `tag` and `restricted`. |
| Impersonate | `POST /auth/impersonate/:userId`, `POST /auth/impersonation/stop` | Reason required, 30-minute token tied to the session version. Start and stop are both logged; stopping ends the token at once. For a store, impersonate its owner. |

## Customers only

- **Tabs data:** `GET /users/:id/returns`, `/tickets`, `/wallet`, `/cashback`. Orders come from the existing orders list.
- **Profile edit:** `PATCH /users/:id/admin-profile`. A new email must be verified again and signs the person out.
- **Balance:** `POST /users/:id/wallet-adjust` with `kind` (`WALLET` or `CASHBACK`), a **reason code** and a note.
- **Addresses:** `GET /users/:id/admin-addresses`, edit, verify, blacklist and unblacklist. Checkout refuses a
  blacklisted address without saying why.
- **Cart and assisted checkout:** cart view and edit, `POST /users/:id/assisted-quote`, `POST /users/:id/assisted-orders`
  (Cash on Delivery, or paid in full from the wallet; an uncovered wallet is refused), and `POST /users/:id/support-coupon` (a one-time code only that
  customer can use). The order confirmation email says support placed it on their behalf.
- **Cancel an order for the customer:** `POST /users/:id/orders/:orderId/cancel` (reason required, only before it ships). It uses the same admin cancel as the Orders screen, so refunds and stock behave as usual.
- **Content moderation:** `GET /users/:id/content-counts`, `POST /users/:id/moderate-content` with `HIDE`, `UNVERIFY` or
  `DELETE` over all of a customer's reviews, questions and answers. Product ratings are recounted.

## Stores only

- **KYC documents:** per-document approve or reject with a note (existing endpoints), plus
  `PATCH /vendors/:id/documents/:documentId/expiry`. The store and the admins are reminded 30 days and 7 days before a
  document expires, and once when it has.
- **Bank account change lock:** when a store that is already selling changes its payout account, the new account is held
  in `vendor_bank_change_requests` and payouts keep going to the old one. `GET /vendors/:id/bank-changes`,
  `POST …/:requestId/approve`, `POST …/:requestId/reject` (note required). Admins and the store are emailed. Only the
  last four digits of an account number are ever shown.

## Background jobs

- `adminExpiry.job` ends timed blocks and suspensions (every 5 minutes).
- `kycExpiry.job` sends document-expiry reminders (every 6 hours; each step is sent once).

## Migrations

`20261207000001` to `20261207000006`: account columns, notes and tags, audit indexes, address flags, document expiry,
bank change requests. Each can be undone with `sequelize-cli db:migrate:undo`.

## Postman

`postman/add-admin-controls.py` adds a "User and vendor controls" folder (60 requests, including the refused cases) to the checked-in collection. Run it again after changing a route.
