# Launch activation

| Event | Observation | Counting unit |
| --- | --- | --- |
| `self_host_guide_opened` | The guide mounts and submits a same-origin request without cookies or a referrer. The endpoint honors DNT and Global Privacy Control. | One open per recorded mount, including reloads |
| `free_mailbox_activated` | The private Mail listener confirms a first accepted submission and a first filed incoming message for the provisioned mailbox. A self-send satisfies both. | One per free signup, on the UTC day of the later observation |
| `paid_checkout_verified` | Stripe reconciliation verifies the initial paid subscription invoice and reconciles valid capacity. Its stored Checkout attempt must match the Mail account. Current billing runs in Stripe test mode. | One per Mail billing account, on the day Mail verifies it |
| `domain_dns_ready` | One authenticated check finds the current ownership record, Mail MX, SPF, DKIM and DMARC. This measures observed DNS readiness. | One per ownership claim, on the day Mail verifies it |

The free mailbox scheduler polls up to 25 active signups every five minutes, waiting a day before checking an incomplete result again. A draft, an IMAP import, and an allowance rejection do not qualify. SMTP acceptance can precede external delivery. The timestamp is preserved if files later move or disappear. Native activity starts with the upgraded binary.

Set `MAIL_PRODUCT_METRICS_ORIGIN` to the app origin and `MAIL_PRODUCT_METRICS_DB` to a persistent SQLite file to collect guide opens. Use separate stores for preview and production. From the app directory, run `bun scripts/report-product-activation.ts 2026-11-01 2026-12-01` with the guide, signup, and billing database paths for one environment. The end date is exclusive. The report gives UTC daily counts, totals, and a `sources` status for each event.

| Source status | Meaning |
| --- | --- |
| `unconfigured` | The report has no database path for this event. |
| `missing_database` | The supplied path does not exist. |
| `missing_table` | The database opens, but its measurement table is absent. |
| `unreadable` | The path or query failed, or the returned observations contain an invalid UTC day, event, or count. Other sources are still reported. |
| `readable` | The measurement table was queried for this window. |

Use a zero from a `readable` source as zero stored observations for that window. Check that collection was enabled and that the database retains data for the full window before using the total as launch evidence. Treat the other states as missing evidence even though their totals remain zero for existing report consumers. Both billing events use the same source.

## Five first-click sessions

Use the release preview with five people who did not work on the product. Use the intended launch offer states in the preview. Show the homepage at the participant’s usual phone or desktop size. Start a fresh tab for each task and rotate task order across sessions.

1. You want an address for personal mail today. Where would you start?
2. Your studio wants to keep its existing domain and add a mailbox for each teammate. Where would you start?
3. You want to run Mail on your own server and test it before moving your domain. Where would you start?

Record the first link selected, the landing page, and whether the participant can explain who runs the server, whose domain the address uses, and how the paid team offer is charged. A participant passes if they find the intended setup path in all three tasks and distinguish all three offers. The launch gate is four of five people. Record repeated errors, revise the affected link or copy, and repeat the affected task with fresh participants. The product report is implementation evidence. Participant observations belong in issue #69.
