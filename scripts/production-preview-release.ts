import { hostname } from 'node:os'
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PreviewRelease } from './preview-deployment-receipts'
import { attemptIdPattern, digestPattern, PreviewCheckError, PreviewDeployment, previewFileDigest, revisionPattern, syncPreviewDirectory } from './preview-deployment-receipts'

const base = '/var/lib/stacks-deployments/mail-app-production'
const volume = dirname(base)
const releases = join(base, 'releases')
const current = join(base, 'current')
const bun = join(base, 'bin/bun')
const lock = '/run/lock/mail-app-production-release.lock'
const entry = fileURLToPath(import.meta.url)
const web = 'mail-app-production-web.service'
const protectedUnits = ['mail-app-production-api.service', 'mail.service', 'rpx-gateway.service']
const host = 'mail.stacksjs.com'
const origin = 'https://' + host
const env = { PATH: '/usr/local/bin:/usr/sbin:/usr/bin:/bin' }
const publicHome = '/product'
const previewPages = ['/plans', '/self-host', '/help']
const otherPreviewRoutes = ['/login', '/healthz']
const noHostedRoutes = ['/signup', '/billing']
const flightPort = '18339'
const flightColdStartTimeout = 20_000
const flightReadyTimeout = 55_000
const flightRuntimeSeconds = 85

function command(args: string[], timeout = 12_000): string {
  const result = Bun.spawnSync(args, { env, stdout: 'pipe', stderr: 'pipe', timeout })
  if (!result.success)
    throw new Error(`${args[0]} did not finish successfully.`)
  return result.stdout.toString()
}

function releasePath(revision: string): string {
  if (!revisionPattern.test(revision))
    throw new Error('Supply a full preview release revision.')
  const directory = join(releases, revision)
  if (!lstatSync(directory).isDirectory())
    throw new Error('The preview target must be an installed release directory.')
  return directory
}

function archiveDigest(directory: string): string {
  const digest = readFileSync(join(directory, '.archive.sha256'), 'utf8').trim()
  if (!digestPattern.test(digest))
    throw new Error('The preview release has no valid archive digest.')
  return digest
}

function currentRelease(): PreviewRelease {
  const selected = readlinkSync(current)
  const revision = basename(selected)
  if (selected !== releasePath(revision))
    throw new Error('The selected preview release is outside its deployment directory.')
  return { revision, digest: archiveDigest(selected) }
}

function pid(unit: string): string {
  command(['systemctl', 'is-active', '--quiet', unit])
  const value = command(['systemctl', 'show', unit, '-p', 'MainPID', '--value']).trim()
  if (!/^\d+$/.test(value) || Number(value) < 2)
    throw new Error('A preview dependency has no active process.')
  return value
}

function workerUnit(id: string): string {
  if (!attemptIdPattern.test(id))
    throw new Error('Supply a preview attempt UUID.')
  return 'mail-app-production-preview-' + id + '.service'
}

function workerRunning(id: string): boolean {
  const worker = workerUnit(id)
  const state = command(['systemctl', 'show', worker, '-p', 'ActiveState', '--value']).trim()
  if (!['active', 'activating', 'deactivating', 'reloading', 'inactive', 'failed'].includes(state))
    throw new Error('Systemd did not report the preview worker state.')
  return !['inactive', 'failed'].includes(state)
}

function probe(route: string, want = '200'): string {
  let reply: string
  try {
    reply = command(['curl', '--silent', '--show-error', '--max-time', '5', '--write-out', '\n%{http_code}',
      '--resolve', `${host}:443:127.0.0.1`, origin + route])
  }
  catch {
    throw new PreviewCheckError('http_response', `The production preview route ${route} could not be read.`, route)
  }
  const boundary = reply.lastIndexOf('\n')
  if (reply.slice(boundary + 1) !== want)
    throw new PreviewCheckError('http_response', `The production preview route ${route} did not return HTTP ${want}.`, route)
  return reply.slice(0, boundary)
}

function probeFlight(route: string): string {
  try {
    return command(['curl', '--fail', '--silent', '--show-error', '--max-time', '3', `http://127.0.0.1:${flightPort}${route}`])
  }
  catch {
    throw new PreviewCheckError('http_response', `The preflight route ${route} could not be read.`, route)
  }
}

export async function confirmPreviewListener(wait: (timeoutMs: number) => Promise<boolean>, restart: () => void): Promise<void> {
  if (await wait(flightColdStartTimeout))
    return

  restart()
  if (!await wait(flightReadyTimeout - flightColdStartTimeout))
    throw new PreviewCheckError('runtime', 'The isolated preview listener did not become ready after restarting.', '/help')
}

export function checkPreviewPages(request: (route: string) => string, layer: 'direct' | 'gateway'): void {
  for (const path of [publicHome, ...previewPages]) {
    const route = layer === 'direct' && path === publicHome ? '/' : path
    let headCount = 0
    let bodyStarted = false
    const canonicals: Array<string | null> = []
    new HTMLRewriter()
      .on('body', { element() { bodyStarted = true } })
      .on('html > head', { element() { if (!bodyStarted) headCount++ } })
      .on('html > head > link[rel~=canonical i]', {
        element(link) { if (!bodyStarted) canonicals.push(link.getAttribute('href')) },
      })
      .transform(request(route))
    if (headCount !== 1 || canonicals.length !== 1 || canonicals[0] !== origin + path)
      throw new PreviewCheckError('page_canonical', `The preview page ${route} does not declare exactly one expected public canonical URL.`, route)
  }
}

function checkStylesheet(page: string, directory: string): void {
  if (new Bun.CryptoHasher('sha256').update(page).digest('hex') !== previewFileDigest(join(directory, 'public/assets/mail/site.css')))
    throw new Error('The preview is serving a different stylesheet.')
}

function checkNative(): void {
  if (JSON.parse(probe('/healthz')).status !== 'healthy')
    throw new Error('Native Mail did not report healthy.')
}

let before: string[] | undefined

async function prepare(candidate: PreviewRelease, archive: string, incumbent: PreviewRelease, id: string): Promise<void> {
  if (previewFileDigest(archive) !== candidate.digest)
    throw new Error('The retained preview archive does not match the receipt.')
  const prior = releasePath(incumbent.revision)
  const target = join(releases, candidate.revision)
  if (existsSync(target))
    throw new Error('The candidate release directory is already installed.')
  before = protectedUnits.map(pid)
  checkNative()
  if (command(['ss', '-H', '-ltn', 'sport', '=', ':' + flightPort]).trim())
    throw new Error('The preview preflight port is already in use.')

  const work = mkdtempSync(join(releases, '.preview-preflight-'))
  const directory = join(work, 'site')
  let service: string | undefined
  const startFlight = (attempt: number) => {
    if (command(['ss', '-H', '-ltn', 'sport', '=', ':' + flightPort]).trim())
      throw new Error('The preview preflight port is already in use.')
    service = `mail-app-preview-preflight-${id}-${attempt}.service`
    command(['systemd-run', '--quiet', '--collect', '--unit=' + service,
      '-p', 'User=mail-app-production', '-p', 'Group=mail-app-production', '-p', 'WorkingDirectory=' + directory,
      '-p', 'EnvironmentFile=/etc/mail-app-production/environment', '-p', 'RuntimeMaxSec=' + flightRuntimeSeconds,
      '-p', 'IPAddressDeny=any', '-p', 'IPAddressAllow=127.0.0.0/8 ::1/128',
      '/usr/bin/env', 'PORT=' + flightPort, bun, '--no-env-file', 'node_modules/@stacksjs/buddy/dist/serve-entry.js'])
  }
  const stopFlight = () => {
    if (service) command(['systemctl', 'stop', service])
    service = undefined
  }
  try {
    command(['mkdir', '-m', '0700', directory])
    // The upload is root-controlled. Reject archive entries that could
    // introduce credentials, dependencies, or paths outside the new release.
    command(['/usr/bin/python3', '-c', `
import pathlib, sys, tarfile
with tarfile.open(sys.argv[1], 'r:gz') as bundle:
  if bundle.pax_headers.get('comment') != sys.argv[3]:
    raise ValueError('Preview archive has a different Git revision')
  entries = bundle.getmembers()
  names = set()
  for member in entries:
    name = pathlib.PurePosixPath(member.name)
    if name.is_absolute() or '..' in name.parts or str(name) in names:
      raise ValueError('Invalid preview archive path')
    if not member.isfile() and not member.isdir():
      raise ValueError('Unexpected preview archive entry')
    if 'node_modules' in name.parts or name.name == '.archive.sha256' or (name.name.startswith('.env') and name.name != '.env.example'):
      raise ValueError('Preview archive contains runtime files')
    names.add(str(name))
  bundle.extractall(sys.argv[2], members=entries, filter='data')
`, archive, directory, candidate.revision], 35_000)
    const readPackage = (root: string) => JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    const manifest = readPackage(directory)
    const sdk = manifest.dependencies?.['@stacksjs/mail']
    const installed = JSON.parse(readFileSync(join(prior, 'node_modules/@stacksjs/mail/package.json'), 'utf8')).version
    if (typeof sdk !== 'string' || !/^\d+\.\d+\.\d+$/.test(sdk) || installed !== sdk
      || manifest.engines?.bun !== Bun.version
      || previewFileDigest(join(prior, 'package.json')) !== previewFileDigest(join(directory, 'package.json'))
      || previewFileDigest(join(prior, 'bun.lock')) !== previewFileDigest(join(directory, 'bun.lock')))
      throw new Error('The preview must use the incumbent frozen dependencies and stable Mail SDK.')
    try {
      command(['cp', '-a', '--reflink=auto', '--', join(prior, 'node_modules'), join(directory, 'node_modules')], 180_000)
    }
    catch {
      throw new PreviewCheckError('dependency_copy', 'The preview could not copy its frozen dependencies within the release window.')
    }
    writeFileSync(join(directory, '.archive.sha256'), candidate.digest + '\n', { flag: 'wx' })
    chmodSync(work, 0o711)
    command(['chown', '-hR', 'mail-app-production:mail-app-production', directory], 35_000)

    startFlight(1)
    await confirmPreviewListener(async (timeoutMs) => {
      const deadline = performance.now() + timeoutMs
      while (performance.now() < deadline) {
        try {
          if (probeFlight('/help')) return true
        }
        catch { /* Retry the loopback request until the deadline. */ }
        await Bun.sleep(800)
      }
      return false
    }, () => {
      // A fresh runtime may stall on its first boot. Retain only the isolated
      // release files and stop its first process before starting another.
      stopFlight()
      startFlight(2)
    })
    checkPreviewPages(probeFlight, 'direct')
    if (!probeFlight('/signup').includes('Free hosted signup is currently unavailable.')
      || !probeFlight('/billing').includes('Hosted billing is currently unavailable.'))
      throw new Error('Production runtime flags must keep hosted signup and billing closed.')
    checkStylesheet(probeFlight('/assets/mail/site.css'), directory)
    stopFlight()
    renameSync(directory, target)
    syncPreviewDirectory(releases)
  }
  finally {
    if (service) Bun.spawnSync(['systemctl', 'stop', service], { env, stdout: 'ignore', stderr: 'ignore', timeout: 10_000 })
    rmSync(work, { recursive: true, force: true })
  }
}

function select(release: PreviewRelease): void {
  const target = releasePath(release.revision)
  if (archiveDigest(target) !== release.digest)
    throw new Error('The preview target digest has changed.')
  const temporary = mkdtempSync(join(base, '.preview-current-'))
  try {
    const pending = join(temporary, 'current')
    symlinkSync(target, pending)
    renameSync(pending, current)
    syncPreviewDirectory(base)
    command(['systemctl', 'restart', web], 30_000)
  }
  finally {
    rmSync(temporary, { recursive: true, force: true })
  }
}

async function verify(release: PreviewRelease): Promise<string[]> {
  const target = releasePath(release.revision)
  for (let attempt = 0; attempt < 25; attempt++) {
    try {
      const actual = currentRelease()
      if (actual.revision !== release.revision || actual.digest !== release.digest
        || readlinkSync(`/proc/${pid(web)}/cwd`) !== target)
        throw new Error('The preview service has not loaded the selected app.')
      if (before && protectedUnits.map(pid).some((value, index) => value !== before![index]))
        throw new Error('A production dependency changed processes during activation.')
      checkNative()
      checkPreviewPages(probe, 'gateway')
      for (const route of otherPreviewRoutes) probe(route)
      for (const route of noHostedRoutes) probe(route, '404')
      checkStylesheet(probe('/assets/mail/site.css'), target)
      return [publicHome, ...previewPages, ...otherPreviewRoutes, '/assets/mail/site.css', ...noHostedRoutes.map(route => route + ' (404)')]
    }
    catch (error) {
      if (attempt === 24) {
        if (error instanceof PreviewCheckError) throw error
        break
      }
      await Bun.sleep(800)
    }
  }
  throw new Error('The selected preview did not pass its production route checks.')
}

const deploy = new PreviewDeployment(join(base, 'attempts'), {
  current: currentRelease, prepare, select, verify, workerRunning,
  enqueue: id => {
    command(['systemd-run', '--quiet', '--collect', '--no-block', '--unit=' + workerUnit(id),
      '-p', 'RuntimeMaxSec=360', '-p', 'TimeoutStopSec=15', '-p', 'StandardOutput=journal', '-p', 'StandardError=journal',
      bun, '--no-env-file', entry, 'worker', id])
  },
})

function checkHost() {
  if (process.platform !== 'linux' || process.getuid?.() !== 0 || hostname().split('.')[0] !== 'statushq-production-app'
    || command(['findmnt', '-T', base, '-no', 'TARGET']).trim() !== volume)
    throw new Error('Run this as root on the production preview deployment volume.')
}

function locked(args: string[], mode: 'read' | 'enqueue' | 'worker'): number {
  const options = mode === 'read' ? ['--shared', '--nonblock']
    : mode === 'worker' ? ['--exclusive', '--timeout', '20']
      : ['--exclusive', '--nonblock']
  const result = Bun.spawnSync(['flock', '--close', '--conflict-exit-code', '75', ...options, lock,
    bun, '--no-env-file', entry, 'under-lock', ...args], {
    env: { ...env, MAIL_PREVIEW_LOCK: 'held' }, stdout: 'inherit', stderr: 'inherit',
  })
  return result.exitCode ?? 1
}

if (import.meta.main) {
  try {
    checkHost()
    const [operation, ...args] = Bun.argv.slice(2)
    const [id, revision, digest, incumbentRevision, incumbentDigest, archive] = args
    if (operation === 'under-lock' && process.env.MAIL_PREVIEW_LOCK === 'held') {
      const [action, id, revision, digest, incumbentRevision, incumbentDigest, archive] = args
      if (action === 'start') {
        const receipt = deploy.start(id!, { revision: revision!, digest: digest! }, { revision: incumbentRevision!, digest: incumbentDigest! }, archive!)
        console.log(JSON.stringify(receipt))
        if (receipt.state === 'failed' || receipt.state === 'rolled_back') process.exitCode = 1
      }
      else if (action === 'status') {
        console.log(JSON.stringify(deploy.status(id!)))
      }
      else if (action === 'worker' || action === 'recover') {
        const receipt = await (action === 'worker' ? deploy.work(id!) : deploy.recover(id!))
        console.log(JSON.stringify(receipt))
        if (receipt.state !== 'active') process.exitCode = 1
      }
      else {
        throw new Error('Unknown locked preview operation.')
      }
    }
    else if (operation === 'start' && args.length === 6 && id && revision && digest && incumbentRevision && incumbentDigest && archive) {
      process.exitCode = locked([operation, id, revision, digest, incumbentRevision, incumbentDigest, resolve(archive)], 'enqueue')
    }
    else if (operation === 'status' && args.length === 1 && id) {
      const result = existsSync(lock) ? locked([operation, id], 'read') : 75
      if (result === 75)
        console.log(JSON.stringify(deploy.status(id, existsSync(lock))))
      else
        process.exitCode = result
    }
    else if ((operation === 'worker' || operation === 'recover') && args.length === 1 && id) {
      process.exitCode = locked([operation, id], operation === 'worker' ? 'worker' : 'enqueue')
    }
    else {
      throw new Error('Use start ID CANDIDATE CANDIDATE_SHA256 INCUMBENT INCUMBENT_SHA256 ARCHIVE, status ID, or recover ID.')
    }
  }
  catch (error) {
    console.error(error instanceof Error ? error.message : 'The production preview operation failed.')
    process.exitCode = 1
  }
}
