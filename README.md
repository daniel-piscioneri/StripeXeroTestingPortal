# Xero and Stripe payment portal

This isolated TypeScript application provides a customer portal and protected operator dashboard. Use `mock` for a local simulation and `live-test` for Stripe test mode paired with a dedicated Xero organization. The existing website was unavailable in the workspace. This implementation uses Express, plain CSS, TypeScript browser modules, the official Stripe SDK, Xero's JSON REST API and SQLite. Use one application process per database.

## Start the local simulation

For the quickest one-time payment demo, install Node.js 24 or newer and run `npm ci`, `npm run build`, and `node start-demo.mjs`. Open the address printed by the launcher (port 3001 by default) and select **Load sample invoice**. The button creates a fresh simulated invoice, grants access to that invoice and loads its AUD 550 balance. The launcher also prints the dashboard token for the recurring demos.

To configure the simulator manually, use the environment template instead:

```bash
npm ci
cp .env.example .env
chmod 600 .env
```

Set `PORTAL_KEY` and `ADMIN_TOKEN` in `.env` using the independent generators in the template. Run `npm start`. Visit [the operator dashboard](http://127.0.0.1:3000/admin) and enter the generated dashboard token. Run `npm run check`, `npm test`, and `npm run browser` for verification. Browser tests expect Chromium at `/usr/bin/chromium`. Set `CHROMIUM_PATH` to override.

## Demonstration

1. Create **One-time card**, cycle 0. In the **Invoices** table, choose **Open payment page** on the invoice row. The signed link opens the portal with the matching invoice number filled in. Click **Look up**, choose one-time payment, continue and confirm. Return to the dashboard to see the attempt, simulated success event, Xero payment reference and zero balance.
2. Create **Monthly card**, cycle 0. Open the link and look up the invoice. Select monthly card, authorize future debits and optionally select the separate current-invoice consent. Confirm. Create cycles 1 through 3 in order. The worker collects each covered and due invoice. Cycle 2 changes to AUD 650; the baseline is AUD 550.
3. Repeat for **Monthly BECS**. Verify the bank debit remains processing and Xero still shows an outstanding balance. Choose **Simulate success** for that attempt, refresh and verify reconciliation. Repeat through cycle 3. To show failure instead, use **Simulate failure**, open the invoice link, and use the recovery control to replace the unsuccessful attempt with a one-time card payment.
4. To show switching, open a valid link for an invoice on the same agreement, including a paid invoice whose link is still valid. Choose **Update monthly payment method**. The old authorization is superseded only when Stripe confirms its replacement. Use **Cancel monthly authorization** to revoke future payments. Already-processing payments may still settle.
5. The access link expires after 24 hours. Distribute it using an independently verified contact channel. The operator dashboard can issue fresh links for outstanding invoices or for paid invoices mapped to a recurring agreement. For a fresh simulation, stop the service and point it at a new SQLite file.

Simulated references start with `mock_`. The application has no live Stripe credentials in simulation mode. The dashboard's simulation controls require operator access and are disabled in external test mode. The service rejects production mode and live Stripe keys.

## Configure actual Stripe test mode

- Use an Australian Stripe test account or sandbox with Australian BECS enabled. Use the account's test publishable and secret keys. Keep Stripe's BECS mandate and pre-debit emails enabled. Verify email delivery and return handling with controlled recipients before showcasing them.
- Register the HTTPS endpoint `/webhooks/stripe` and supply its signing secret. Subscribe to `payment_intent.succeeded`, `payment_intent.processing`, `payment_intent.payment_failed`, `payment_intent.canceled`, `payment_intent.requires_action`, `setup_intent.succeeded`, `setup_intent.setup_failed`, `mandate.updated`, `refund.created`, `refund.updated`, `refund.failed`, `charge.refunded`, `charge.dispute.created`, and `charge.dispute.closed`. For local webhook delivery, use Stripe CLI forwarding and its separate signing secret.
- Use the test-card and bank details from Stripe's current test fixtures. Enter them only into Stripe Elements. Capture PaymentIntent, SetupIntent, mandate, event and Xero payment identifiers after successful tests. Keep test secrets and any PII out of the evidence report.
- The Payment Element collects the DDR and service agreement. Bank payments stay pending until a verified success event. Revoking or switching away from BECS creates a persistent job to detach the old method. Stripe documents delayed confirmation, scheme notifications, payment limits and cancellation. Verify your account's eligible behavior in test mode. [Stripe Australian BECS documentation](https://docs.stripe.com/payments/au-becs-debit) [Stripe BECS setup and test fixtures](https://docs.stripe.com/payments/au-becs-debit/set-up-payment?payment-ui=elements)

## Configure Xero external test mode

1. Register an OAuth web app and add the exact redirect URI `PORTAL_ORIGIN/oauth/xero/callback`. Enable invoice, repeating-invoice and contact reads, payment writes and offline access. Connect only a dedicated demonstration organization and record its tenant ID.
2. Configure a dedicated Stripe clearing account eligible to receive payments. Remove any other Stripe-to-Xero invoice payment writer for these invoices. Confirm this in the environment with `EXCLUSIVE_XERO_PAYMENT_WRITER=yes`. The app cannot guarantee deduplication against other integrations using unrelated references.
3. Create an authorized monthly Xero repeating invoice template and a controlled test contact. Xero owns price, due date, currency, credits, GST and invoice generation. Map the first outstanding invoice's Xero GUID, agreement reference, issue month and approved consent cap via the dashboard. Where Xero sends `RepeatingInvoiceID`, the portal binds the actual template and checks monthly cadence at collection. Where it is absent, the operator verifies provenance and explicitly maps each invoice. The app does not infer agreement membership from contact alone.
4. Register `/webhooks/xero` for invoice changes with the signing key. The worker also scans authorized invoices for mapped contacts and verifies the template relationship. Explicitly mapped invoices are rechecked on a schedule.
5. Choose a separate database, set `PORTAL_MODE=live-test`, configure the two provider sets of credentials, and set `XERO_TEST_TENANT_CONFIRMED=yes`. Expose the application through a private HTTPS test host with webhook access. Select **Connect Xero** and complete the OAuth flow. Dashboard connection labels reflect credential configuration or stored authorization. Retrieved invoices and completed API operations verify connectivity.
6. For accelerated acceptance, prepare three successive due-dated test invoices per recurring agreement in Xero. For Xero-created fixtures that lack template linkage, map them explicitly against an agreement established without a template link and record that fixture exception. Use **Detect eligible invoices** to run the worker. Separately validate webhook and polling discovery on an invoice generated by the actual Xero monthly template. [Xero invoices](https://developer.xero.com/documentation/api/accounting/invoices/) [Xero payments](https://developer.xero.com/documentation/api/accounting/payments/) [Xero OAuth scopes](https://developer.xero.com/documentation/guides/oauth2/scopes/)

See [Architecture and operations](OPERATIONS.md) for state transitions, production prerequisites and rollback. See [Test execution and evidence](TEST-REPORT.md) for verified and pending scenarios.
