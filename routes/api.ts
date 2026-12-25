import { saveTheme } from '../app/Actions/SaveThemeAction'
import { checkCustomDomain, domainSetupStatus, releaseCustomDomain, startCustomDomain } from '../app/Billing/domain-handlers'
import { hostedDomainTeam } from '../app/Billing/domain-team-handlers'
import { domainRetirement } from '../app/Billing/domain-retirement-handlers'
import { domainTransfers, manageDomainTransfer } from '../app/Billing/domain-transfer-handlers'
import { acceptMailboxInvitation, manageMailboxInvitations, receivedMailboxInvitations } from '../app/Billing/mailbox-invitation-handlers'
import { billingStatus, openBillingPortal, openPaidWebmail, provisionPaidMailbox, startCheckout } from '../app/Billing/handlers'
import { approveSeatReview, decideBillingDispute, inspectBillingPayment, inspectSeatReview, refundBillingPayment } from '../app/Billing/operator-handlers'
import { reconcileStripeBilling } from '../app/Billing/webhook'
import { recordGuideOpen } from '../app/Measurement/guide'
import { hostedOperationsHealth } from '../app/Operations/health'
import { publicServiceStatus } from '../app/Operations/status'
import { finishFreeSignup, startFreeSignup } from '../app/Signup/handlers'
import { response, route } from '@stacksjs/router'

/**
 * This file is the entry point for your application's API routes.
 * The routes defined here are automatically registered. Last but
 * not least, you may also create any other `routes/*.ts` files.
 *
 * Every route in this file is mounted under `/api`. The prefix comes from
 * the `'api'` key in `app/Routes.ts` and lines up with the path the dev
 * proxy forwards (`/api/*`), so `route.get('/hello', ...)` below answers
 * `GET /api/hello`. Paths at the document root belong in a route file
 * whose registry entry sets `prefix: ''`.
 *
 * Framework routes (auth, dashboard, commerce, CMS, etc.) are loaded
 * automatically from storage/framework/defaults/routes/dashboard.ts.
 * You do NOT need to define them here — only add your own custom routes.
 *
 * @see https://docs.stacksjs.com/routing
 */

// Your custom routes go here. This one answers `GET /api/hello`:
route.get('/hello', () => response.text('hello world'))
route.get('/status', publicServiceStatus).rateLimit(60, 'minute')
route.post('/theme', saveTheme).parseBody(false).skipCsrf().rateLimit(30, 'minute')
route.get('/operations/health', hostedOperationsHealth).rateLimit(20, 'minute')
route.post('/operations/billing/payment', inspectBillingPayment).middleware('auth').middleware('verified').rateLimit(15, 'minute')
route.post('/operations/billing/refund', refundBillingPayment).middleware('auth').middleware('verified').rateLimit(10, 'minute')
route.post('/operations/billing/dispute', decideBillingDispute).middleware('auth').middleware('verified').rateLimit(10, 'minute')
route.post('/operations/billing/seat-review', inspectSeatReview).middleware('auth').middleware('verified').rateLimit(15, 'minute')
route.post('/operations/billing/seat-review/apply', approveSeatReview).middleware('auth').middleware('verified').rateLimit(10, 'minute')
route.post('/measurement/self-host-guide', recordGuideOpen).parseBody(false).skipCsrf().rateLimit(30, 'minute')
route.get('/signup', () => new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } }))
route.post('/signup', startFreeSignup).rateLimit(12, 'minute')
route.post('/signup/activate', finishFreeSignup).rateLimit(20, 'minute')
route.post('/billing/stripe-events', reconcileStripeBilling).parseBody(false).skipCsrf()
route.get('/billing', billingStatus).middleware('auth').middleware('verified')
route.post('/billing/mailboxes', provisionPaidMailbox).middleware('auth').middleware('verified').rateLimit(10, 'minute')
route.post('/billing/mailboxes/sign-in', openPaidWebmail).middleware('auth').middleware('verified').rateLimit(10, 'minute')
route.get('/billing/domains', domainSetupStatus).middleware('auth').middleware('verified')
route.post('/billing/domains', startCustomDomain).middleware('auth').middleware('verified').rateLimit(12, 'minute')
route.post('/billing/domains/check', checkCustomDomain).middleware('auth').middleware('verified').rateLimit(12, 'minute')
route.post('/billing/domains/release', releaseCustomDomain).middleware('auth').middleware('verified').rateLimit(12, 'minute')
route.get('/billing/domains/retirement', domainRetirement).middleware('auth').middleware('verified')
route.post('/billing/domains/retirement', domainRetirement).middleware('auth').middleware('verified').rateLimit(10, 'minute')
route.get('/billing/domains/transfer', domainTransfers).middleware('auth').middleware('verified')
route.post('/billing/domains/transfer', manageDomainTransfer).middleware('auth').middleware('verified').rateLimit(16, 'minute')
route.get('/billing/domains/team', hostedDomainTeam).middleware('auth').middleware('verified')
route.post('/billing/domains/team', hostedDomainTeam).middleware('auth').middleware('verified').rateLimit(10, 'minute')
route.get('/billing/domains/team/invitations', manageMailboxInvitations).middleware('auth').middleware('verified')
route.post('/billing/domains/team/invitations', manageMailboxInvitations).middleware('auth').middleware('verified').rateLimit(12, 'minute')
route.get('/billing/team-invitations', receivedMailboxInvitations).middleware('auth').middleware('verified')
route.post('/billing/team-invitations', acceptMailboxInvitation).middleware('auth').middleware('verified').rateLimit(10, 'minute')
route.post('/billing/checkout', startCheckout).middleware('auth').middleware('verified').rateLimit(10, 'minute')
route.post('/billing/portal', openBillingPortal).middleware('auth').middleware('verified').rateLimit(10, 'minute')

// `/coming-soon` is served as an STX view from
// `storage/framework/defaults/resources/views/coming-soon.stx`. The
// view auto-resolves through stx-serve, so no route registration is
// needed here. To activate the holding page across the whole app:
//
//   ./buddy coming-soon [--secret=my-magic-token]
//
// Launch the site with `./buddy launch`. Maintenance mode (503 page,
// distinct cookie + state file) is the separate `./buddy down` /
// `./buddy up` pair.
