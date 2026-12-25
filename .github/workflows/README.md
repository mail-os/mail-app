# GitHub Actions

This folder contains the following GitHub Actions:

- [CI][CI] - all CI jobs for the project:
  - lints the code and verifies built STX views (`buddy lint --stx`)
  - typechecks application TypeScript, STX views, and native Craft desktop screens (`desktop:check`)
  - runs the unit/feature test suite and pinned `@stacksjs/mail` engine check
  - runs hosted signup rehearsal and WCAG 2.2 AA browser checks across Chromium, Firefox, and WebKit
- [Release][Release] - on a `v*` tag, powered by Pantry (`pantry-pm/pantry/packages/action`):
  - verifies lint, typecheck, tests, and packages the verified source archive
  - builds the native macOS Craft AppKit app (`.dmg` + `.zip`), signs/notarizes when Apple credentials are configured, and publishes to the Pantry binary registry
  - creates the GitHub Release via Pantry with auto-generated logsmith release notes, attached `CHANGELOG-<tag>.md` and `CHANGELOG.md`, SHA-256 `checksums.txt`, and `release-manifest.json`
- [Labeler][Labeler] - labels pull requests from `.github/labeler.yml`
- [Deploy][Deploy] - deploys the selected commit to an explicitly selected environment (production requires a green main CI run)
- [Preview][Preview] - deploys pull requests to `pr-<number>.<preview domain>` with `buddy deploy:preview`

[CI]: ./ci.yml
[Release]: ./release.yml
[Labeler]: ./labeler.yml
[Deploy]: ./deploy.yml
[Preview]: ./preview.yml
