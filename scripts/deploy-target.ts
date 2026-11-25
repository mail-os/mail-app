import { appendFileSync, readFileSync } from 'node:fs'
import { parse, withholdEnv } from '@stacksjs/env'

const targets = ['production', 'staging', 'development'] as const
type Target = typeof targets[number]

const deploymentCredentials = ['HCLOUD_TOKEN', 'DEPLOY_SSH_KEY', 'PORKBUN_API_KEY', 'PORKBUN_SECRET_KEY', 'CLOUDFLARE_API_TOKEN']

function checkRuntimeEnv(target: Exclude<Target, 'production'>, source: string, privateKey: string): string {
  const { parsed, errors, skippedEncrypted } = parse(source, { privateKey })
  if (errors.length || skippedEncrypted.length)
    throw new Error(`Cannot decrypt or parse .env.${target} with the selected dotenv key`)
  if (parsed.APP_ENV !== target || !parsed.APP_KEY)
    throw new Error(`.env.${target} requires APP_ENV=${target} and its own APP_KEY`)

  const domainSetting = `${target.toUpperCase()}_APP_DOMAIN`
  const hostname = parsed[domainSetting]
  const labels = hostname?.split('.') ?? []
  const validHostname = labels.length >= 2 && labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  if (!hostname || hostname.length > 253 || !validHostname || parsed.APP_URL?.replace(/\/$/, '') !== `https://${hostname}`)
    throw new Error(`.env.${target} requires ${domainSetting} and a matching HTTPS APP_URL`)
  if (parsed.APP_DOMAIN && parsed.APP_DOMAIN.toLowerCase() === hostname)
    throw new Error(`${domainSetting} must use a separate hostname from APP_DOMAIN`)
  for (const key of Object.keys(parsed)) {
    const credentialName = key.replace(/_(STAGING|DEVELOPMENT|PRODUCTION)$/, '')
    if (parsed[key] && (deploymentCredentials.includes(credentialName) || key.startsWith('DOTENV_PRIVATE_KEY')))
      throw new Error(`Keep ${key} in the deployment environment, outside .env.${target}`)
  }
  return `https://${hostname}`
}

function targetCommand(target: Target, operation: 'deploy' | 'rollback', revision: string): string[] {
  if (operation === 'rollback')
    return ['deploy:rollback', '--env', target, '--all', '--only-if-live', revision]
  const args = ['deploy', target, '--yes']
  if (target !== 'production')
    args.push('--env-file', `.env.${target}`)
  return args
}

if (import.meta.main) {
  const operation = process.argv[2]
  if (operation !== 'check' && operation !== 'deploy' && operation !== 'rollback')
    throw new Error('Choose check, deploy, or rollback')
  const target = targets.find(name => name === process.env.DEPLOY_ENVIRONMENT)
  if (!target)
    throw new Error('Choose production, staging, or development')

  const privateKey = process.env.DEPLOY_DOTENV_KEY
  if (!privateKey)
    throw new Error(`The ${target} deployment requires its dotenv key`)

  let origin: string | undefined
  if (target !== 'production') {
    let source: string
    try {
      source = readFileSync(`.env.${target}`, 'utf8')
    }
    catch {
      throw new Error(`The ${target} deployment requires .env.${target}`)
    }
    origin = checkRuntimeEnv(target, source, privateKey)
  }

  if (operation !== 'check') {
    const git = Bun.spawnSync(['git', 'rev-parse', '--verify', 'HEAD'])
    const revision = git.stdout.toString().trim()
    if (git.exitCode !== 0 || revision !== process.env.EXPECTED_DEPLOY_SHA)
      throw new Error('Deployment checkout does not match the selected revision')

    const keyName = `DOTENV_PRIVATE_KEY_${target.toUpperCase()}`
    const otherKeys = ['DOTENV_PRIVATE_KEY', ...targets.map(name => `DOTENV_PRIVATE_KEY_${name.toUpperCase()}`)].filter(name => name !== keyName)
    const env = {
      ...process.env,
      ...withholdEnv(otherKeys),
      APP_ENV: target,
      GITHUB_SHA: revision,
      [keyName]: privateKey,
    }
    delete env.DEPLOY_DOTENV_KEY
    if (!env.HCLOUD_TOKEN) delete env.HCLOUD_TOKEN
    for (const key of otherKeys) delete env[key]

    const child = Bun.spawn(['./buddy', ...targetCommand(target, operation, revision)], {
      stdin: 'inherit',
      stdout: 'inherit',
      stderr: 'inherit',
      env,
    })
    const exitCode = await child.exited
    if (operation === 'deploy' && exitCode === 0 && origin && process.env.GITHUB_OUTPUT)
      appendFileSync(process.env.GITHUB_OUTPUT, `url=${origin}\n`)
    process.exit(exitCode)
  }
}
