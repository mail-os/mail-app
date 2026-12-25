# Mail App Changelog

## v0.1.0

## ✨ Features

- **desktop**: add native Craft AppKit app with Rex themes and toolbar ([b6c7038](https://github.com/mail-os/mail-app/commit/b6c7038)) _(by Chris)_
- **ui**: add Rex 41-theme studio, STX components, and workspace shell ([86a746c](https://github.com/mail-os/mail-app/commit/86a746c)) _(by Chris)_
- match the inline Mail support form to Mail ([1d9252d](https://github.com/mail-os/mail-app/commit/1d9252d)) _(by Chris)_
- connect private hosted Mail support to HQ Support ([3ffb395](https://github.com/mail-os/mail-app/commit/3ffb395)) _(by Chris)_
- verify hosted mailbox erasure billing evidence ([2897af7](https://github.com/mail-os/mail-app/commit/2897af7)) _(by Chris)_
- record durable production preview deployment receipts ([2da66cf](https://github.com/mail-os/mail-app/commit/2da66cf)) _(by Chris)_
- let billing operators approve a reduced mailbox roster ([a59c460](https://github.com/mail-os/mail-app/commit/a59c460)) _(by Chris)_
- check hosted authority and Stripe before reopening staging ([5063b3b](https://github.com/mail-os/mail-app/commit/5063b3b)) _(by Chris)_
- check later mailbox and domain authority after restore ([690c098](https://github.com/mail-os/mail-app/commit/690c098)) _(by Chris)_
- check Stripe state before reopening hosted billing ([fd64bb7](https://github.com/mail-os/mail-app/commit/fd64bb7)) _(by Chris)_
- capture and verify paired hosted checkpoints ([68d6058](https://github.com/mail-os/mail-app/commit/68d6058)) _(by Chris)_
- compare hosted recovery ledgers offline ([9e5918c](https://github.com/mail-os/mail-app/commit/9e5918c)) _(by Chris)_
- configure hosted Mail support and policy links ([641c447](https://github.com/mail-os/mail-app/commit/641c447)) _(by Chris)_
- support audited sandbox Stripe dispute decisions ([4cba80b](https://github.com/mail-os/mail-app/commit/4cba80b)) _(by Chris)_ ([mail-os/mail#172](https://github.com/mail-os/mail/issues/172))
- add sandbox billing operator refunds and dispute inspection ([1f105c9](https://github.com/mail-os/mail-app/commit/1f105c9)) _(by Chris)_ ([mail-os/mail#172](https://github.com/mail-os/mail/issues/172))
- share hosted Mail plan allowances ([3fd6612](https://github.com/mail-os/mail-app/commit/3fd6612)) _(by Chris)_
- add hosted Mail signup, billing, and operations ([fef11b0](https://github.com/mail-os/mail-app/commit/fef11b0)) _(by Chris)_
- build Mail product preview and SDK smoke test ([adb2fe8](https://github.com/mail-os/mail-app/commit/adb2fe8)) _(by Chris Breuer)_

## 🐛 Bug Fixes

- **ui**: emit official --stx-* theme role tokens for WCAG AA dark auth pages ([27a54fb](https://github.com/mail-os/mail-app/commit/27a54fb)) _(by Chris)_
- **ui**: use data-stx-color-mode for STX colorMode boot while data-theme stays explicit-only ([8b1507b](https://github.com/mail-os/mail-app/commit/8b1507b)) _(by Chris)_
- **ui**: keep auto appearance pure CSS to eliminate matchMedia switch race ([fb3e021](https://github.com/mail-os/mail-app/commit/fb3e021)) _(by Chris)_
- **ui**: wire --stx-auth theme tokens and keep auth submit paint instant ([aea8f2f](https://github.com/mail-os/mail-app/commit/aea8f2f)) _(by Chris)_
- **ui**: keep solid Mail primary button styling over Stacks 0.76 AuthCard defaults ([557c01f](https://github.com/mail-os/mail-app/commit/557c01f)) _(by Chris)_
- **ui**: mark appearance route noindex and keep workspace sidebar landmark clean ([a56756a](https://github.com/mail-os/mail-app/commit/a56756a)) _(by Chris)_
- keep Mail guest support neutral on hover (#59) ([4f1a5fb](https://github.com/mail-os/mail-app/commit/4f1a5fb)) _(by Chris)_ ([#59](https://github.com/mail-os/mail-app/issues/59))
- respect system appearance on Mail authentication pages ([60d4f67](https://github.com/mail-os/mail-app/commit/60d4f67)) _(by Chris)_
- retry the isolated Mail preview listener once ([c8beb39](https://github.com/mail-os/mail-app/commit/c8beb39)) _(by Chris)_
- verify the full Mail stx build with portrait assets ([fa41c67](https://github.com/mail-os/mail-app/commit/fa41c67)) _(by Chris)_
- declare Mail navigation and document ownership in stx ([ffc8cbf](https://github.com/mail-os/mail-app/commit/ffc8cbf)) _(by Chris)_
- give the isolated Mail preview listener time to start ([f23f5b1](https://github.com/mail-os/mail-app/commit/f23f5b1)) _(by Chris)_
- retain Mail preview failure details and allow dependency copy time ([c94540d](https://github.com/mail-os/mail-app/commit/c94540d)) _(by Chris)_
- sharpen Mail product screenshots on high-density phones ([e61d149](https://github.com/mail-os/mail-app/commit/e61d149)) _(by Chris)_
- report Mail activation source availability ([6bbe874](https://github.com/mail-os/mail-app/commit/6bbe874)) _(by Chris)_
- verify every Mail preview page identity ([7454c3a](https://github.com/mail-os/mail-app/commit/7454c3a)) _(by Chris)_
- align Mail support and Messenger control styling ([63cd2e2](https://github.com/mail-os/mail-app/commit/63cd2e2)) _(by Chris)_ ([#46](https://github.com/mail-os/mail-app/issues/46))
- show recoverable Mail account support errors ([4183604](https://github.com/mail-os/mail-app/commit/4183604)) _(by Chris)_ ([#42](https://github.com/mail-os/mail-app/issues/42))
- use the verified support SDK preview on Mail staging ([88c9a37](https://github.com/mail-os/mail-app/commit/88c9a37)) _(by Chris)_
- enable Mail sign-in for dedicated support intake ([e32dee8](https://github.com/mail-os/mail-app/commit/e32dee8)) _(by Chris)_
- load staging config for standalone Stripe evidence checks ([a5678dd](https://github.com/mail-os/mail-app/commit/a5678dd)) _(by Chris)_
- clarify hosted mailbox billing and domain setup ([5153473](https://github.com/mail-os/mail-app/commit/5153473)) _(by Chris)_
- typecheck hosted policy template context ([642b2a2](https://github.com/mail-os/mail-app/commit/642b2a2)) _(by Chris)_
- refine hosted signup notices and verify accessibility ([3001610](https://github.com/mail-os/mail-app/commit/3001610)) _(by Chris)_
- verify preview homepage at the direct app and gateway routes ([811b9a0](https://github.com/mail-os/mail-app/commit/811b9a0)) _(by Chris)_
- version cached Mail preview images by native release ([6ba9f6a](https://github.com/mail-os/mail-app/commit/6ba9f6a)) _(by Chris)_
- refresh Mail product screenshots for light and dark appearance ([bc8e393](https://github.com/mail-os/mail-app/commit/bc8e393)) _(by Chris)_
- retain keyboard focus through hosted signup ([33f7874](https://github.com/mail-os/mail-app/commit/33f7874)) _(by Chris)_
- honor system appearance on hosted Mail pages ([08bb59c](https://github.com/mail-os/mail-app/commit/08bb59c)) _(by Chris)_
- honor system appearance on hosted Mail pages ([279e26d](https://github.com/mail-os/mail-app/commit/279e26d)) _(by Chris)_
- clear seat reviews when hosted assignments fit paid capacity ([2c9ae72](https://github.com/mail-os/mail-app/commit/2c9ae72)) _(by Chris)_
- verify paid mailbox assignments before reusing them ([d589c09](https://github.com/mail-os/mail-app/commit/d589c09)) _(by Chris)_
- verify native mailbox state before confirming signup ([4b4054e](https://github.com/mail-os/mail-app/commit/4b4054e)) _(by Chris)_
- make the Mail self-host quick start portable ([49482ba](https://github.com/mail-os/mail-app/commit/49482ba)) _(by Chris)_
- make the Mail self-host quick start portable ([f261f6a](https://github.com/mail-os/mail-app/commit/f261f6a)) _(by Chris)_
- use accent borders on hosted Mail buttons ([fde5de5](https://github.com/mail-os/mail-app/commit/fde5de5)) _(by Chris)_
- use accent borders on hosted Mail buttons ([eaa0cc4](https://github.com/mail-os/mail-app/commit/eaa0cc4)) _(by Chris)_
- **billing**: use the published portal reconciliation fix ([7f0be28](https://github.com/mail-os/mail-app/commit/7f0be28)) _(by Chris)_
- preserve Help links to self-hosting sections ([e2d7953](https://github.com/mail-os/mail-app/commit/e2d7953)) _(by Chris)_
- preserve Help links to self-hosting sections ([d9bfbad](https://github.com/mail-os/mail-app/commit/d9bfbad)) _(by Chris)_
- **billing**: use the published Stacks checkout retry API ([34a5460](https://github.com/mail-os/mail-app/commit/34a5460)) _(by Chris)_
- show the Mail icon on product pages ([5936942](https://github.com/mail-os/mail-app/commit/5936942)) _(by Chris)_
- align the Mail product sitemap with its canonical homepage ([342b5d3](https://github.com/mail-os/mail-app/commit/342b5d3)) _(by Chris)_
- run one scheduler on shared Mail staging ([b6a9e6c](https://github.com/mail-os/mail-app/commit/b6a9e6c)) _(by Chris)_
- support a product entry beside production webmail ([eee80c1](https://github.com/mail-os/mail-app/commit/eee80c1)) _(by Chris)_
- use the pinned Bun for Mail releases ([aea0eac](https://github.com/mail-os/mail-app/commit/aea0eac)) _(by Chris)_

## 📝 Documentation

- distinguish page withdrawal from session revocation ([b48b64b](https://github.com/mail-os/mail-app/commit/b48b64b)) _(by Chris)_
- document shared staging support rollout and rollback ([6974c21](https://github.com/mail-os/mail-app/commit/6974c21)) _(by Chris)_
- link the Mail backup procedure and checkpoint race check ([59a84af](https://github.com/mail-os/mail-app/commit/59a84af)) _(by Chris)_
- record the staged paired recovery evidence ([f8892e9](https://github.com/mail-os/mail-app/commit/f8892e9)) _(by Chris)_
- specify the packaged Mail runtime requirements ([f54a053](https://github.com/mail-os/mail-app/commit/f54a053)) _(by Chris)_
- specify the packaged Mail runtime requirements ([57e2d95](https://github.com/mail-os/mail-app/commit/57e2d95)) _(by Chris)_

## ✅ Tests

- **e2e**: align login submit assertion with Stacks 0.76.8 accessible form ([3eed31c](https://github.com/mail-os/mail-app/commit/3eed31c)) _(by Chris)_
- scan Mail contrast after theme transitions settle ([746903a](https://github.com/mail-os/mail-app/commit/746903a)) _(by Chris)_
- accept stx attributes on signup links ([e41de5c](https://github.com/mail-os/mail-app/commit/e41de5c)) _(by Chris)_
- serve the staging browser fixture without development hot reload ([b264b88](https://github.com/mail-os/mail-app/commit/b264b88)) _(by Chris)_
- rehearse hosted signup after a checkpoint restore ([b78e263](https://github.com/mail-os/mail-app/commit/b78e263)) _(by Chris)_

## 💚 Continuous Integration

- **release**: provision Bun for logsmith and cache Craft toolchain ([ac701da](https://github.com/mail-os/mail-app/commit/ac701da)) _(by Chris)_
- **release**: power release, changelogs, and registry publish via Pantry ([ad8e060](https://github.com/mail-os/mail-app/commit/ad8e060)) _(by Chris)_

## 🔧 Chores

- **deps**: upgrade to Stacks 0.76.8 and refresh AI skills ([a79958f](https://github.com/mail-os/mail-app/commit/a79958f)) _(by Chris)_
- upgrade the HQ.support SDK (#57) ([eb92d77](https://github.com/mail-os/mail-app/commit/eb92d77)) _(by Chris)_ ([#57](https://github.com/mail-os/mail-app/issues/57))
- update the Mail support SDK to 0.75.711 ([9fa59cc](https://github.com/mail-os/mail-app/commit/9fa59cc)) _(by Chris)_
- qualify Mail support with the published SDK ([7681bd9](https://github.com/mail-os/mail-app/commit/7681bd9)) _(by Chris)_
- integrate Mail app releases with explicit deployment ([1ca288f](https://github.com/mail-os/mail-app/commit/1ca288f)) _(by Chris)_
- integrate hosted recovery and appearance for staging ([d615f49](https://github.com/mail-os/mail-app/commit/d615f49)) _(by Chris)_
- scaffold Mail App with buddy new ([6e0df76](https://github.com/mail-os/mail-app/commit/6e0df76)) _(by Chris)_

## 🎉 Miscellaneous

- Merge commit '95a25c350737c9453f0cf216e43292fcf0e4f213' into codex/mail-shared-stage-launch-assets ([9ec11b8](https://github.com/mail-os/mail-app/commit/9ec11b8)) _(by Chris)_
- Merge commit '308a6213ef948d3c73234195cd6a50b465ff0235' into codex/mail-product-hidpi ([95a25c3](https://github.com/mail-os/mail-app/commit/95a25c3)) _(by Chris)_
- Merge commit '7454c3aa4b09f52b6674353a0ef10e68ae6b81a2' into codex/mail-verify-activation-source-status ([308a621](https://github.com/mail-os/mail-app/commit/308a621)) _(by Chris)_

## Contributors

- _Chris_
- _Chris Breuer_
