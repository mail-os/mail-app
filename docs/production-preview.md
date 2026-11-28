# Production Mail product preview

A push to `main` runs CI. Use the receipt tool below for the internal product
preview. For a hosted production deployment, select **Deploy**, **main**,
and **production** after the release gates pass. The workflow checks for
successful main CI on the selected commit before reading deployment
credentials. [Hosted launch gates](https://github.com/mail-os/mail/issues/85)

The preview on `mail.stacksjs.com/product` runs from `/var/lib/stacks-deployments/mail-app-production/current`. Its web unit serves Product, Plans, Self-host and Help. Native webmail, the gateway and the separate product API keep their existing units. The public hosted signup and billing routes return 404.

## Prepare an attempt

Use the full candidate commit from passing app CI. Build the archive from that commit with `git archive --format=tar.gz`. The deployment worker verifies the archive SHA-256 and the Git revision recorded in the archive. Upload it to a private directory on the preview deployment volume. Run the commands from the approved checkout of the two deployment scripts on the production preview host as root.

Read the selected revision from the current symlink and its archive digest from `.archive.sha256`. Keep the attempt UUID, both revisions and both digests in the operator record.

```bash
base=/var/lib/stacks-deployments/mail-app-production
"$base/bin/bun" --no-env-file /path/to/production-preview-release.ts start \
  ATTEMPT_UUID CANDIDATE_COMMIT CANDIDATE_ARCHIVE_SHA256 \
  INCUMBENT_COMMIT INCUMBENT_ARCHIVE_SHA256 /private/path/preview.tar.gz
```

The command retains the archive and queues a systemd worker. Repeating the same request returns its existing receipt. Resolve a pending attempt before starting one for another release. The worker checks the pinned Bun version, frozen dependencies and stable Mail SDK. It checks that Product, Plans, Self-host and Help each declare their expected public canonical URL in the document head, first on the loopback listener and again through the HTTPS gateway after the switch. The direct homepage at `/` declares the public `/product` canonical URL. The receipt records the routes checked after activation or rollback.

## Read the result after a disconnect

```bash
"$base/bin/bun" --no-env-file /path/to/production-preview-release.ts status ATTEMPT_UUID
```

The status reads the server receipt and compares its two revisions and digests with the selected release. For a successful current deployment, expect `state: active` and `currentMatches: candidate`. A historical successful attempt may now show `currentMatches: other` after a later release. Keep the previous release directory for rollback.

When a check fails, inspect `receipt.candidateFailure` for the check name and public route, if available. `receipt.rollbackFailure` records an independent failure to restore or verify the retained release. Older receipts can omit these fields.

If status reports `running`, observe the same attempt. If it reports `recovery_required`, run `recover ATTEMPT_UUID` with the same script. Recovery verifies the current selection and settles the interrupted record. It retains a verified candidate, restores the incumbent when the candidate fails its checks, or records a failure before the switch. If the current release matches neither recorded revision and digest, inspect the later release before making another change.

The worker logs are available with `journalctl -u mail-app-production-preview-ATTEMPT_UUID.service`. Receipts and the submitted archives are stored under the private `attempts/` directory on the production preview deployment volume.
