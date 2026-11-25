# Mail

The standalone Stacks product app for [Mail](https://github.com/mail-os/mail). The current preview explains self-hosting and the planned hosted offers. The Mail engine provides webmail and the standard mail protocols.

## Run the preview

```bash
bun install --frozen-lockfile
cp .env.example .env
./buddy key:generate
./buddy dev --frontend --with-localhost
```

Open [localhost:3270](http://localhost:3270). The public pages are written in stx and styled with ts-css. They compare self-hosting with hosted mail and show free signup when it is enabled. [Product positioning and claim inventory](docs/marketing/product-marketing.md)

Set `MAIL_WEBMAIL_ORIGIN` to an existing Mail inbox origin to expose its sign-in link in the header.

## Verify the Mail package

```bash
bun run typecheck
bun run typecheck:views
./buddy lint
bun run test:mail
```

The Mail compatibility check runs the binary from the pinned `@stacksjs/mail` dependency with a temporary database and loopback-only listeners. It verifies a webmail sign-in, self-delivery, and retrieval from Inbox and Sent.

Follow implementation and launch gates in the [Mail roadmap](https://github.com/mail-os/mail/issues/26).

## Verify free hosted signup

Enable signup only where the app can reach Mail's private provisioning
listener and send verification mail. Set the `MAIL_FREE_SIGNUP_*` settings
from `.env.example`, `MAIL_WEBMAIL_ORIGIN`, and the private
`MAIL_PROVISIONING_URL` and `MAIL_PROVISIONING_TOKEN`. Use a durable writable
path for the signup database. It holds reservations and operation IDs for
restart recovery. Use a configured SMTP relay for verification messages.
Set a positive byte quota and daily recipient allowance. The plans and signup
pages display these values, and activation writes both limits to the mailbox.
For existing accounts, apply limit changes as a new provisioning revision.

Build the compatible Mail binary and bundle its SDK from the Mail workspace.
Run the integration check against those candidate artifacts:

```bash
python3 scripts/check-free-signup.py --binary /path/to/mail --sdk /path/to/mail-sdk.js
```

The check starts the Stacks app, a Mail instance, and a separate loopback
mail catcher. It tests actual verification email, activation, a dropped
provisioning response, app restart, and webmail send/receive. Until the
provisioning SDK is released, the development check uses
`MAIL_PROVISIONING_SDK_CANDIDATE` to load the candidate. The normal application
loads `@stacksjs/mail` from its pinned dependency.

## Verify hosted billing

Enable `MAIL_HOSTED_BILLING_ENABLED` in a local or staging app with
`STACKS_DEFAULT_ROUTES=auth`. Set `APP_URL` to the app's full origin, including
its scheme. Use a Stripe sandbox secret and configure `MAIL_HOSTED_BILLING_MONTHLY_PRICE`
and `MAIL_HOSTED_BILLING_ANNUAL_PRICE` with distinct recurring prices for one
mailbox each. Set `MAIL_HOSTED_BILLING_PORTAL` to the sandbox's portal
configuration and `MAIL_HOSTED_BILLING_MAX_SEATS` to the checkout limit.
Use the same seat limit in the portal configuration. Enable automatic tax or
promotion codes through the corresponding billing environment variables.

Set `MAIL_HOSTED_BILLING_DB` to a writable SQLite path on persistent storage.
The database binds a verified account's UUID to its Stripe customer and
stores its current checkout attempt. Keep it with the corresponding account
database. Requests for an unresolved checkout reuse the stored attempt key
and parameters. If the stored attempt is older than the safe retry window,
check its Stripe customer and Checkout Session before starting a replacement.

Sign in to the Stacks app with a verified account and open `/billing`.
The checkout and portal links open Stripe sandbox pages. Returning from
checkout does not grant mailbox capacity. Entitlement reconciliation is
tracked in [Mail #60](https://github.com/mail-os/mail/issues/60).

Run `bun test tests/feature/hosted-billing.test.ts` to exercise Stacks auth,
account ownership, and the Stripe SDK against a loopback API fixture.

## Reconcile Stripe sandbox entitlements

Create a Stripe sandbox webhook endpoint for `POST /api/billing/stripe-events`
and set `STRIPE_WEBHOOK_SECRET` from that endpoint. Subscribe it to Checkout
completion and asynchronous payment outcomes, subscription creation,
updates and deletion, and invoice paid, failed, voided and uncollectible
events. Mail verifies signatures on the original body. If Stripe cannot be
reached or a newer reconciliation supersedes the current one, Mail leaves the
event pending and returns a retryable response.

Run the app scheduler with `./buddy schedule:run` to recover verified events
already recorded in the billing ledger. Every five minutes, the
`mail-billing-reconcile` task checks up to 25 pending events whose last attempt
was at least five minutes ago. It reads the current subscription and invoice
and uses the same reconciliation rules as the webhook. To run one pass from
the app host, use `./buddy schedule:run-one mail-billing-reconcile`.

A paid checkout is confirmed against the current Stripe subscription and
invoice. The paid line must match the Mail price, subscription item, and seat
quantity. `GET /api/billing` shows the account's verified paid term and flags a
seat reduction for review. Configure `MAIL_HOSTED_BILLING_GRACE_SECONDS` and
`MAIL_HOSTED_BILLING_READ_ONLY_SECONDS` for the status shown after the paid
term. These phases are a billing projection. Mailbox provisioning and delivery
enforcement are tracked in [Mail #60](https://github.com/mail-os/mail/issues/60).

Run `bun test tests/feature tests/unit` to exercise signed events and billing
against the loopback Stripe fixtures. The auth and billing databases are
disposable.

## Set up paid mailboxes in the sandbox

Enable `MAIL_HOSTED_PAID_MAILBOXES_ENABLED` against a disposable Mail
installation. Set `MAIL_HOSTED_PAID_MAILBOX_DOMAIN`,
`MAIL_HOSTED_PAID_MAILBOX_QUOTA_BYTES`, and
`MAIL_HOSTED_PAID_MAILBOX_SEND_RECIPIENTS_PER_DAY` alongside the private
provisioning URL and token. The domain must match the private listener.

Sign in to `/billing` with a verified account whose recovery address is
external to the Mail installation. Once Stripe reconciliation verifies paid
seats, the Paid mailboxes form can set up addresses on that configured domain.
Each submitted name reserves a seat while setup is pending. If the reply is
lost, retry the same name. A mailbox that already reached Mail keeps the
password from the successful setup. The billing ledger stores the reservation,
its quota, and its sending allowance.

The current Mail SDK and daemon apply the verified paid term, configured grace,
and export deadlines during setup. The billing scheduler extends mailbox
deadlines after verified renewals. When assignments exceed the new paid seat
count, the existing deadlines stay in effect for review. Renewals preserve a
native operator suspension. The operator can run a pass with
`./buddy schedule:run-one mail-billing-reconcile`.

### Custom domain setup in the billing sandbox

Set `MAIL_HOSTED_DOMAIN_SETUP_ENABLED=true`, `MAIL_HOSTED_DOMAIN_MX`, and
`MAIL_HOSTED_DOMAIN_SPF_INCLUDE` alongside the billing sandbox settings.
Set `MAIL_HOSTED_DOMAIN_DKIM_SELECTOR` to the selector used by the candidate
signer. List any extra service-owned domains in `MAIL_HOSTED_DOMAIN_RESERVED`.
The configured service addresses and their parents and subdomains are reserved
as well. Keep the billing SQLite ledger on persistent storage.

Open **Set up a custom domain** from `/billing` with a verified paid account.
Publish the TXT record for the displayed name and choose **Check DNS**. A
pending setup does not reserve a domain. When DNS proves control, SQLite binds
the exact domain to one account. Unverified challenges expire after seven days.
Add the same domain again to obtain a fresh challenge. Releasing a verified
domain invalidates outstanding challenges for that name. The next owner
requests and publishes a fresh record.

The check reports the exact-domain ownership TXT and MX records, the expected
SPF include, a usable public key at the DKIM selector, and a domain-specific
DMARC policy. It reads the host's configured recursive resolvers over TCP to
keep each TXT record intact. Keep existing MX records in place while planning
cutover. Record presence is a preflight signal. A signed delivery over the
configured route verifies actual SPF, DKIM, and DMARC outcomes. See the
[cutover rehearsal](docs/staging-deployment.md#rehearse-a-hosted-domain-cutover)
and [Mail #62](https://github.com/mail-os/mail/issues/62) for the remaining steps.

For the native regression, start a disposable staging-profile Mail daemon
for `hosted.example.test` and provision the address `occupied` on it.
Set `MAIL_TEST_PAID_PROVISIONING_URL`, `MAIL_TEST_PAID_PROVISIONING_TOKEN`,
`MAIL_TEST_PAID_PROVISIONING_SDK`, `MAIL_TEST_PAID_WEBMAIL_ORIGIN`, and
`MAIL_TEST_PAID_WEBMAIL_CA` to its loopback URLs, token, built Mail SDK, and
certificate. Run `bun test tests/feature/hosted-paid-mailboxes.test.ts`.
