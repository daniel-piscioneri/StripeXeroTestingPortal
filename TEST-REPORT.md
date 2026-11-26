# Test execution and evidence

## Automated verification

| Command | Result | Scope |
| --- | --- | --- |
| `npm run check` | Passed | TypeScript source and test checks |
| `npm run build` | Passed | Browser module compilation |
| `npm test` | 18 passed | SQLite engine, Xero adapter, email verification and Stripe signature tests |
| `npm run browser` | Passed | All three simulation payment flows and the native-mode verification browser test with stubbed Xero and email responses |

The native-mode Chromium test runs the actual portal server. It verifies that the balance stays hidden before code redemption, the wrong email receives no code, the correct Xero email opens the exact invoice and balance, codes cannot be reused, and a verified session cannot access another invoice. It also verifies that native mode rejects fixture creation and operator access links, and that a same-contact invoice without a template cannot be mapped. The SMTP relay and Xero API in this automated test are intercepted locally.

The automated adapter tests cover the Custom Connection client-credentials grant, an incorrect organisation, a non-demo organisation, an incorrect region and the exact Xero payment payload. The engine tests cover changing balances, duplicate and out-of-order events, transient provider failures and interrupted reconciliation. The Chromium simulation scenarios cover a one-time card payment, and initial plus three subsequent monthly collections for each recurring method. They verify that simulated BECS processing leaves the invoice outstanding until success.

## Native provider acceptance

**Blocked.** The workspace has no authorised Australian Demo Company app, Stripe test Sandbox credentials and webhook signing secret, or SMTP relay. No acceptance transaction or native Xero screenshot exists.

| Flow | Stripe test evidence | Native Xero evidence |
| --- | --- | --- |
| One-time card | Pending | Pending |
| Monthly card, initial and cycles 1–3 | Pending | Pending |
| Monthly BECS, initial and cycles 1–3 | Pending | Pending |

Use [the native acceptance runbook](NATIVE-ACCEPTANCE.md) to capture each Stripe test event, Xero invoice and payment ID, and the before and after balances visible in the native Xero interface. Live BECS mandates, Stripe declines, card authentication, expired payment methods, refund and dispute accounting, and Xero webhook delivery also remain pending.
