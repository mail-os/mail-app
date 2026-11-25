import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { encryptValue, generateKeypair } from '@stacksjs/env'

const script = fileURLToPath(new URL('../../scripts/deploy-target.ts', import.meta.url))
const cloud = fileURLToPath(new URL('../../config/cloud.ts', import.meta.url))
const commit = 'a'.repeat(40)

function withDeploymentFixture(run: (directory: string, key: string) => void) {
  const directory = mkdtempSync(join(tmpdir(), 'mail-app-deploy-'))
  try {
    const keypair = generateKeypair()
    const applicationKey = encryptValue('base64:synthetic-staging-test-key', keypair.publicKey)
    writeFileSync(join(directory, '.env.staging'), `APP_ENV=staging
APP_KEY="${applicationKey}"
STAGING_APP_DOMAIN=app.staging.example.test
APP_URL=https://app.staging.example.test
`)
    writeFileSync(join(directory, 'git'), `#!/bin/sh\nprintf '%s\\n' '${commit}'\n`, { mode: 0o700 })
    writeFileSync(join(directory, 'buddy'), `#!/bin/sh
set -eu
test "$APP_ENV" = staging
test "$DOTENV_PRIVATE_KEY_STAGING" = "$TEST_STAGING_KEY"
test -z "${'$'}{DOTENV_PRIVATE_KEY_PRODUCTION:-}"
test -z "${'$'}{DEPLOY_DOTENV_KEY:-}"
printf '%s\\n' "$GITHUB_SHA" "$*"
`, { mode: 0o700 })
    run(directory, keypair.privateKey)
  }
  finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

function runTarget(directory: string, key: string, action: string, expectedSha = commit) {
  return Bun.spawnSync([process.execPath, script, action], {
    cwd: directory,
    env: {
      PATH: `${directory}:${process.env.PATH}`,
      DEPLOY_ENVIRONMENT: 'staging',
      DEPLOY_DOTENV_KEY: key,
      TEST_STAGING_KEY: key,
      DOTENV_PRIVATE_KEY_PRODUCTION: 'production-sentinel',
      EXPECTED_DEPLOY_SHA: expectedSha,
      GITHUB_OUTPUT: join(directory, 'deploy-output'),
      GITHUB_SHA: 'stale-workflow-run',
    },
  })
}

test('staging deploy and rollback share the checked-out release and staging key', () => {
  withDeploymentFixture((directory, key) => {
    const deploy = runTarget(directory, key, 'deploy')
    expect(deploy.exitCode).toBe(0)
    expect(deploy.stdout.toString().trim()).toBe(`${commit}\ndeploy staging --yes --env-file .env.staging`)
    expect(readFileSync(join(directory, 'deploy-output'), 'utf8')).toBe('url=https://app.staging.example.test\n')

    const rollback = runTarget(directory, key, 'rollback')
    expect(rollback.exitCode).toBe(0)
    expect(rollback.stdout.toString().trim()).toBe(`${commit}\ndeploy:rollback --env staging --all --only-if-live ${commit}`)
    expect(readFileSync(join(directory, 'deploy-output'), 'utf8')).toBe('url=https://app.staging.example.test\n')
  })
})

test('staging refuses an unrelated dotenv key or mismatched checkout before running Buddy', () => {
  withDeploymentFixture((directory, key) => {
    const wrongKey = runTarget(directory, generateKeypair().privateKey, 'deploy')
    expect(wrongKey.exitCode).not.toBe(0)
    expect(wrongKey.stdout.toString()).toBe('')
    expect(wrongKey.stderr.toString()).toContain('Cannot decrypt or parse .env.staging')

    const wrongRevision = runTarget(directory, key, 'rollback', 'b'.repeat(40))
    expect(wrongRevision.exitCode).not.toBe(0)
    expect(wrongRevision.stdout.toString()).toBe('')
    expect(wrongRevision.stderr.toString()).toContain('Deployment checkout does not match')

    renameSync(join(directory, '.env.staging'), join(directory, '.env.production'))
    const missingFile = runTarget(directory, key, 'deploy')
    expect(missingFile.exitCode).not.toBe(0)
    expect(missingFile.stdout.toString()).toBe('')
    expect(missingFile.stderr.toString()).toContain('The staging deployment requires .env.staging')
  })
})

test('hosted reconciliation has one managed scheduler when either hosted flow is enabled', () => {
  const scenarios = [
    { signup: 'true', billing: 'false', owners: ['main'] },
    { signup: 'false', billing: 'true', owners: ['main'] },
    { signup: 'false', billing: 'false', owners: [] },
  ]
  for (const { signup, billing, owners } of scenarios) {
    const result = Bun.spawnSync([process.execPath, '--no-env-file', '-e', `
      import { tsCloud } from ${JSON.stringify(cloud)};
      const owners = Object.entries(tsCloud.sites).filter(([, site]) => site.scheduler === true);
      console.log(JSON.stringify(owners.map(([name]) => name)));
    `], {
      env: {
        PATH: process.env.PATH,
        APP_ENV: 'staging',
        MAIL_FREE_SIGNUP_ENABLED: signup,
        MAIL_HOSTED_BILLING_ENABLED: billing,
      },
    })
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    expect(JSON.parse(result.stdout.toString())).toEqual(owners)
  }
})
