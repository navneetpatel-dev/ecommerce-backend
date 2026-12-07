#!/usr/bin/env python3
"""
Adds the Super Admin controls on customers and stores to Ecommerce-Backend-Complete.postman_collection.json,
under "Super Admin (Full Control)" > "User and vendor controls". Safe to run again: it replaces its own folder.

The older generate-collection.py only builds the System and Authentication folders, so this script extends the
collection that is checked in rather than regenerating it.

Variables: baseUrl, accessToken (a Super Admin), customerToken and vendorToken (a customer's and a store owner's
tokens, for the "refused" requests), userId, vendorId, addressId, itemId, orderId, requestId, documentId, noteId.
"""
import json
import pathlib

HERE = pathlib.Path(__file__).parent
FILE = HERE / "Ecommerce-Backend-Complete.postman_collection.json"
REASON = "Reason of at least ten characters"


def req(name, method, path, body=None, expect=200, token="{{accessToken}}", note="", idempotent=False):
    url = "{{baseUrl}}" + path
    item = {
        "name": name,
        "request": {
            "method": method,
            "header": [],
            "url": {"raw": url, "host": ["{{baseUrl}}"], "path": path.split("?")[0].strip("/").split("/")},
            "description": note,
        },
        "response": [],
        "event": [{
            "listen": "test",
            "script": {"type": "text/javascript", "exec": [f"pm.test('Status code is {expect}', () => pm.response.to.have.status({expect}));"]},
        }],
    }
    if idempotent:
        item["request"]["header"].append({"key": "Idempotency-Key", "value": "{{$guid}}", "description": "Send the same UUID again to get the first result back instead of repeating the action."})
    if "?" in path:
        item["request"]["url"]["query"] = [dict(zip(("key", "value"), pair.split("="))) for pair in path.split("?")[1].split("&")]
    if token is None:
        item["request"]["auth"] = {"type": "noauth"}
    elif token != "{{accessToken}}":
        item["request"]["auth"] = {"type": "bearer", "bearer": [{"key": "token", "value": token, "type": "string"}]}
    if body is not None:
        item["request"]["header"].append({"key": "Content-Type", "value": "application/json"})
        item["request"]["body"] = {"mode": "raw", "raw": json.dumps(body, indent=2), "options": {"raw": {"language": "json"}}}
    return item




def folder(name, description, items):
    return {"name": name, "description": description, "item": items}


U = "/api/users/{{userId}}"
V = "/api/vendors/{{vendorId}}"
R = {"reason": REASON}
CT, VT = "{{customerToken}}", "{{vendorToken}}"


def both(kind, base):
    """The controls a customer and a store share."""
    return [
        req(f"Block or suspend" if kind == "vendor" else "Block", "PATCH", base + ("/suspend" if kind == "vendor" else "/status"),
            {"reason": REASON, "suspendedUntil": "2027-01-31T00:00:00.000Z"} if kind == "vendor" else {"status": "BLOCKED", "reason": REASON, "blockedUntil": "2027-01-31T00:00:00.000Z"},
            note="Reason required (10 to 500 characters). End date optional, at most a year ahead."),
        req("Restrict (they can sign in, not start anything new)", "POST", base + "/restrict", R, note="Customer: no checkout, reviews or questions. Store: no new listings. They are emailed."),
        req("Lift restriction", "POST", base + "/unrestrict", {}),
        req("Message (email and in-app)", "POST", base + "/message", {"subject": "A note from our team", "message": "We are looking into your account.", "channels": ["EMAIL", "IN_APP"]}),
        req("Sessions", "GET", base + "/sessions"),
        req("Force logout", "POST", base + "/force-logout", R),
        req("Force password reset", "POST", base + "/force-password-reset", {"mode": "REQUIRE_CHANGE", "reason": REASON}),
        req("Activity log (before and after)", "GET", base + "/activity"),
        req("Anonymize", "POST", base + "/anonymize", ({"confirmEmail": "customer@example.com", "reason": REASON} if kind == "user" else {"confirmName": "Store name", "reason": REASON}), note="Irreversible. Keeps orders, payouts, ledgers and tax invoices."),
        req("Refused for a customer token", "POST", base + "/restrict", R, expect=403, token=CT),
        req("Refused for a store owner token", "POST", base + "/restrict", R, expect=403, token=VT),
        req("Refused without a token", "POST", base + "/restrict", R, expect=401, token=None),
    ]


groups = [
    folder("Customers: shared controls", "Block, restrict, message, sessions, anonymize.", both("user", U)),
    folder("Stores: shared controls", "Suspend, restrict, message, sessions, anonymize.", both("vendor", V)),
    folder("Bulk and CSV", "At most 100 ids. Each row reports on its own.", [
        req("Bulk tag customers", "POST", "/api/users/bulk", {"ids": ["{{userId}}"], "change": {"action": "TAG_ADD", "tag": "vip"}}),
        req("Bulk block customers", "POST", "/api/users/bulk", {"ids": ["{{userId}}"], "change": {"action": "STATUS", "status": "BLOCKED", "reason": REASON}}),
        req("Bulk suspend stores", "POST", "/api/vendors/bulk", {"ids": ["{{vendorId}}"], "change": {"action": "STATUS", "status": "SUSPENDED", "reason": REASON}}),
        req("Bulk: more than 100 ids is refused", "POST", "/api/users/bulk", {"ids": [], "change": {"action": "TAG_ADD", "tag": "vip"}}, expect=422),
        req("Customers CSV (filtered)", "GET", "/api/users/export?tag=vip"),
        req("Stores CSV (filtered)", "GET", "/api/vendors/export?restricted=true"),
    ]),
    folder("Notes and tags", "Private to admins.", [
        req("List notes", "GET", "/api/admin-notes/user/{{userId}}"),
        req("Add note", "POST", "/api/admin-notes/user/{{userId}}", {"body": "Called the customer about the order.", "pinned": True}, expect=201),
        req("Replace tags", "PUT", "/api/admin-tags/user/{{userId}}", {"tags": ["vip", "watch"]}),
    ]),
    folder("Support sessions (impersonation)", "A reason is required; stopping ends the token.", [
        req("Start", "POST", "/api/auth/impersonate/{{userId}}", R),
        req("Start without a reason is refused", "POST", "/api/auth/impersonate/{{userId}}", {}, expect=422),
        req("Stop (call with the support token)", "POST", "/api/auth/impersonation/stop", {}),
    ]),
    folder("Customers: profile, wallet, addresses", "", [
        req("Edit profile", "PATCH", U + "/admin-profile", {"name": "New Name", "reason": REASON}),
        req("Returns", "GET", U + "/returns"),
        req("Tickets", "GET", U + "/tickets"),
        req("Wallet and ledger", "GET", U + "/wallet"),
        req("Adjust wallet or cashback", "POST", U + "/wallet-adjust", {"kind": "WALLET", "direction": "CREDIT", "amount": 150, "reasonCode": "GOODWILL", "note": REASON}, note="Reason codes: GOODWILL, REFUND_CORRECTION, ORDER_ISSUE, PROMOTION, FRAUD_REVERSAL, DUPLICATE_CREDIT, OTHER."),
        req("List addresses", "GET", U + "/admin-addresses"),
        req("Edit address", "PATCH", U + "/addresses/{{addressId}}", {"city": "Pune", "reason": REASON}),
        req("Verify address", "POST", U + "/addresses/{{addressId}}/verify", {}),
        req("Blacklist address", "POST", U + "/addresses/{{addressId}}/blacklist", R),
        req("Remove from blacklist", "POST", U + "/addresses/{{addressId}}/unblacklist", {}),
    ]),
    folder("Customers: cart, assisted checkout, content", "", [
        req("View cart", "GET", U + "/cart"),
        req("Add item", "POST", U + "/cart/items", {"variantId": "{{variantId}}", "quantity": 1, "reason": REASON}),
        req("Change quantity", "PATCH", U + "/cart/items/{{itemId}}", {"quantity": 2, "reason": REASON}),
        req("Remove item", "DELETE", U + "/cart/items/{{itemId}}", R),
        req("Support promo code (one customer only)", "POST", U + "/support-coupon", {"type": "PERCENTAGE", "value": 10, "maxDiscount": 200, "validDays": 7, "reason": REASON}, expect=201),
        req("Quote an order", "POST", U + "/assisted-quote", {"shippingAddressId": "{{addressId}}", "payWith": "COD"}),
        req("Place an order for the customer", "POST", U + "/assisted-orders", {"shippingAddressId": "{{addressId}}", "payWith": "COD", "reason": REASON}, expect=201, note="Cash on Delivery or paid in full from the wallet. The confirmation email says support placed it."),
        req("Cancel an order for the customer", "POST", U + "/orders/{{orderId}}/cancel", R),
        req("Counts of reviews and questions", "GET", U + "/content-counts"),
        req("Moderate all reviews and questions", "POST", U + "/moderate-content", {"action": "HIDE", "scope": "ALL", "reason": REASON}),
    ]),
    folder("Stores: documents and bank account", "", [
        req("Set a document's expiry", "PATCH", V + "/documents/{{documentId}}/expiry", {"expiresAt": "2027-06-30"}),
        req("Bank account change requests", "GET", V + "/bank-changes"),
        req("Approve a new bank account", "POST", V + "/bank-changes/{{requestId}}/approve", {}),
        req("Reject a new bank account", "POST", V + "/bank-changes/{{requestId}}/reject", {"note": REASON}),
    ]),
]

collection = json.loads(FILE.read_text())
parent = next(item for item in collection["item"] if item["name"].startswith("Super Admin"))
parent["item"] = [item for item in parent["item"] if item["name"] != "User and vendor controls"]
parent["item"].append(folder("User and vendor controls", "Super Admin controls on customers and stores. Run against a throwaway database.", groups))
FILE.write_text(json.dumps(collection, indent=2) + "\n")
count = sum(len(g["item"]) for g in groups)
print(f"Added {count} requests in {len(groups)} folders to {FILE.name}")
