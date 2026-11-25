import { createHash } from 'node:crypto'
import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const stagingSdk = '0.3.27-staging.1'
const stagingOrigin = 'https://app.mail-qa.stacksjs.com'
const stagingProvisioning = 'http://127.0.0.1:18099'
const releaseFile = 'mail-app-staging-release.json'
const revisionPattern = /^[a-f0-9]{40}$/
const digestPattern = /^[a-f0-9]{64}$/
const stageAppServices = ['mail-app-staging-api.service', 'mail-app-staging-web.service']
const stageScheduler = 'mail-app-staging-scheduler.service'
const stageTunnel = 'mail-app-staging-provisioning.service'
const stageEnvFiles = ['/etc/mail-app-staging/environment', '/etc/mail-app-staging/60-stripe-sandbox.env']
const stageUser = 'mail-app-staging'
const stageRoot = '/opt/mail-app-staging'
const stageCurrent = join(stageRoot, 'current')
const stageReleases = join(stageRoot, 'releases')
const stageEnv = { PATH: '/usr/local/bin:/usr/sbin:/usr/bin:/bin' }

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function run(args: string[], cwd: string, env: Record<string, string | undefined>): string {
  const result = Bun.spawnSync(args, { cwd, env })
  if (result.exitCode !== 0)
    throw new Error(`${args[0]} failed: ${result.stderr.toString().trim()}`)
  return result.stdout.toString()
}

function packageRelease(revision: string, output: string): void {
  if (!revisionPattern.test(revision))
    throw new Error('Supply a full 40-character app commit SHA.')
  const destination = resolve(output)
  if (existsSync(destination))
    throw new Error('The destination archive already exists.')

  const gitEnv = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
  const app = process.cwd()
  if (run(['git', 'rev-parse', '--verify', `${revision}^{commit}`], app, gitEnv).trim() !== revision)
    throw new Error('The selected revision must be an app commit.')
  const entries = run(['git', 'ls-tree', '-r', '-z', revision], app, gitEnv).split('\0').filter(Boolean)
  for (const entry of entries) {
    const separator = entry.indexOf('\t')
    const name = entry.slice(separator + 1)
    const mode = entry.slice(0, 6)
    if ((mode !== '100644' && mode !== '100755') || (basename(name).startsWith('.env') && basename(name) !== '.env.example'))
      throw new Error('The release commit contains a non-regular file or a runtime dotenv file.')
  }

  const directory = mkdtempSync(join(tmpdir(), 'mail-shared-staging-'))
  try {
    const source = join(directory, 'source')
    const input = join(directory, 'source.tar')
    const archive = join(directory, 'candidate.tar.gz')
    const index = join(directory, 'index.git')
    mkdirSync(source)
    run(['git', 'archive', '--format=tar', `--output=${input}`, revision], app, gitEnv)
    run(['tar', '-xf', input], source, gitEnv)
    if (!existsSync(join(source, 'app/Provisioning/client.ts')))
      throw new Error('The selected app commit does not contain hosted provisioning.')

    const packagePath = join(source, 'package.json')
    const appPackage = JSON.parse(readFileSync(packagePath, 'utf8'))
    if (appPackage.engines?.bun !== Bun.version)
      throw new Error('Run the release tool with the Bun version pinned by the selected app commit.')
    const dependency = appPackage.dependencies?.['@stacksjs/mail']
    if (typeof dependency !== 'string' || !/^\d+\.\d+\.\d+$/.test(dependency))
      throw new Error('The app commit must pin an exact stable Mail SDK.')

    run(['bun', '--no-env-file', 'add', '--exact', '--lockfile-only', `@stacksjs/mail@${stagingSdk}`], source, {
      PATH: process.env.PATH,
      BUN_INSTALL_CACHE_DIR: join(directory, 'cache'),
    })
    const stagedPackage = JSON.parse(readFileSync(packagePath, 'utf8'))
    if (stagedPackage.dependencies?.['@stacksjs/mail'] !== stagingSdk)
      throw new Error('The staging SDK was not pinned exactly.')

    const release = {
      schema: 1,
      revision,
      platform: 'linux-x64',
      bun: Bun.version,
      sdk: stagingSdk,
      lockSha256: sha256(join(source, 'bun.lock')),
    }
    writeFileSync(join(source, releaseFile), `${JSON.stringify(release, null, 2)}\n`, { flag: 'wx' })

    // Archive an isolated Git tree so ordering, file modes and timestamps are reproducible.
    const commitTime = run(['git', 'show', '-s', '--format=%cI', revision], app, gitEnv).trim()
    run(['git', 'init', '--bare', '--quiet', index], directory, gitEnv)
    const git = ['git', `--git-dir=${index}`, `--work-tree=${source}`, '-c', 'core.autocrlf=false']
    run([...git, 'add', '--force', '--all'], source, gitEnv)
    const tree = run([...git, 'write-tree'], source, gitEnv).trim()
    run([...git, 'archive', '--format=tar.gz', `--mtime=${commitTime}`, `--output=${archive}`, tree], source, gitEnv)
    copyFileSync(archive, destination, constants.COPYFILE_EXCL)
    console.log(JSON.stringify({ ...release, archiveSha256: sha256(destination) }))
  }
  finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

async function checkRuntime(revision: string): Promise<void> {
  if (!revisionPattern.test(revision))
    throw new Error('Supply the expected full app commit SHA.')
  if (process.platform !== 'linux' || process.arch !== 'x64' || process.env.APP_ENV !== 'staging'
    || process.env.APP_URL !== stagingOrigin || process.env.MAIL_PROVISIONING_URL !== stagingProvisioning
    || process.env.MAIL_PROVISIONING_SDK_CANDIDATE
    || (process.env.STRIPE_SECRET_KEY && !process.env.STRIPE_SECRET_KEY.startsWith('sk_test_')))
    throw new Error('The release needs the shared staging platform, origin, loopback provisioning and sandbox billing.')

  const release = JSON.parse(readFileSync(releaseFile, 'utf8'))
  const manifest = JSON.parse(readFileSync('package.json', 'utf8'))
  const installed = JSON.parse(readFileSync('node_modules/@stacksjs/mail/package.json', 'utf8'))
  if (release.schema !== 1 || release.revision !== revision || release.platform !== 'linux-x64'
    || release.sdk !== stagingSdk || release.bun !== Bun.version
    || release.lockSha256 !== sha256('bun.lock') || manifest.dependencies?.['@stacksjs/mail'] !== stagingSdk
    || installed.version !== stagingSdk)
    throw new Error('The running release files differ from the selected staging candidate.')

  const token = process.env.MAIL_PROVISIONING_TOKEN
  const domain = process.env.MAIL_FREE_SIGNUP_DOMAIN || process.env.MAIL_HOSTED_PAID_MAILBOX_DOMAIN
  if (!token || !/^[a-f0-9]{64}$/.test(token) || !domain)
    throw new Error('The protected staging runtime must configure its provisioning token and domain.')
  const { loadProvisioningClient } = await import('../app/Provisioning/client')
  try {
    await loadProvisioningClient({ baseUrl: stagingProvisioning, token, domain })
  }
  catch {
    throw new Error('The installed staging SDK could not verify the loopback provisioning listener.')
  }
  console.log(JSON.stringify({ revision, sdk: stagingSdk, provisioning: 'healthy' }))
}

function currentRelease(): string {
  if (process.platform !== 'linux' || process.arch !== 'x64' || process.getuid?.() !== 0)
    throw new Error('Run staging release operations as root on the shared Linux x64 host.')
  const current = readlinkSync(stageCurrent)
  if (!/^\/opt\/mail-app-staging\/releases\/[a-f0-9]{64}$/.test(current))
    throw new Error('The shared staging release symlink is unexpected.')
  for (const file of stageEnvFiles) {
    const stats = lstatSync(file)
    if (!stats.isFile() || stats.uid !== 0 || (stats.mode & 0o027) !== 0)
      throw new Error('Staging requires root-controlled runtime environment files.')
  }
  return current
}

function mainPid(service: string): string {
  run(['systemctl', 'is-active', '--quiet', service], '/', stageEnv)
  return run(['systemctl', 'show', service, '--property=MainPID', '--value'], '/', stageEnv).trim()
}

function releaseServices(): string[] {
  const scheduler = Bun.spawnSync(['systemctl', 'is-enabled', '--quiet', stageScheduler], { env: stageEnv })
  return scheduler.exitCode === 0 ? [...stageAppServices, stageScheduler] : stageAppServices
}

async function withCandidate(archive: string, revision: string, checksum: string, activate?: (candidate: string, current: string) => Promise<void>): Promise<void> {
  if (!revisionPattern.test(revision) || !digestPattern.test(checksum))
    throw new Error('Supply the full app commit SHA and archive SHA-256.')
  const current = currentRelease()
  const services = [...releaseServices(), stageTunnel]
  const before = services.map(mainPid)

  const scratch = mkdtempSync(join(stageReleases, '.preflight.'))
  try {
    const candidate = join(scratch, 'release')
    const verifiedArchive = join(scratch, 'candidate.tar.gz')
    copyFileSync(archive, verifiedArchive, constants.COPYFILE_EXCL)
    if (sha256(verifiedArchive) !== checksum)
      throw new Error('The received archive SHA-256 differs from the release record.')

    run(['chgrp', stageUser, scratch, verifiedArchive], '/', stageEnv)
    chmodSync(scratch, 0o750)
    chmodSync(verifiedArchive, 0o640)
    mkdirSync(candidate)
    run(['chown', `${stageUser}:${stageUser}`, candidate], '/', stageEnv)
    const asStageUser = ['runuser', '-u', stageUser, '--']
    run([...asStageUser, 'tar', '-xzf', verifiedArchive, '--no-same-owner', '--no-same-permissions'], candidate, stageEnv)
    const release = JSON.parse(readFileSync(join(candidate, releaseFile), 'utf8'))
    if (release.revision !== revision || release.lockSha256 !== sha256(join(candidate, 'bun.lock')))
      throw new Error('The archive revision or lockfile differs from the release record.')

    run([...asStageUser, '/usr/local/bin/bun', '--no-env-file', 'install', '--frozen-lockfile'], candidate, stageEnv)
    const report = run(['systemd-run', '--quiet', '--wait', '--collect', '--pipe',
      `--property=User=${stageUser}`, `--property=Group=${stageUser}`, `--property=WorkingDirectory=${candidate}`,
      ...stageEnvFiles.map(file => `--property=EnvironmentFile=${file}`),
      '/usr/local/bin/bun', '--no-env-file', 'run', 'scripts/shared-staging-release.ts', 'check-runtime', revision], '/', stageEnv)
    if (readlinkSync(stageCurrent) !== current || services.map(mainPid).some((pid, index) => pid !== before[index]))
      throw new Error('The staging release or a service changed during preflight.')
    console.log(report.trim())
    await activate?.(candidate, current)
  }
  finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

/** Replace the release link atomically and restore the incumbent if refresh fails. */
export async function switchRelease(current: string, target: string, refresh: (release: string) => Promise<void>): Promise<void> {
  const previous = readlinkSync(current)
  const scratch = mkdtempSync(join(dirname(current), '.release-link.'))
  const pending = join(scratch, 'current')
  function select(path: string): void {
    symlinkSync(path, pending)
    renameSync(pending, current)
  }
  try {
    select(target)
    try {
      await refresh(target)
    }
    catch (failure) {
      try {
        select(previous)
        await refresh(previous)
      }
      catch (restoreFailure) {
        throw new AggregateError([failure, restoreFailure], 'Release health failed and the incumbent could not be verified.')
      }
      throw new Error('Release health failed. The incumbent was restored and verified.', { cause: failure })
    }
  }
  finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

async function verifyRelease(release: string, services: string[]): Promise<void> {
  const request = ['curl', '--fail', '--silent', '--show-error', '--max-time', '3',
    '--resolve', 'app.mail-qa.stacksjs.com:443:127.0.0.1']
  for (let attempt = 0; attempt < 15; attempt++) {
    try {
      const selected = services.map(mainPid).every(pid => readlinkSync(`/proc/${pid}/cwd`) === release)
      if (selected && run([...request, `${stagingOrigin}/api/hello`], '/', stageEnv).trim() === 'hello world') {
        run([...request, '--head', stagingOrigin], '/', stageEnv)
        return
      }
    }
    catch {
      // systemd may have started the new processes before either listener is ready.
    }
    await Bun.sleep(1_000)
  }
  throw new Error('The staging processes or HTTPS routes did not pass their release checks.')
}

async function transition(current: string, target: string): Promise<void> {
  if (readlinkSync(stageCurrent) !== current)
    throw new Error('The active release changed before the switch.')
  if (!lstatSync(target).isDirectory())
    throw new Error('The target release must be an installed staging directory.')
  const services = releaseServices()
  if (current === target) {
    await verifyRelease(current, services)
    console.log(JSON.stringify({ active: basename(current), changed: false }))
    return
  }
  const tunnel = mainPid(stageTunnel)
  // Report both digests before the switch so the operator can recover an interrupted command.
  console.log(JSON.stringify({ previous: basename(current), target: basename(target) }))
  await switchRelease(stageCurrent, target, async (selected) => {
    run(['systemctl', 'restart', ...services], '/', stageEnv)
    await verifyRelease(selected, services)
    if (mainPid(stageTunnel) !== tunnel)
      throw new Error('The staging provisioning tunnel changed during the switch.')
  })
  console.log(JSON.stringify({ active: basename(target), previous: basename(current), changed: true }))
}

function locked(args: string[]): void {
  currentRelease()
  const result = Bun.spawnSync(['flock', '--exclusive', '--nonblock', join(stageRoot, '.release.lock'),
    process.execPath, '--no-env-file', fileURLToPath(import.meta.url), ...args], {
    cwd: '/',
    env: { ...stageEnv, MAIL_APP_STAGE_RELEASE_LOCK: 'held' },
    stdout: 'inherit',
    stderr: 'inherit',
  })
  if (result.exitCode !== 0)
    throw new Error('The staging release command failed or another release holds the lock.')
}

if (import.meta.main) {
  const [operation, first, second, third, ...extra] = process.argv.slice(2)
  if (operation === 'package' && first && second && !third)
    packageRelease(first, second)
  else if (operation === 'preflight' && first && second && third && !extra.length)
    await withCandidate(first, second, third)
  else if (operation === 'activate' && first && second && third && !extra.length)
    locked(['activate-locked', resolve(first), second, third])
  else if (operation === 'rollback' && first && second && !third && digestPattern.test(first) && digestPattern.test(second))
    locked(['rollback-locked', first, second])
  else if (operation === 'activate-locked' && first && second && third && !extra.length && process.env.MAIL_APP_STAGE_RELEASE_LOCK === 'held') {
    await withCandidate(first, second, third, async (candidate, current) => {
      const target = join(stageReleases, third)
      if (!existsSync(target))
        renameSync(candidate, target)
      else if (target !== current)
        throw new Error('That digest is already installed. Use rollback to select the retained release.')
      await transition(current, target)
    })
  }
  else if (operation === 'rollback-locked' && first && second && !third && digestPattern.test(first) && digestPattern.test(second)
    && process.env.MAIL_APP_STAGE_RELEASE_LOCK === 'held') {
    const current = currentRelease()
    if (basename(current) !== first)
      throw new Error('The active digest differs from the rollback request.')
    await transition(current, join(stageReleases, second))
  }
  else if (operation === 'check-runtime' && first && !second)
    await checkRuntime(first)
  else
    throw new Error('Use package <commit> <archive>, preflight or activate <archive> <commit> <sha256>, or rollback <active-sha256> <retained-sha256>.')
}
