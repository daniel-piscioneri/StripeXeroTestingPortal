# Native Australian Xero Demo Company acceptance

The acceptance environment uses genuine Xero Demo Company invoices and Stripe test-mode transactions. The app uses Xero's Accounting API to read the native records and apply a payment after a verified Stripe success event.

## Connect your existing invoice on port 3001

1. In a terminal in the updated project folder, stop the simulator with Ctrl+C. Run `npm ci` and `npm run xero`. The first run creates the private file `.env.xero` and lists the settings to fill in. The local portal defaults to `http://127.0.0.1:3001` and uses its own database. Keep this file on the machine running the server.
2. In Xero Developer **My Apps**, create or open a **Custom Connection** and authorise the Australian Demo Company containing your invoice. Use the invoice, contact, settings and payment permissions listed below. Copy the app’s client ID and secret into `XERO_CLIENT_ID` and `XERO_CLIENT_SECRET` in `.env.xero`. Leave `XERO_AUTH_MODE=custom`. [Open Xero My Apps](https://developer.xero.com/myapps/)
3. Run `npm run xero -- --identify`. This read-only check uses only the Xero credentials and returns the OrganisationID after verifying the connected company is an Australian AUD Demo Company. Copy the printed `XERO_TENANT_ID` assignment into `.env.xero`.
4. Fill in the clearing-account code, the two operator confirmations, the Stripe test keys and webhook signing secret, and the SMTP relay and sender. The configuration details are below. With the Stripe CLI signed in to the same test account, run `stripe listen --all-snapshot --forward-to http://127.0.0.1:3001/webhooks/stripe` in a second terminal. Keep the listener running and use the signing secret it prints for this session.
5. Run `npm run xero` again. Open `http://127.0.0.1:3001/admin`, unlock with `ADMIN_TOKEN` from `.env.xero`, and choose **Verify Xero connection**. Under **Check an invoice in Xero**, enter the invoice number and select **Find in Xero**. This staff check reads the current status, balance and whether the contact has a primary email. Customer access works independently of this check or the dashboard list.
6. In Xero, confirm the sales invoice is **Awaiting Payment**, denominated in AUD, and assigned to an active contact whose primary email you can receive. Open `http://127.0.0.1:3001/`, enter the exact invoice number and that email address, then choose **Send verification code**. Enter the six-digit code within 10 minutes. The portal shows the Xero balance after email verification.
7. An ordinary invoice opens **One-time card payment**. Use Stripe’s test Visa `4242 4242 4242 4242`, a future expiry and a three-digit CVC. After the signed Stripe success event, open the original invoice in Xero to check its payment reference and remaining balance. A generated monthly invoice opens recurring authorisation after the portal verifies its Xero template. [Stripe test inputs](https://docs.stripe.com/testing)

If the customer page says **SIMULATION** or offers **Load sample invoice**, that process uses local fixtures. Stop it and launch `npm run xero` from the updated project. If email does not arrive, check the exact invoice number, the primary email in Xero, SMTP delivery and the operator dashboard. The public form gives the same response for an unknown invoice and a mismatched address to protect customer privacy.

## Connect the test environment

### Test verification email delivery

From the project folder, run `npm run email:test` and enter an inbox you control at the prompt. The command reads the same SMTP settings as the portal and sends one labelled test email with a unique subject. To check just the TLS connection and login, use `npm run email:test -- --check`. After editing `.env.xero`, restart the running portal so it picks up the same settings.

If SMTP accepts the message, search the receiving inbox and spam folder for the printed subject. Use the Message ID, recipient and time in your provider’s delivery logs to trace a bounce, quarantine or onward delivery. If you use a mail sandbox, open its capture inbox.

For a verification code, submit the customer form once and note its request reference. In **Demo dashboard**, select **Refresh dashboard** and find the matching start of the subject in **Audit history**. New requests record SMTP acceptance, a sanitised SMTP failure, an unavailable Xero record, a contact mismatch or request throttling. Older releases logged only a generic delivery error. Successful code redemption is recorded separately as **invoice email verified**.

### Provider configuration

1. In **My Xero**, activate **Demo Company** and select **Australia** under **Change Country or Edition**. Use the Xero account that owns the Demo Company. Xero resets demo data every 28 days, so capture evidence within the acceptance window. [Use the demo company](https://central.xero.com/s/article/Use-the-demo-company)
2. In the [Xero developer portal](https://developer.xero.com/myapps/), create a **Custom Connection** and have the authorised Xero user approve the Australian Demo Company. Set `XERO_AUTH_MODE=custom`, `XERO_CLIENT_ID` and `XERO_CLIENT_SECRET` through secure settings. Request `accounting.invoices.read`, `accounting.contacts.read`, `accounting.settings.read` and `accounting.payments`. Set `XERO_TENANT_ID` to the Demo Company's OrganisationID. The Xero Organisation endpoint provides the ID. Custom Connections are free for the Demo Company and production use requires separate cost approval. [Custom development](https://developer.xero.com/custom-development) [Organisation endpoint](https://developer.xero.com/documentation/api/accounting/organisation/) [Scopes](https://developer.xero.com/documentation/guides/oauth2/scopes/)
3. If the Custom Connection is unavailable, authorise a Xero OAuth Web app against the same Demo Company. Set `XERO_AUTH_MODE=code`, configure the exact redirect URI `PORTAL_ORIGIN/oauth/xero/callback`, and use the OAuth tenant ID for `XERO_TENANT_ID`. If Xero reports a different OrganisationID, set `XERO_ORGANISATION_ID` as well. Use **Connect Xero** in the portal dashboard to grant access. The fallback requests `offline_access` in addition to the accounting scopes.
4. Set `XERO_TEST_TENANT_CONFIRMED=yes`. In the native Demo Company, configure a dedicated AUD clearing account that can receive payments, and enter its code as `XERO_CLEARING_CODE`. Use the portal as the only application writing payments for the test invoices, and set `EXCLUSIVE_XERO_PAYMENT_WRITER=yes`. In the portal dashboard, select **Verify Xero connection**. The backend checks the configured organisation ID, the Demo Company flag, Australian country code and AUD base currency before allowing invoice or payment API calls. [Xero Payments API](https://developer.xero.com/documentation/api/accounting/payments/)
5. Use a Stripe test mode or Sandbox for an Australian Stripe account with card and AU BECS Direct Debit enabled. Configure the test keys and test webhook signing secret. Follow the Stripe section in [README.md](README.md). On loopback, run Stripe CLI test-mode forwarding to `127.0.0.1:3001/webhooks/stripe` and use the signing secret printed by that forwarding session. Use a private HTTPS host for remote testing. Enable the native Xero invoice webhook where available. Polling and **Detect eligible invoices** also discover template-generated invoices. [Stripe Australian BECS](https://docs.stripe.com/payments/au-becs-debit) [Stripe testing](https://docs.stripe.com/testing)
6. Supply a TLS SMTP relay with a verified sender. Configure `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD` and `SMTP_FROM`. Use controlled mailboxes the acceptance testers can read, one per test contact where practical. Give each contact that mailbox as its primary email directly in Xero.

## Prepare and run three independent flows

| Flow | Native Xero preparation and what to verify |
| --- | --- |
| One-time card | Staff create and approve a sales invoice in Xero. Enter its invoice number and primary contact email in the portal. Verify the emailed code, match the amount to the native invoice and pay with a Stripe test card. Wait for the verified Stripe webhook. Reopen the original invoice in Xero and confirm the payment entry and updated balance. |
| Monthly card | Staff create a separate native monthly repeating template configured to approve generated invoices. Verify the earliest eligible generated invoice by its invoice number. Confirm the portal identifies it as monthly and displays its proposed cap. Authenticate with the Xero contact mailbox, authorise monthly card collections and separately opt in to the initial payment if desired. Verify the initial and three subsequent template-generated invoices settle using the saved card, with no customer payment action on subsequent invoices. |
| Monthly BECS Direct Debit | Staff create a different native approved monthly template, and verify the earliest eligible generated invoice to start its separate agreement. Authenticate and complete Stripe's AU BECS mandate form with official test bank details. Check that the native Xero balance stays outstanding while Stripe reports processing. Verify the initial and three subsequent invoices in the native Xero UI after Stripe confirms success, and capture the mandate reference. |

Xero supports a historical start date on a native repeating template and generates historical invoices on the chosen cadence. For accelerated acceptance, use a start date at least three monthly cycles before the current month and configure due dates so each invoice used for collection is due. Start with the earliest of four actual monthly invoices from that template. Authorise recurring collection and use **Detect eligible invoices** to run a fresh scan. The portal checks each invoice's native `RepeatingInvoiceID`, contact, issue month, due date and balance. To test discovery of newly generated cycles separately, use the same template's **Next Invoice Date** in the native interface where appropriate and record the new invoice IDs after authorisation. Avoid regenerating a month already used in the agreement. Do not enter or generate any billing records in the portal. [Xero repeating invoice templates](https://central.xero.com/0/article/Add-or-edit-a-repeating-invoice-template)

Also create an ordinary invoice for one of the recurring contacts in Xero. Check that the worker leaves that invoice outstanding and that entering the same contact's email with a different invoice never grants access to the mapped invoice. For an actual failure and retry, use Stripe's official failure fixtures and verify that Xero does not show payment for the failed attempt.

## Evidence to capture

For each successful payment, capture the native Xero invoice page before and after, including invoice number, outstanding balance and payment entry. The invoice should be the existing, approved native Xero record. Record this evidence beside the following identifiers from the Stripe Dashboard and portal dashboard:

| Field | What to capture |
| --- | --- |
| Test identity | Flow, cycle, Australian Demo Company ID and template ID for recurring cases |
| Xero invoice | Invoice number and GUID, native issue and due dates, and pre-charge balance |
| Stripe | Test PaymentIntent ID, successful event ID, SetupIntent and mandate IDs where relevant |
| Xero payment | PaymentID, clearing account code, Stripe payment reference and updated native balance |
| Verification | OTP delivery and redemption result, duplicate and unrelated invoice checks, screenshot filename |

Redact email addresses, verification codes, secrets and payment instrument details. Native invoice payment is proven by the visible Xero payment entry and balance. Fixture results and Stripe redirects cannot establish that.
