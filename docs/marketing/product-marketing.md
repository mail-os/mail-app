# Mail product positioning and public claims

**Version** v1

**Updated** 2026-11-22

## Positioning

Mail is email software for people who want to use their own domain and run the server themselves. It includes browser webmail, and users can connect their existing IMAP clients. The release candidate adds a browser calendar with ICS import and export. Where signup is enabled, the hosted service offers one free personal address on a Mail service domain. Managed hosting for a team's own domain is planned.

The homepage sends readers to the self-hosting guide first. Where signup is enabled, its second action opens the free mailbox form. Elsewhere that action opens the hosting comparison. Each path sets expectations before anyone installs software or enters a recovery email.

## Who the pages are for

| Reader | What they need to decide | What we can show |
| --- | --- | --- |
| A person who owns a domain and runs a server | Can I test this without moving my live mail? Can I keep using my mail client? | A loopback webmail test, the deployment runbook, and the IMAP setup path. |
| A small team with a person responsible for mail | Who handles DNS, certificates, backups, updates, and account access? How can we try a migration with one mailbox? | A clear operator checklist and the release preview's import and export paths. Bring-your-own-domain hosted service and paid seats are planned. |
| Someone who wants an address without running a server | Is signup open, which addresses can I create, and what are the limits? | The configured domain, storage, and daily recipient cap wherever free signup is enabled. |

These audiences and objections are working assumptions drawn from the issue brief and product, pending customer research. Use words a person can check in the app, such as draft, Outbox, recipient limit, and DNS. Use screenshots with synthetic mail as product evidence.

## Switching and operating Mail

- Keep existing mail and credentials available while testing. Start with a disposable address, verify a send and a receive, then plan the MX change and restore test.
- Self-hosting gives the operator control over server access and backup locations. The same operator owns DNS, TLS, delivery, monitoring, updates, and recovery.
- Hosted signup needs a recovery email the reader already controls. Public signup is gated by deployment configuration. The plans and signup pages use the same quota formatter and configured service domain as provisioning.
- The release preview can copy mail over IMAP and export mailbox data. The operator owns the export and should store it in a private location. Hosted self-service export and deletion remain part of the hosted operations work. [Hosted operations issue](https://github.com/mail-os/mail/issues/64)

## Claim inventory

The local installation guide pins `@stacksjs/mail@0.3.26`. The preview feature checks below refer to `09679b7`. The screenshots refreshed for the launch handoff use `7ac3098`. Recheck the relevant evidence when either version changes. [Release handoff](release-handoff.md)

| Public wording or offer | Status and proof |
| --- | --- |
| Run Mail on your server with your own domain. Read mail in a browser or an IMAP client. | Published. The pinned binary smoke test creates a mailbox and verifies sign-in, local send, Inbox, and Sent. The native webmail guide describes the same Maildir used by SMTP and IMAP. [Published webmail guide](https://github.com/mail-os/mail/blob/v0.3.26/WEBMAIL.md#native-webmail) |
| Resume saved drafts with recipients and attachments, search across folders, and use Undo Send while a message waits in Outbox. | Published. These are documented in the published mailbox experience. Undo is available before dispatch begins. [Published mailbox experience](https://github.com/mail-os/mail/blob/v0.3.26/WEBMAIL.md#mailbox-experience) |
| Read a formatted message as plain text. | Published. The webmail reader offers the HTML/plain-text control. [Published reader template](https://github.com/mail-os/mail/blob/v0.3.26/packages/webmail/pages/index.stx) |
| Calendar day, week, month, and agenda views, ICS import preview, and download of owned calendars. | Release preview. The native DAV fixture checks import and owned exports, and browser journeys cover Calendar. The launch handoff records the Inbox and Calendar screenshots and their candidate revision. [Candidate webmail guide](https://github.com/mail-os/mail/blob/09679b7c57e3c479b0ada10044037c6f20d97e31/WEBMAIL.md) · [Native DAV test](https://github.com/mail-os/mail/blob/09679b7c57e3c479b0ada10044037c6f20d97e31/scripts/test-dav-https.py) · [Screenshot evidence](release-handoff.md#screenshots-and-setup) |
| One personal address on the configured Mail domain and the displayed storage and daily sending limits. | Gated hosted rollout. Stacks displays values from `app/Signup/config.ts`. The native daemon verifies the same byte and recipient allowances. Checkout and bringing a custom domain belong to the paid plan. [Signup verification](https://github.com/mail-os/mail/issues/57#issuecomment-7071200901) · [Hosted limits](https://github.com/mail-os/mail/issues/61) |
| Preview and resume an IMAP transfer. Export Maildir messages, ICS calendars, and vCards as an operator. | Release preview. Native fixtures verify transfer and restart. The export includes owned calendars and address books and follows the limits documented for the candidate. [Candidate import and export guide](https://github.com/mail-os/mail/blob/09679b7c57e3c479b0ada10044037c6f20d97e31/WEBMAIL.md#portable-mailbox-export) · [Import issue](https://github.com/mail-os/mail/issues/53) · [Export issue](https://github.com/mail-os/mail/issues/54) |
| Publish DNS records, test delivery, and set up backups before moving your live address. | Self-host operator steps. [Published deployment guide](https://github.com/mail-os/mail/blob/v0.3.26/docs/DEPLOYMENT.md) · [Published operator runbook](https://github.com/mail-os/mail/blob/v0.3.26/docs/DEPLOYMENT_RUNBOOK.md) |

Paid hosting, a general hosted launch date, and hosted service guarantees stay out of public offer copy until there is deployment and operational evidence. [Paid hosting](https://github.com/mail-os/mail/issues/62) · [Launch issue](https://github.com/mail-os/mail/issues/85)

## Changelog

- v1 (2026-11-22) records the audience, offer boundaries, and proof for the homepage, hosting comparison, and self-hosting guide.
