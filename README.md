# Xero and Stripe payment portal

This isolated TypeScript application provides a customer portal and protected operator dashboard. Use `mock` for a local simulation and `live-test` for Stripe test mode paired with a dedicated Xero organization. The existing website was unavailable in the workspace. This implementation uses Express, plain CSS, TypeScript browser modules, the official Stripe SDK, Xero's JSON REST API and SQLite. Use one application process per database.

## Start native testing

Use a fresh database and `PORTAL_MODE=live-test`. The public portal starts with a Xero invoice number and contact email. Staff create and approve invoices and manage contact details directly in Xero. On verified lookup, the portal matches an issued invoice to its Xero repeating template and records the collection agreement. Staff can also configure an agreement and its limit in advance.

For the local Xero portal on port 3001, stop the simulator with Ctrl+C. With Node.js 24 or newer, run `npm ci` followed by `npm run xero`. The first run creates a private `.env.xero`, generates the dashboard and encryption keys, and lists missing settings. Configure the Australian Demo Company, Stripe test mode and verification email there, then run `npm run xero` again. Existing installations configured through `.env` or secure environment variables can still use `npm start`. [Connect your Demo Company](NATIVE-ACCEPTANCE.md#connect-your-existing-invoice-on-port-3001)

At the customer portal, enter the exact invoice number and primary Xero contact email. Enter the six-digit email code to view the invoice and pay its outstanding balance. One-time invoices can be looked up as soon as they are approved in Xero. The dashboard also offers **Find in Xero** for a staff lookup.

### How the portal chooses the payment flow

An ordinary approved sales invoice opens one-time card payment. An issued invoice linked by `RepeatingInvoiceID` to an authorised monthly template for the same Xero contact opens recurring authorisation. The customer enters the **invoice number**. An optional Xero reference appears in the summary. **Find in Xero** on the dashboard shows the detected type without creating an agreement or a payment.

For a new monthly agreement the portal proposes the first verified invoice’s outstanding balance as the maximum per invoice. A staff-configured limit takes precedence. The customer chooses card or BECS, approves the displayed limit and separately opts in to paying the current balance. Future eligible invoices are collected against the confirmed authorisation on or after their due dates. An existing authorisation opens its status and management controls. Unsupported repeating schedules or conflicting mappings require billing-team review.

## Optional local simulation

Run `npm ci`, `npm run build`, and `node start-demo.mjs`. Open the address printed by the launcher (port 3001 by default) and select **Load sample invoice**. The button loads an AUD 550 one-time sample. The launcher also prints the dashboard token for the simulation walkthrough below. It uses local simulated providers and serves only on loopback.

Run `npm run check`, `npm test`, and `npm run browser` for automated code and regression tests. The browser tests expect Chromium at `/usr/bin/chromium`. Override it with `CHROMIUM_PATH`.

## Simulation walkthrough

1. Create **One-time card**, cycle 0. In the **Invoices** table, choose **Open payment page** on the invoice row. The signed link opens the portal with the matching invoice number filled in. Click **Look up**, then continue and confirm the card payment. Return to the dashboard to see the attempt, simulated success event, Xero payment reference and zero balance.
2. Create **Monthly card**, cycle 0. Open the link and look up the invoice. The portal opens monthly authorization. Select card, authorize future debits and optionally select the separate current-invoice consent. Confirm. Create cycles 1 through 3 in order. The worker collects each covered and due invoice. Cycle 2 changes to AUD 650; the baseline is AUD 550.
3. Repeat for **Monthly BECS**. Verify the bank debit remains processing and Xero still shows an outstanding balance. Choose **Simulate success** for that attempt, refresh and verify reconciliation. Repeat through cycle 3. To show failure instead, use **Simulate failure**, open the invoice link, and use the recovery control to replace the unsuccessful attempt with a one-time card payment.
4. To show switching, open a valid link for an invoice on the same agreement, including a paid invoice whose link is still valid. Choose **Update monthly payment method**. The old authorization is superseded only when Stripe confirms its replacement. Use **Cancel monthly authorization** to revoke future payments. Already-processing payments may still settle.
5. The access link expires after 24 hours. Distribute it using an independently verified contact channel. The operator dashboard can issue fresh links for outstanding invoices or for paid invoices mapped to a recurring agreement. For a fresh simulation, stop the service and point it at a new SQLite file.

Simulated references start with `mock_`. The application has no live Stripe credentials in simulation mode. The dashboard's simulation controls require operator access and are disabled in external test mode. The service rejects production mode and live Stripe keys.

## Configure actual Stripe test mode

- Use an Australian Stripe test account or sandbox with Australian BECS enabled. Use the account's test publishable and secret keys. Keep Stripe's BECS mandate and pre-debit emails enabled. Verify email delivery and return handling with controlled recipients before showcasing them.
- Register the HTTPS endpoint `/webhooks/stripe` and supply its signing secret. Subscribe to `payment_intent.succeeded`, `payment_intent.processing`, `payment_intent.payment_failed`, `payment_intent.canceled`, `payment_intent.requires_action`, `setup_intent.succeeded`, `setup_intent.setup_failed`, `mandate.updated`, `refund.created`, `refund.updated`, `refund.failed`, `charge.refunded`, `charge.dispute.created`, and `charge.dispute.closed`. For local webhook delivery, use Stripe CLI forwarding and its separate signing secret.
- Use the test-card and bank details from Stripe's current test fixtures. Enter them only into Stripe Elements. Capture PaymentIntent, SetupIntent, mandate, event and Xero payment identifiers after successful tests. Keep test secrets and any PII out of the evidence report.
- The Payment Element collects the DDR and service agreement. Bank payments stay pending until a verified success event. Revoking or switching away from BECS creates a persistent job to detach the old method. Stripe documents delayed confirmation, scheme notifications, payment limits and cancellation. Verify your account's eligible behavior in test mode. [Stripe Australian BECS documentation](https://docs.stripe.com/payments/au-becs-debit) [Stripe BECS setup and test fixtures](https://docs.stripe.com/payments/au-becs-debit/set-up-payment?payment-ui=elements)

See [Native acceptance](NATIVE-ACCEPTANCE.md) for the Xero Custom Connection setup and the three real-provider acceptance flows. See [Architecture and operations](OPERATIONS.md) for state transitions and rollback. See [Test execution and evidence](TEST-REPORT.md) for verified and pending scenarios.
