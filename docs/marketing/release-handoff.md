# Mail release handoff

[Launch assets and support handoff #84](https://github.com/mail-os/mail/issues/84)

## Screenshots and setup

| Asset | Use | Evidence |
| --- | --- | --- |
| Desktop Inbox, 1440 × 940 | Homepage above 560 px | Chromium opened “Tuesday design handoff” in a disposable native HTTPS mailbox. [Light](../../public/assets/mail/inbox.webp) · [Dark](../../public/assets/mail/inbox-dark.webp) |
| Phone Inbox, 390 × 844 at 2× | Homepage at 560 px and below | WebKit rendered the same disposable Inbox at phone width. [Light](../../public/assets/mail/inbox-mobile.webp) · [Dark](../../public/assets/mail/inbox-mobile-dark.webp) |
| Calendar week, 1440 × 586 | Homepage Calendar preview | Chromium opened Week and rendered two events created over CalDAV. [Light](../../public/assets/mail/calendar.webp) · [Dark](../../public/assets/mail/calendar-dark.webp) |
| Phone Calendar week, 390 × 816 at 2× | Homepage Calendar preview at 560 px and below | WebKit rendered the week as a list of days with timed and all-day events. [Light](../../public/assets/mail/calendar-mobile.webp) · [Dark](../../public/assets/mail/calendar-mobile-dark.webp) |

The homepage selects each preview’s size and color scheme before loading the image. The shots use synthetic messages, addresses, and appointments from native revision `76d2b2851e224a61522264496007a8d74a94964b`, the revision active on shared native staging. The calendar images frame the top of the rendered week. [Original native browser captures](https://github.com/mail-os/mail/actions/runs/45786510870/artifacts/15102177776) · [Native staging evidence](https://github.com/mail-os/mail/issues/145#issuecomment-7187098068)

Use [Help](../../resources/views/help.stx) for the public quick starts and frequently asked questions. The self-host path starts with a loopback mailbox and a self-send. The free-hosted path starts at Signup when enabled and explains the recovery code and mailbox password. The plans page sends a test-mode site to Billing preview. Production billing availability is a separate launch gate. [Offer and claim inventory](product-marketing.md)

## Launch copy drafts

### Self-hosting

Run Mail on a server you manage and use your own domain. Read email in your browser or connect an IMAP client. Try a local mailbox first. Sign in, send yourself a message, and look for it in Inbox and Sent.

**Action** Read the self-hosting guide at `/self-host`.

### Free hosted signup

Create one personal address on the Mail service domain. Choose your address, confirm a recovery email you can already open, then send yourself a message from webmail. Hosting shows the storage limit and daily recipient allowance.

**Action** Create a free mailbox at `/signup` when that offer is open for the intended audience.

### Hosted team pilot invitation

Try Mail with a team domain in the invited pilot. Bring a domain you can use for testing and have access to its DNS settings. Choose the number of mailboxes and review monthly or annual billing in Stripe test mode. Keep your current mail route while you test delivery.

**Action** Open Billing preview from Hosting on the pilot site.

## Destinations and support

| Reader intent | Destination | Verification or remaining work |
| --- | --- | --- |
| Try Mail and send a test message | `/self-host#try-locally` | The published package smoke test verifies loopback sign-in, self-delivery, Inbox and Sent. |
| Create a free mailbox | `/signup` | A disposable HTTPS candidate verified the link, code email, activation, password fallback and a real self-send. Verify the deployed host and limits before opening enrollment. |
| Review paid billing | `/billing` from the test-mode plans page | The link opens the billing preview. The authenticated Stripe fixture covers Checkout, its retry and the billing portal. The launch price, checkout and cancellation terms need production review. |
| Reset a mailbox password | `/forgot` on the configured webmail host | The Help link uses that origin. The candidate and the current Mail host both served the recovery page. [Mail recovery](https://mail.stacksjs.com/forgot) |
| Check delivery service | `/status` on the configured webmail host | Help directs readers to sign in first. The current host serves the page and requires a mailbox session for detailed checks. Verify report freshness from a disposable account on the launch host. [Mail delivery](https://mail.stacksjs.com/status) · [Signed-out status follow-up](https://github.com/mail-os/mail/issues/134) |
| Report a self-hosting problem | The public Mail issue tracker | The Help link opens the project’s issue list. Ask for version, operating system and steps from a test mailbox. [Mail issues](https://github.com/mail-os/mail/issues) |
| Resolve a private hosted account, billing, export, or deletion request | Hosted support destination | Confirm the monitored destination and the owning team. Test a handoff with a disposable hosted account before rollout. [Hosted operations](https://github.com/mail-os/mail/issues/64) · [Support and policy readiness](https://github.com/mail-os/mail/issues/174) |
| Read the privacy and service policies | Mail-specific policy destinations | Obtain approved pages and check their links from signup, hosting and the site footer. [Policy readiness](https://github.com/mail-os/mail/issues/174) |

For Mail's dedicated Help entry point, create a project and team inbox in HQ Support. Allow the exact Mail app origin, enable anonymous customer sessions for account recovery, and keep the project key on the server. Use `buddy support:install` to connect the project. Set `MAIL_HOSTED_SUPPORT_INTAKE_ENABLED=true` alongside the project and SDK configuration to show `/help/contact`. Include `auth` in `STACKS_DEFAULT_ROUTES` so the account option can reach the Stacks login page and sign-in API. Verify the connection with `buddy support:doctor`.

Send a disposable guest request and a signed-in request from the Mail page. Verify that a Mail inbox responder receives each request and can reply privately. Try opening a case with the other session and an unapproved origin. For guest requests verify reload in the same tab. Check the intake and handoff before public use. Clear the intake flag to remove the Help entry point while preserving existing support records. `MAIL_HOSTED_SUPPORT_URL` can point to an approved alternate HTTPS support entry point.

Publish the Mail-specific policy texts after approval and set `MAIL_HOSTED_PRIVACY_URL` and `MAIL_HOSTED_TERMS_URL` to their HTTPS destinations. Check the links on Help, Hosting, Signup, and the footer. Keep the review drafts in the repository until the operating details are approved. [Privacy draft](../policies/privacy-draft.md) · [Terms draft](../policies/terms-draft.md)

Ask for the environment, affected action, and time of failure when handling a hosted case. Use the hosted operator diagnostics for provisioning, delivery, and recovery. Route duplicate charges or mismatched mailbox capacity to the billing owner. Escalate accepted mail loss, account isolation failures, and sustained delivery alerts through the pilot incident process. [Hosted operator diagnostics](../staging-deployment.md#hosted-mailbox-diagnostics) · [Invited pilot](https://github.com/mail-os/mail/issues/83)

## Local verification

- The published binary passed `bun run test:mail`. The HTTPS candidate passed the signup fixture with its webmail handoff.
- Chromium, Firefox, and WebKit verified the homepage, Help, self-hosting guide, Hosting, Signup, recovery, and Mail delivery at 320, 390, and 1440 px. Browser checks covered the responsive Inbox image, destination links, and document overflow.
- The Stacks browser crawler checked the four linked public pages at 320 and 1440 px with hosted offers off. Closed signup omitted signup actions, and an unconfigured inbox origin omitted its recovery and delivery links.
- The public issue tracker, sign-in, recovery, and status destinations responded to unauthenticated HTTPS checks.
- The billing preview loaded at 320 and 1440 px and asked anonymous visitors to sign in. Checkout and portal links were verified using simulated Stripe responses and signed test events.

## Shared preview verification

- Chromium rendered the product homepage, Hosting, self-hosting, and Help at 320 and 1440 px on shared staging and production without horizontal overflow. The homepage used the phone and desktop Inbox images at their intended widths. The product canonical is `/` on staging and `/product` on production.
- Shared staging keeps free signup closed and exposes Billing preview with Stripe test-mode wording and a sign-in destination. Production omits signup and checkout actions. Both Help pages link to the deployed recovery and delivery pages and the self-hosting issue tracker.

Complete the invited pilot and first-click sessions, confirm private support and approved policies, and record the final Mail version and screenshots before opening hosted enrollment. [Setup and plans #68](https://github.com/mail-os/mail/issues/68) · [Comprehension and activation #69](https://github.com/mail-os/mail/issues/69) · [Release and pilot #83](https://github.com/mail-os/mail/issues/83)
