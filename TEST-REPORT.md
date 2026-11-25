# Test execution and evidence

## Local verification

| Command | Result | Scope |
| --- | --- | --- |
| `npm run check` | Passed | Strict TypeScript checks |
| `npm run build` | Passed | Browser module compilation |
| `npm test` | 12 passed | Domain, SQLite engine and Stripe SDK signature tests |
| `npm run browser` | Passed | Chromium portal, dashboard access and all three crossed application flows using simulated providers |

Browser flow A verified invoice ownership and lookup, one-time payment, duplicate prevention, reconciliation and the change from AUD 550 outstanding to zero. Flow B verified consent, initial card payment and three subsequent cycle collections, including a change to AUD 650. Flow C verified separate BECS setup, initial and three subsequent debits, processing balances, settlement events and one simulated reconciliation per debit. Browser tests run at a 390-pixel viewport and use isolated disposable databases.

The automated engine suite covers malformed or ineligible invoices, signed link tampering and expiry, OAuth token encryption, raw Stripe signature checks, incorrect expected amounts, partial balances, atomic reservations, duplicate and out-of-order event handling, a Stripe timeout with an intent already created, a Xero reconciliation outage and retry, encrypted OAuth token rotation with a stubbed Xero response, SQLite close/reopen recovery of an interrupted reconciliation, failed bank debit, recurring cap and due date, cancelled mandate and authorization, replacement of an active method and exact template discovery. Browser access checks cover wrong invoice numbers, missing customer credentials, an invalid dashboard credential and a subsequent lookup of a paid invoice.

## External evidence

**Pending.** Neither Stripe test credentials nor a Xero OAuth application, authorized demo tenant or clearing account were available. No external payment, mandate, authenticated Xero request or reconciliation took place. Simulated records cannot serve as processor or accounting evidence.

| Flow | Stripe references | Xero invoice/payment references | Status |
| --- | --- | --- | --- |
| A — card | Pending | Pending | External verification blocked |
| B — monthly card, initial plus cycles 1–3 | Pending | Pending | External verification blocked |
| C — monthly BECS, initial plus cycles 1–3 | Pending | Pending | External verification blocked |

During external acceptance, record the environment, Xero tenant and invoice ID, pre-charge balance, event ID and delivery result, PaymentIntent ID, SetupIntent/mandate ID when applicable, Xero PaymentID, post-payment balance, cycle, and idempotency observation. Use controlled customer contact details and redact secrets and bank details.

Provider-specific card declines, expired instruments, 3DS, BECS insufficient funds and returns, real webhook delivery and replays, OAuth refresh against Xero, distributed concurrency, crash/restart behavior with live providers, and refund and dispute accounting are still pending. For refunds and disputes the current implementation records review events, with manual accounting.
