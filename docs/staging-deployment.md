# Deploy the Mail app to staging

## Shared AWS staging

`MailAppStagingStack` in `us-east-1` exposes the app instance ID and
`https://app.mail-qa.stacksjs.com` as stack outputs. The app's API and web
units use `/opt/mail-app-staging/current`. The separate provisioning unit
uses the stack's fixed-port Session Manager document to reach native Mail
through `http://127.0.0.1:18099`. The two runtime environment files under
`/etc/mail-app-staging` stay on the staging host.

On the shared host, install the project's scheduler unit when hosted billing
or free signup is enabled. It uses the same protected environment as the API.

```bash
sudo install -m 0644 cloud/recipes/mail-app-staging-scheduler.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now mail-app-staging-scheduler.service
```

The worker follows the active release. Verify its journal after a scheduled
run and check the authenticated operations endpoint for a fresh billing
reconciliation heartbeat. With both hosted features disabled, disable the
shared staging scheduler unit with
`sudo systemctl disable --now mail-app-staging-scheduler.service`.

Package an exact app commit that contains the hosted source. Use its pinned
Bun version and a Git version that supports `git archive --mtime`.

```bash
bun --no-env-file run scripts/shared-staging-release.ts package FULL_APP_COMMIT /tmp/mail-app-staging.tar.gz
```

The resulting source archive preserves Git file modes and contains the
published staging SDK pin and its lockfile. The release record gives the
app commit, target platform, Bun and SDK versions, lockfile digest, and
archive digest. Working tree edits and runtime dotenv files are excluded.
The hosted CI job tests this archive with the bundled native engine and
retains the archive and release record after free signup and all three
paid native tests pass.

Transfer the archive and the release tool through the protected app staging
deployment channel. On the instance selected by the stack output, invoke
preflight as root using the expected commit and archive digest from the
build record:

```bash
bun --no-env-file /path/to/shared-staging-release.ts preflight /path/to/mail-app-staging.tar.gz FULL_APP_COMMIT ARCHIVE_SHA256
```

Preflight verifies the received bytes, installs the candidate in a disposable
directory with the frozen lockfile, and uses the installed client to check
the real provisioning listener. It runs as the Mail app service account with
the staging systemd environment and checks that the active release and
service processes stayed the same.

Activate the approved bundle on the same instance:

```bash
bun --no-env-file /path/to/shared-staging-release.ts activate /path/to/mail-app-staging.tar.gz FULL_APP_COMMIT ARCHIVE_SHA256
```

Activation repeats preflight, publishes the release under its digest, and
atomically replaces `current`. The tool restarts the API, web, and enabled
scheduler services and verifies the HTTPS routes through local Nginx.
It restores and rechecks the previous release if either route fails. The
provisioning tunnel keeps running through the switch. Activation and rollback
share a lock.

Keep the reported active and previous digests. To restore the earlier
release, supply both so the command can detect if staging has moved on:

```bash
bun --no-env-file /path/to/shared-staging-release.ts rollback ACTIVE_SHA256 RETAINED_SHA256
```

Release switches change the app directory and service processes. Use a
release with compatible persistent state when rolling back. Record the
digests and the activation and rollback checks in
[#151](https://github.com/mail-os/mail/issues/151).

### Private hosted support

Use the dedicated Mail project on HQ Support staging. Allow the exact
`https://app.mail-qa.stacksjs.com` origin, enable guest sessions for account
recovery, and set the Mail team's inbox as the default. Keep the export and
deletion escalation inbox available for private handoffs.

Keep the tested Support SDK pin in the app release. Set
`SUPPORTHQ_URL=https://staging.hq.support` and `SUPPORTHQ_PROJECT_ID` for the
dedicated project. Store `SUPPORTHQ_KEY` and `SUPPORTHQ_READ_KEY` in the
protected staging environment. Keep `auth` in `STACKS_DEFAULT_ROUTES`, and
enable `SUPPORTHQ_ENABLED` and `MAIL_HOSTED_SUPPORT_INTAKE_ENABLED` with the
value `true`. Leave `MAIL_HOSTED_SUPPORT_URL` empty to use `/help/contact`
from the Help page. Run `./buddy support:doctor` against the staged settings
to check the project connection.

Verify both sides of the release. The Mail app must serve the expected
commit, and the HQ Support loader and immutable asset URLs must match their
reviewed artifact digests. From the real Mail staging origin, send a
disposable guest request and a signed-in request. Verify inbox receipt,
handoff, a customer-visible reply, private-note exclusion, and refusal from an
unrelated customer session and an unapproved origin. Reopen the conversation
in the same tab and check the responder's reply. Remove the disposable account
after the check. [Shared staging rehearsal](https://github.com/mail-os/mail/issues/174#issuecomment-7208316426)

To withdraw Mail's intake page, set `MAIL_HOSTED_SUPPORT_INTAKE_ENABLED=false`
in the protected app environment and reload the app services. Verify Help
and the direct contact page. For a session incident, set
`SUPPORTHQ_ENABLED=false` to withdraw the Stacks session endpoint on
restart. In HQ Support, disable guest sessions to stop new guest intake.
Remove the affected origin or revoke individual customer sessions if the
incident requires it. Keep existing cases in HQ Support for the owning team.

Use the release rollback command above for a Mail app regression. If the
loader or native widget is at fault, restore the reviewed HQ Support site
release through Buddy and verify its asset digests again. Record both
release IDs, the active and retained digests, and the outcome in
[#174](https://github.com/mail-os/mail/issues/174).

## Hetzner staging

The Deploy workflow targets the `staging` GitHub environment when dispatched with that choice. Staging uses a dedicated Hetzner project, SSH key, hostname, and DNS credentials.

Create an encrypted `.env.staging` with a staging key pair. Set the required runtime settings before deploying.

| Setting | Staging value |
| --- | --- |
| `APP_ENV` | `staging` |
| `APP_NAME` | `Mail` |
| `APP_KEY` | An application key generated for staging |
| `STAGING_APP_DOMAIN` | The dedicated public app hostname |
| `APP_URL` | The HTTPS origin for that hostname |
| Database and mail settings | The staging database and test delivery services |

Set these secrets on the **staging** GitHub environment.

- `DOTENV_PRIVATE_KEY_STAGING` from the staging key pair.
- `DEPLOY_SSH_KEY_STAGING` trusted by the staging host.
- `HCLOUD_TOKEN_STAGING` for the staging Hetzner project.
- `PORKBUN_API_KEY_STAGING` and `PORKBUN_SECRET_KEY_STAGING`, or `CLOUDFLARE_API_TOKEN_STAGING`, if that provider serves the staging zone.

The private dotenv key, SSH key, and provider credentials stay in GitHub environment secrets. The only runtime dotenv file shipped for staging is `.env.staging`.

Preview the actual staging plan locally with the staging decryption key in the shell environment.

```bash
./buddy deploy staging --env-file .env.staging --dry-run --json
```

Review the staging hostname and Hetzner target in the preview. Dispatch **Deploy** with **staging** from the candidate branch. A successful run records the staging app URL on the GitHub deployment. On a deploy failure, the workflow targets the staging host and rolls back only sites serving the failed checkout's commit.

Keep `MAIL_FREE_SIGNUP_ENABLED=false` until the app can reach the native staging engine's provisioning listener over a private connection and send verification mail through a test delivery service. Once those are available, configure the `MAIL_FREE_SIGNUP_*` values, `MAIL_PROVISIONING_URL`, `MAIL_PROVISIONING_TOKEN`, and `MAIL_WEBMAIL_ORIGIN` for staging. Verify signup with disposable accounts and record the app, Mail, and SDK revisions in the shared staging issue. [Native staging runbook](https://github.com/mail-os/mail/blob/codex/mail-calendar-foundation/docs/DEPLOYMENT_RUNBOOK.md#native-mail-staging-on-aws) · [Staging issue #55](https://github.com/mail-os/mail/issues/55)

For paid mailbox sign-in, set `SMTP_HOSTED_SIGN_IN_ORIGIN` on native Mail to the exact staging `APP_URL` origin. Configure HTTPS for both hosts and install a Mail SDK that exposes `webmailSignIn`. Enable `MAIL_HOSTED_WEBMAIL_SIGN_IN_ENABLED=true` when the two hosts and private provisioning connection are ready. From a verified account, open each of two paid mailboxes in `/billing`, verify the correct Inbox and sign out. Reopen a mailbox with its password to verify the fallback. Verify that a second Stacks account and a recipient with a billing-only mailbox assignment cannot open the original mailbox. [Hosted identity #58](https://github.com/mail-os/mail/issues/58)

Free signup uses the same HTTPS origin and flag. Use a Mail SDK with `webmailSignInWithPassword` and set `MAIL_FREE_SIGNUP_ORIGIN` to the same staging app origin. Activate a disposable mailbox, open webmail from the confirmation, and verify that retrying activation returns only the password sign-in link. Also rehearse a lost provisioning reply and retry with the originally chosen password. [Free signup #57](https://github.com/mail-os/mail/issues/57)

The HTTPS rehearsal uses disposable app and Mail databases, an SMTP verification
catcher, and a temporary TLS certificate. To reproduce the CI rehearsal, unpack
the shared staging bundle into a disposable directory and run:

```bash
bun install --frozen-lockfile
python3 scripts/check-free-signup.py --handoff --measure
python3 scripts/check-paid-native.py
```

For a local Mail source build, pass the executable and SDK explicitly:

```bash
python3 scripts/check-free-signup.py --binary /path/to/mail --sdk /path/to/mail-sdk.mjs --handoff
```

### Rehearse hosted operational alerts

Set the staging app's `MAIL_OPERATIONS_TOKEN` to a dedicated 64-character
lowercase hexadecimal secret. On the staging Mail host, configure the same
token and set `MAIL_APP_OPERATIONS_URL` to the app's
`https://…/api/operations/health` URL. Run the billing scheduler alongside the
app. Use the staging alert receiver and record the first incident, repeated
checks with no duplicate alert, and the recovery notice in #71.

The local rehearsal ages an unconfirmed signup after a lost engine response
and ages a test backup receipt. It checks that the watchdog keeps the
provisioning incident open through an app outage and sends recovery after a
retry confirms the mailbox and the backup receipt becomes current.

```bash
python3 scripts/check-free-signup.py --binary /path/to/mail --sdk /path/to/mail-sdk.mjs --handoff \
  --ops-watchdog /path/to/mail-checkout/scripts/test-mail-delivery-alerts.py
```

## Rehearse a hosted domain cutover

Use two disposable mail systems and a staging DNS zone. Use a verified paid account in the Stripe sandbox. Record the old MX values and TTLs, the mailbox and alias roster, and the client settings needed to restore the original route.

1. Add the domain under `/domains` and publish the TXT ownership record. Check each DNS result. Keep the source MX active while you prepare the staging mailboxes.
2. Enable the domain in the native Mail daemon, then select it under **Paid mailboxes** in `/billing`. Keep the ownership TXT record published during mailbox and team setup. The primary and custom domains share the subscription's seat count. Return to the verified domain and use **Team setup** to create its team and pick the first owner from its active paid mailboxes. The owner can then invite paid mailboxes on the same domain through **Shared inboxes → Team invitations**. Confirm each teammate can accept, then grant the intended shared resources. Verify an unrelated account cannot reach those resources and a removed member loses their grants. [Additional hosted domains](https://github.com/mail-os/mail/blob/codex/mail-calendar-foundation/docs/DEPLOYMENT_RUNBOOK.md#rehearse-an-additional-hosted-domain) · [Hosted team invitations](https://github.com/mail-os/mail/blob/codex/mail-calendar-foundation/WEBMAIL.md#hosted-team-invitations)
   For a teammate who needs a mailbox, create an invitation in **Team setup → Mailbox invitations** and share `/mailbox-invitations`. The teammate signs in with the invited verified email and sets a mailbox password. Mail reserves an available seat at acceptance, then creates the mailbox and membership together. Verify that the new mailbox signs in and starts with the ordinary member role.
   Rehearse one dedicated shared address and two personal mailboxes on the same subscription. Check that the three provisioned addresses use three seats. Sign in as the shared address and choose **Shared inboxes → Share mailbox**. Grant Inbox and send-as access separately to an existing teammate, then revoke both grants. Check the same three seats remain in use, and verify delivery to the teammate's personal Inbox after revocation. [Shared inboxes](https://github.com/mail-os/mail/blob/codex/mail-calendar-foundation/WEBMAIL.md#shared-inboxes)
3. Preview the source IMAP folders and map them to unique destination folders. Run the import with a private checkpoint per mailbox and keep it for the final delta. Inspect failed and uncertain entries before resuming. Compare folder counts, received dates, flags, and attachment bytes in both mail systems. [IMAP import instructions](https://github.com/mail-os/mail/blob/codex/mail-calendar-foundation/WEBMAIL.md#import-a-mailbox-over-imap)
4. Prove delivery directly against the new staging host before moving MX. Confirm each full address reaches the correct mailbox when two domains use the same local part. Verify an unknown address is refused and a signed outbound message passes aligned authentication. Save the fixture addresses and observed outcomes with the rehearsal record.
5. Pause source client writes, run the final delta with the same checkpoint, then change MX and issue the new client settings. Track mail still arriving at the old provider and import the remaining new messages until the old route drains. Keep both stores and checkpoints available during the rollback window.
6. Rehearse rollback by restoring the recorded DNS and client settings. Check that the old route accepts fresh mail and that `/domains` still shows verified ownership with a different MX. Use the forward import receipts and the destination folder's UIDVALIDITY to identify messages that exist only at the new provider. Copy those specific UIDs to a temporary recovery folder on the new server and record which original UIDs you staged. Import that folder back into the original mailbox with a separate reverse checkpoint. For later passes, stage only new arrivals and reuse the reverse checkpoint. Keep both inboxes until cached deliveries drain.

For a disposable first pass, run `python3 scripts/test-hosted-cutover.py /path/to/mail` in the native Mail checkout. It exercises both MX changes over loopback DNS, SMTP delivery to each route, and repeatable recovery over IMAP. Use the public staging zone to measure propagation and verify aligned authentication against the receiving provider.

Record the app, native Mail and SDK revisions, the DNS changes, both message counts, and the results of the cutover and rollback in the hosted domain issue. A domain with a pending or ready mailbox requires operator assistance before release. [Hosted domains #62](https://github.com/mail-os/mail/issues/62)

### Transfer an unused domain between accounts

Open `/domains` as the verified owner, select **Transfer domain**, and enter the recipient’s verified account email. The owner’s DNS proof must still be published. Ask the recipient to sign in to `/domains` with an active paid subscription. They can publish the new ownership TXT record alongside the existing one and use **Check DNS and accept**. The offer expires after seven days and the owner can cancel it until it is accepted.

After acceptance, verify the domain appears only under the recipient’s account and the former owner’s proof no longer authorizes setup. Keep the recipient’s TXT record and remove the former owner’s record. The handoff changes ownership in Stacks and leaves MX and other DNS records as published. Domains with pending or provisioned paid mailboxes require operator assistance.

### Inventory an occupied domain

On the native Mail host, use `mail domain inventory` with the daemon’s configuration to create a private native report. Pass that report and the actual Stacks billing ledger to the read-only comparison command. Supply the intended recipient’s Stacks account UUID to check current paid seat capacity across their domains.

```bash
umask 077
bun scripts/hosted-domain-inventory.ts customer.example.com /path/to/billing.sqlite native-inventory.json recipient-account-uuid > billing-inventory.json
```

The comparison reports active leases, unconfirmed writes, assignment mismatches, and mailboxes present only on native Mail. A native write may have succeeded even when Stacks received no reply. Use the two observation timestamps when reconciling a discrepancy and collect fresh reports when provisioning or delivery changes. The seat comparison covers current billing assignments. Review the native routing and access inventory and agree on how existing mail and grants will be handled before changing ownership. [Occupied domain handoff #131](https://github.com/mail-os/mail/issues/131)

### Hand off an occupied domain while retaining mailbox access

As the current verified owner, open `/domains`, choose **Transfer domain**, and select **Transfer billing and keep current mailbox access**. The recipient signs in with the invited verified email, adds the new DNS proof, and confirms the mailbox count. Either party can cancel before the operator applies the handoff. Keep both ownership TXT records published until it is complete. If the mailbox roster changes, cancel and issue a new offer.

Use the recipient’s transfer reference and the reviewed native inventory as the application operator. Confirm that every mailbox is listed and that the recipient has enough seats to cover the existing access windows. Reconcile any outstanding provisioning or deadline writes first.

```bash
bun scripts/apply-hosted-domain-transfer.ts transfer-id native-inventory.json --apply
```

The command checks the current native assignment revisions, both DNS proofs, and the approved roster. The billing ledger commits the domain claim, mailbox seat assignments, and audit receipt together. Repeating the same transfer reference returns its original receipt. Existing mailbox passwords, recovery addresses, messages, and native team grants stay with their current users. The new billing owner can set up new addresses using available seats. Existing mailbox addresses and team authority stay with their current users.

### Retire an occupied domain before releasing it

The verified owner opens `/domains`, chooses **Retire mailboxes**, and enters the exact domain name. Keep the ownership TXT proof published through release. The owner can cancel the request until the operator locks the roster.

Review the native and billing inventories and agree on preservation of stored mail. From the Stacks host, lock the request with the reviewed native inventory. The command prints `native_id` for the next step. The lock holds the billing roster while native Mail applies the retirement.

```bash
bun scripts/retire-hosted-domain.ts lock request-id native-inventory.json
```

On the native host, use the same inventory file and the printed `native_id`. Drain pending delivery and resolve scheduled or uncertain sends before running the command.

```bash
/opt/mail/mail-server domain retire native-id native-inventory.json --yes
```

Back on the Stacks host, release the domain with the original request ID. Stacks checks the native receipt on the private provisioning listener and verifies that each assigned mailbox is retired. The billing ledger releases the domain and the seats together. A subsequent claim starts with a fresh TXT record. Mail keeps stored messages for operator recovery and reserves every retired address. Retrying either apply command uses the original operation and receipt.

```bash
bun scripts/retire-hosted-domain.ts release request-id --apply
```

## Capture a paired hosted checkpoint

Record the app and native release SHAs from the active deployment records. Choose one private checkpoint identifier for both hosts. Pause new app requests and stop the app API, web, and scheduler units first. Wait for in-flight requests to finish, then stop native Mail and its storage writers. Keep the same writers paused across both captures. The commands below read application data and publish new checkpoint files. Service control stays with the operator.

On the app host, use the actual files from `DB_DATABASE_PATH`, `MAIL_FREE_SIGNUP_DB`, and `MAIL_HOSTED_BILLING_DB`. Supply the directory for this new checkpoint on private backup storage.

```sh
umask 077
bun --config=/dev/null --no-env-file scripts/hosted-recovery-checkpoint.ts capture-app \
  /private/checkpoints/ID FULL_APP_COMMIT /private/app/accounts.sqlite \
  /private/app/signups.sqlite /private/app/billing.sqlite
```

On the native host, create the Mail data archive in a fresh backup directory for the same checkpoint. Transfer the resulting data archive to `native.tgz` in the app checkpoint directory with mode 0600. Keep runtime environment files in the protected configuration backup. These include the Stacks application key, provisioning credentials, Stripe credentials and offer identifiers, native certificate configuration, and the Restic recovery credential. [Native Mail backup procedure](https://github.com/mail-os/mail/blob/bc3dd65747070cfa33c27513ad09f60da2416986/docs/ENCRYPTION_AT_REST.md#backup-operations)

```sh
bun --config=/dev/null --no-env-file scripts/hosted-recovery-checkpoint.ts seal \
  /private/checkpoints/ID hosted.example.test FULL_NATIVE_COMMIT
bun --config=/dev/null --no-env-file scripts/hosted-recovery-checkpoint.ts verify \
  /private/checkpoints/ID
```

The seal records both release SHAs and the sizes and hashes of the three app copies and the native archive. It verifies SQLite integrity, the native Maildir and DAV entries, and the mailbox assignment and receipt check. Keep the sealed directory in encrypted backup storage. A rejected seal leaves the original checkpoint files available for private diagnosis and publishes no paired record. Retry with the corrected archive before reopening those writes. A failed initial app capture can be repeated under a fresh checkpoint identifier.

Before activating any restore, verify the seal and extract the archive into a new private recovery directory. Rebind native message identities with `mail backup rebind-local` and run the local ledger check against the copies. Test the native listeners and app with isolated state. Complete the provider and post-checkpoint reconciliation before reopening. If any check fails, leave the candidate offline and return to the original release and state pair using the recorded release and mount paths.

The shared staging rehearsal used app `68d6058` and native `76d2b28` in isolated Linux listeners. It rejected an archive from before provisioning and restored a matching set with the original message reference, CalDAV bytes and ETag, suspension, and paid domain binding. A separate Stripe sandbox replay corrected the restored seat count from four to two using the later paid event. The paid-through date and the original customer binding survived. Concurrent capture and seal attempts each published one verified record. [Checkpoint and replay evidence](https://github.com/mail-os/mail-app/issues/7#issuecomment-7192550037)

## Compare restored hosted ledgers

Keep signup, billing writes, the scheduler, and native Mail listeners paused while examining a restored pair. Work in a private directory from completed SQLite copies of the Stacks account database, the free-signup store, the hosted billing store, and native Mail's `smtp.db`. Capture or restore SQLite with its backup API. An input with an accompanying WAL, shared memory, or rollback journal needs a fresh offline copy.

Use the canonical default paid mailbox domain from the deployment configuration. Run the command from the app directory with framework preloads disabled. Keep the report private because it contains mailbox addresses and account references.

```sh
umask 077
bun --config=/dev/null --no-env-file scripts/check-hosted-recovery.ts \
  hosted.example.test /private/recovery/accounts.sqlite /private/recovery/signup.sqlite \
  /private/recovery/billing.sqlite /private/recovery/smtp.db > /private/recovery/ledger-check.json
```

Exit 1 means at least one store needs reconciliation. Exit 2 means an input is absent, incomplete, incompatible, or fails SQLite verification. Replace the incorrect copy and repeat the check after investigating the discrepancy. Preserve the original snapshots and avoid rerunning provisioning on an assignment with a missing receipt.

An exit 0 means the local checks found no discrepancies among these four copies. Before reopening, verify the paired Maildir and DAV archive, replay post-checkpoint access changes from the operator record, and reconcile current Stripe and domain ownership state. A report with `stripeReconciliationRequired` includes Stripe customer bindings that must be checked against the provider. See [paired hosted recovery](https://github.com/mail-os/mail-app/issues/7) and [native restore and rollback](https://github.com/mail-os/mail/issues/70).

## Compare hosted authority after a restore

Use a separately retained sealed checkpoint from the same installation as your authority record. Confirm from the operator and backup records that it includes the latest domain and access changes. The candidate is the newly sealed copy of the isolated restore you intend to reopen. Run the comparison before routing traffic to it.

```bash
umask 077
bun --config=/dev/null --no-env-file scripts/check-hosted-recovery-authority.ts \
  /private/checkpoints/RESTORE-CANDIDATE /private/checkpoints/AUTHORITY-REFERENCE \
  > /private/recovery/authority-check.json
```

Exit 0 means the checked records agree. The check compares signup receipts, paid assignments, verified ownership, transfer and invitation records, native provisioning receipts, suspension, sending holds, and retirements. Exit 1 lists the mailboxes or domains that need reconciliation. Investigate with the reference checkpoint and approved operator records, apply confirmed changes to the isolated restore using the supported workflow, capture a fresh candidate, and repeat. Exit 2 means the comparison could not complete. Treat the report as private.

If no authority record survived, keep the candidate offline until the post-checkpoint changes can be independently established. Complete the separate Maildir, DAV, account access and Stripe checks before reopening either service.

## Check Stripe state after a restore

Keep hosted billing writes paused. Load the protected Mail sandbox configuration for the deployment that produced the checkpoint. Run the Stripe check against the sealed directory. Keep the report private because it contains account, customer, and event references.

```sh
umask 077
bun --config=/dev/null --no-env-file scripts/check-hosted-stripe-recovery.ts \
  /private/checkpoints/ID > /private/recovery/stripe-check.json
```

The check lists unprocessed billing events for customers in the restored ledger, compares paid capacity with the current Stripe invoice, and flags Mail customer and open Checkout records whose bindings are missing or changed. It uses Mail's checkout and customer-creation markers on a shared Stripe sandbox account. A historical backup outside Stripe's 30-day Events API window requires the retained operator and billing records before the restore can be reconciled. [Stripe Events API](https://docs.stripe.com/api/events/list)

Exit 1 means the report has receipts to replay or cases to reconcile. An existing receipt can cause a replay to leave the old seat count in place. Select later verified events and replay them through the isolated restored app. Review missing bindings against the retained app record before allowing new Checkout for the affected account. For an earned term with ambiguous current provider state, preserve the term and complete billing review. Exit 2 means the report could not verify its inputs or finish the Stripe check.

After reconciliation, repeat the command with the verified working billing copy as a second argument. Exit 0 verifies the current Stripe checks through the reported timestamp. Repeat the local ledger check and complete the DNS and access review before reopening hosted writes.

## Check a reconciled staging restore before reopening

After the standalone reports have been resolved, keep the writers paused and load the protected sandbox configuration. Give the final check the original restored backup, a newly sealed candidate from the isolated restore, and the independently retained authority reference. The check compares the candidate with the reference first. Stripe reconciliation starts at the original backup timestamp, so sealing a repaired copy keeps the entire recovery interval in scope.

```bash
umask 077
bun --config=/dev/null --no-env-file scripts/check-hosted-reopen.ts \
  /private/checkpoints/ORIGINAL /private/checkpoints/RESTORE-CANDIDATE \
  /private/checkpoints/AUTHORITY-REFERENCE > /private/recovery/reopen-check.json
```

Exit 0 means both read-only checks passed. Exit 1 reports remaining reconciliation. Exit 2 means the check could not complete. Keep the report private, repeat the isolated listener and data checks, and use the recorded cutover procedure to reopen after the checks pass. Use this command only for Stripe sandbox staging.

## Sandbox billing operators

The sandbox billing API grants operator access only to verified Stacks accounts
whose UUIDs appear in `MAIL_BILLING_OPERATOR_ACCOUNTS`. Set this comma-separated
list in the protected staging service environment. Operator access uses the
normal signed-in session, same-origin checks, and CSRF protection. The health
monitor credential cannot act as a billing operator.

1. Send an authenticated `POST /api/operations/billing/payment` with JSON fields
   `account` (the affected Mail account UUID), `invoice`, and `charge`. Mail
   verifies the bound Stripe customer, known paid subscription, Mail invoice
   lines, and the charge applied to the invoice. The response reports captured
   and refundable amounts in minor units, dispute status and response deadlines,
   and the recent Mail refund audit. A Stripe dispute blocks refunds in Mail.
2. To refund, also supply `operation` (a new UUID), the exact `amount` in minor
   units, and a concise operator `reason` to
   `POST /api/operations/billing/refund`. Use the reported remaining amount
   for a full refund. Keep the request ID and all fields for retries. The
   operator who started the refund can retry it safely after a lost response.
   Keep recovery details outside the reason field if they contain customer data.
3. If Mail reports that an old attempt needs review, look up the charge’s
   Stripe refunds by the `mail_refund_operation` metadata. A subsequent call
   with the same request ID can link an existing provider refund. Escalate an
   unresolved attempt through support before making another refund on that charge.

In this sandbox workflow a refund or dispute observation preserves the mailbox
assignments and the already-verified paid-through date. Refund records and
read-only dispute inspection are separate from access and cancellation. This
allows an operator to review the case without automatically disabling mailboxes.

To resolve an eligible dispute, send the payment selection and dispute ID to
`POST /api/operations/billing/dispute` with a new `operation` UUID, a short
`reason`, `confirm: true`, and one of these actions:

- `submit_evidence` submits the reviewed plain text in `evidence` to Stripe.
  Mail records its digest in the audit and excludes the text from inspection.
  Use synthetic evidence only in staging.
- `accept` accepts the dispute as lost in Stripe. Submit this decision only
  after the operator has reviewed the case and chosen to close it.

The payment inspection shows Stripe’s current dispute status and available
initial actions. Resolve any pre-existing evidence draft in Stripe, where the
operator can review the full submission. On the Stripe test webhook endpoint, subscribe to
`charge.dispute.created`, `charge.dispute.updated`, and `charge.dispute.closed`.
Mail records signed events for disputes with a Mail operator decision, once
per Stripe event ID. Inspection orders that history by provider time and reads
current status from Stripe. Keep the operation ID and exact evidence for a retry. Mail
allows one final decision for each dispute and applies a provider idempotency
key. If an old operation is unresolved, inspect it in Stripe before further
action. Existing paid mailbox access is preserved while the case is reviewed.


### Approve a paid seat reduction

Use an allowlisted billing operator account and obtain approval for the renewed mailbox roster from the account owner. Send `{ "account": "ACCOUNT_UUID" }` to `POST /api/operations/billing/seat-review`. The reply lists the current paid capacity, review fingerprint, mailbox assignment IDs, and each mailbox’s service and read-only deadlines. Resolve unsettled provider events and pending mailbox changes before approving a blocked review.

Send the same `account`, returned `review` fingerprint, a new `operation` UUID, the exact assignment IDs to keep in `renew`, a short `reason`, and `confirm: true` to `POST /api/operations/billing/seat-review/apply`. Select one mailbox per paid seat. Mail checks the Stripe sandbox invoice and current native mailbox bindings before committing the review. A changed invoice, roster, or access window returns 409. Inspect again before sending a new decision.

Keep the response and request ID in the private operator record. The original operator can repeat the same request after a lost reply. The audit records the operator, invoice, reviewed revision, disposition and earned deadlines for each mailbox. Mail continues renewing the approved mailboxes. The other mailboxes keep their current access through their recorded deadlines, and the addresses remain reserved. Later invoices can provide additional available seats. Previously reviewed mailboxes retain their recorded end dates.

Seal a fresh paired checkpoint and compare a restored copy with a separately retained reference. The authority comparison includes the renewal decisions and their audit receipts.

### Verify billing evidence for a mailbox erasure case

For a staging mailbox excluded by an approved paid seat reduction, use a fresh private
SQLite backup of the billing ledger from the same staging app. Use a complete copy
with mode `0600` and no journal or WAL sidecars. Load the protected sandbox
configuration and run the check from the app directory. Keep the output in the
private case record. The check reads the scoped ledger snapshot and Stripe sandbox.

```bash
umask 077
bun --config=/dev/null --no-env-file scripts/check-hosted-mailbox-billing.ts \
  /secure/billing.sqlite CASE_REF MAILBOX_ASSIGNMENT PEER_ASSIGNMENT REVIEW_OPERATION \
  > /secure/billing-evidence.json
```

Use the billing assignment IDs from the approved review and the operation ID from
its receipt. The check requires the selected mailbox to be excluded from renewal
and the peer in the same account to remain selected. It compares the current
retained entitlement to Stripe sandbox, including the paid invoice, quantity and
paid-through date. The evidence includes the case and review references, the
ledger revisions, the reviewed access deadlines, and a digest.
An exit status of 1 means the check could not verify the evidence. Refresh the
ledger copy and resolve any outstanding reconciliation before retrying.

Record the evidence alongside the approved retention disposition for the billing
ledger. Run the native Mail erasure and backup checks for the same case. Use the
approved seat reduction workflow for billing changes.
