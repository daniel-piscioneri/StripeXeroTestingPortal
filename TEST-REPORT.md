# Test execution and evidence

## Automated verification

| Command | Result | Scope |
| --- | --- | --- |
| `npm run check` | Passed | TypeScript source and test checks |
| `npm run build` | Passed | Browser module compilation |
| `npm test` | 24 passed | SQLite engine, Xero adapter, email verification and Stripe signature tests |
| `npm run browser` | Passed | All three simulation payment flows and the native-mode invoice-to-payment browser test with isolated provider fixtures |

The native-mode Chromium test runs the actual portal server. It verifies that the balance stays hidden before code redemption, the wrong email receives no code, the correct Xero email opens the exact invoice and balance, codes cannot be reused, and a verified session cannot access another invoice. It also verifies that native mode rejects fixture creation and operator access links, and that a same-contact invoice without a template cannot be mapped. The native-mode test checks an invoice by number from the protected dashboard, then verifies that the ordinary invoice is still absent from the local invoice table. The customer opens the portal without a link, authenticates by email, and confirms a one-time payment on the original invoice. The fixture balance stays outstanding after browser confirmation. Two deliveries of the same test-signed success event produce one Xero payment entry and a zero balance. Stripe, the Xero API and email delivery are simulated for this automated test.

The browser test also verifies automatic routing using a separate, previously unmapped fixture invoice with a monthly template and a customer reference. Opening it creates no Stripe payment. It tests rejection of the one-off endpoint, explicit BECS consent, and the active-authorisation screen after a signed setup event. Engine tests cover duplicate lookups, preserved agreement limits, conflicting cycles, unsupported templates and deliberate recovery by card.

The automated adapter tests cover the Custom Connection client-credentials grant, an incorrect organisation, a non-demo organisation, an incorrect region and the exact Xero payment payload. The engine tests cover changing balances, duplicate and out-of-order events, transient provider failures and interrupted reconciliation. The Chromium simulation scenarios cover a one-time card payment, and initial plus three subsequent monthly collections for each recurring method. They verify that simulated BECS processing leaves the invoice outstanding until success.

The standalone email diagnostic was tested against a loopback TLS SMTP relay using Nodemailer. A connection-only check sent zero messages. One test was accepted, incorrect credentials produced SMTP 535, and a rejected recipient produced SMTP 550. The verification regression also checks that a rejected message invalidates the code and that dashboard audit entries omit raw SMTP replies, addresses and codes. Delivery to an external mailbox still depends on the operator’s mail provider.

The reconciliation tests exercise the documented `PUT /Payments` envelope, look up an existing payment after a lost write response and reject a conflicting reference. A queue test upgrades an existing failed job and checks its deadline across restart and manual scheduling. The native-mode Chromium test injects HTTP 400 even though the fixture reports the account is eligible. It verifies the redacted validation reason, worker account code and retry time. It checks that an early manual retry is blocked and advances the test clock across the cache window. A repeated rejection enters review. The operator schedules the existing job, which records one payment after the fixture accepts it.

## Native provider acceptance

**Blocked.** The workspace has no authorised Australian Demo Company app, Stripe test Sandbox credentials and webhook signing secret, or SMTP relay. No acceptance transaction or native Xero screenshot exists.

| Flow | Stripe test evidence | Native Xero evidence |
| --- | --- | --- |
| One-time card | Pending | Pending |
| Monthly card, initial and cycles 1–3 | Pending | Pending |
| Monthly BECS, initial and cycles 1–3 | Pending | Pending |

Use [the native acceptance runbook](NATIVE-ACCEPTANCE.md) to capture each Stripe test event, Xero invoice and payment ID, and the before and after balances visible in the native Xero interface. Live BECS mandates, Stripe declines, card authentication, expired payment methods, refund and dispute accounting, and Xero webhook delivery also remain pending.
