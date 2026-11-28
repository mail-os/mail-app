import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PreviewCheckError, PreviewDeployment, previewFileDigest } from '../../scripts/preview-deployment-receipts'
import { checkPreviewPages, confirmPreviewListener } from '../../scripts/production-preview-release'

const firstId = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
const secondId = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb'
const incumbent = { revision: '1'.repeat(40), digest: 'a'.repeat(64) }
const verified = ['/product', '/login', '/healthz', '/billing (404)']
const stateModule = fileURLToPath(new URL('../../scripts/preview-deployment-receipts.ts', import.meta.url))

const previewOrigin = 'https://mail.stacksjs.com'

function previewPage(canonical: string): string {
  return `<html><head><link href="${canonical}" rel="canonical"></head><body><main>Mail preview</main></body></html>`
}

test('the isolated preview retries one stopped startup and keeps the readiness budget', async () => {
  const events: Array<string | number> = []
  await confirmPreviewListener(async (timeoutMs) => {
    events.push(timeoutMs)
    return events.includes('restart')
  }, () => { events.push('restart') })
  expect(events).toEqual([20_000, 'restart', 35_000])
})

test('the preview skips the restart when ready and refuses two failed starts', async () => {
  let restarts = 0
  const restart = () => { restarts++ }

  await confirmPreviewListener(async () => true, restart)
  expect(restarts).toBe(0)

  await expect(confirmPreviewListener(async () => false, restart)).rejects.toMatchObject({
    check: 'runtime',
    route: '/help',
  })
  expect(restarts).toBe(1)
})

test('preview verifies the four route identities and keeps the homepage public canonical through each layer', () => {
  for (const [layer, home] of [['direct', '/'], ['gateway', '/product']] as const) {
    const requests: string[] = []
    checkPreviewPages((route) => {
      requests.push(route)
      return previewPage(previewOrigin + (route === home ? '/product' : route))
    }, layer)
    expect(requests).toEqual([home, '/plans', '/self-host', '/help'])
  }
  expect(() => checkPreviewPages(() => previewPage('http://127.0.0.1:18339/'), 'direct')).toThrow('public canonical URL')
})

test('preview rejects a successful HTTP response that carries the wrong or ambiguous page identity', () => {
  const wrongPage = previewPage(previewOrigin + '/product')
  expect(() => checkPreviewPages(() => wrongPage, 'gateway')).toThrow('/plans')

  const plan = previewPage(previewOrigin + '/plans')
  const withoutCanonical = plan.replace('<link', '<!-- <link').replace('</head>', '--></head>')
  expect(() => checkPreviewPages(route => route === '/plans' ? withoutCanonical : wrongPage, 'gateway')).toThrow('/plans')

  const twoCanonicals = plan.replace('</head>', `<link rel="canonical" href="${previewOrigin}/product"></head>`)
  expect(() => checkPreviewPages(route => route === '/plans' ? twoCanonicals : wrongPage, 'gateway')).toThrow('/plans')
})

test('preview reads its canonical only from the document head', () => {
  const url = previewOrigin + '/plans'
  const link = `<link rel="alternate CANONICAL" href="${url}">`
  const response = (plans: string) => (route: string) => route === '/plans' ? plans : previewPage(previewOrigin + route)

  const validHead = `<html><head><template><link rel="canonical" href="/unused"></template>${link}</head><body></body></html>`
  expect(() => checkPreviewPages(response(validHead), 'gateway')).not.toThrow()

  for (const invalid of [
    `<html><head><template>${link}</template></head><body></body></html>`,
    `<html><head></head><body><head>${link}</head></body></html>`,
    `<html><body></body><head>${link}</head></html>`,
  ]) {
    expect(() => checkPreviewPages(response(invalid), 'gateway')).toThrow('/plans')
  }
})

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'mail-preview-receipt-'))
  const archive = join(root, 'candidate.tar.gz')
  const attempts = join(root, 'attempts')
  const pointer = join(root, 'selected.json')
  writeFileSync(archive, 'disposable preview release')
  writeFileSync(pointer, JSON.stringify(incumbent))
  const candidate = { revision: '2'.repeat(40), digest: previewFileDigest(archive) }
  let running = false
  let wrongPageLayer: 'direct' | 'gateway' | undefined
  let failRollback = false
  const selections: string[] = []
  const app = new PreviewDeployment(attempts, {
    current: () => JSON.parse(readFileSync(pointer, 'utf8')),
    workerRunning: () => running,
    enqueue: () => { running = true },
    prepare: async (_candidate, retained) => {
      expect(previewFileDigest(retained)).toBe(candidate.digest)
      checkPreviewPages((route) => {
        const page = wrongPageLayer === 'direct' || route === '/' ? '/product' : route
        return previewPage(previewOrigin + page)
      }, 'direct')
    },
    select: (release) => {
      selections.push(release.revision)
      writeFileSync(pointer, JSON.stringify(release))
    },
    verify: async (release) => {
      if (failRollback && release.revision === incumbent.revision)
        throw new PreviewCheckError('http_response', 'raw response at a private fixture path', '/help')
      const wrongPage = wrongPageLayer === 'gateway' && release.revision === candidate.revision
      checkPreviewPages(route => previewPage(previewOrigin + (wrongPage ? '/product' : route)), 'gateway')
      return verified
    },
  })
  return {
    root, archive, attempts, candidate, pointer, app, selections,
    workerStopped: () => { running = false },
    failCandidate: (layer: 'direct' | 'gateway') => { wrongPageLayer = layer },
    setRollbackUnavailable: (value: boolean) => { failRollback = value },
    close: () => rmSync(root, { recursive: true, force: true }),
  }
}

test('the preview archives and reserves one stable attempt, then reports the active release', async () => {
  const run = fixture()
  try {
    expect(run.app.status(firstId)).toMatchObject({ state: 'missing', lockBusy: false })
    const bad = { ...run.candidate, digest: '9'.repeat(64) }
    expect(() => run.app.start(firstId, bad, incumbent, run.archive)).toThrow('SHA-256')
    expect(run.app.status(firstId).state).toBe('missing')
    const queued = run.app.start(firstId, run.candidate, incumbent, run.archive)
    expect(queued).toMatchObject({ state: 'started', phase: 'queued', finishedAt: null, verifiedRoutes: [] })
    expect(run.app.status(firstId).state).toBe('running')
    await expect(run.app.recover(firstId)).rejects.toThrow('still running')
    expect(() => run.app.start(secondId, run.candidate, incumbent, run.archive)).toThrow('existing preview deployment')
    expect(run.app.start(firstId, run.candidate, incumbent, '/missing')).toEqual(queued)

    const active = await run.app.work(firstId)
    run.workerStopped()
    expect(active).toMatchObject({ state: 'active', verifiedRoutes: verified, incumbent, candidate: run.candidate })
    expect(active.finishedAt).not.toBeNull()
    expect(run.selections).toEqual([run.candidate.revision])
    const receiptPath = join(run.attempts, firstId + '.json')
    const before = readFileSync(receiptPath)
    expect(run.app.status(firstId)).toMatchObject({ state: 'active', currentMatches: 'candidate', workerRunning: false })
    expect(readFileSync(receiptPath)).toEqual(before)
    expect(() => run.app.start(firstId, bad, incumbent, run.archive)).toThrow('different preview release')
  }
  finally { run.close() }
})

test('a wrong page from the direct listener stops the candidate before selection', async () => {
  const run = fixture()
  try {
    run.failCandidate('direct')
    run.app.start(firstId, run.candidate, incumbent, run.archive)
    expect(await run.app.work(firstId)).toMatchObject({
      state: 'failed', result: 'ended_before_switch', verifiedRoutes: [], candidateFailure: { check: 'page_canonical', route: '/plans' },
    })
    run.workerStopped()
    expect(run.selections).toEqual([])
    expect(run.app.status(firstId)).toMatchObject({ currentMatches: 'incumbent', state: 'failed' })
  }
  finally { run.close() }
})

test('a wrong page from the gateway rolls back and verifies the retained preview', async () => {
  const run = fixture()
  try {
    run.failCandidate('gateway')
    run.app.start(firstId, run.candidate, incumbent, run.archive)
    expect(await run.app.work(firstId)).toMatchObject({
      state: 'rolled_back', result: 'incumbent_verified', verifiedRoutes: verified, candidateFailure: { check: 'page_canonical', route: '/plans' },
    })
    run.workerStopped()
    expect(run.selections).toEqual([run.candidate.revision, incumbent.revision])
    expect(run.app.status(firstId)).toMatchObject({ currentMatches: 'incumbent', state: 'rolled_back' })
  }
  finally { run.close() }
})

test('a retained preview transport failure persists separately and survives recovery', async () => {
  const run = fixture()
  try {
    run.failCandidate('gateway')
    run.setRollbackUnavailable(true)
    run.app.start(firstId, run.candidate, incumbent, run.archive)
    await expect(run.app.work(firstId)).rejects.toThrow()
    run.workerStopped()
    const details = {
      candidateFailure: { check: 'page_canonical', route: '/plans' },
      rollbackFailure: { check: 'http_response', route: '/help' },
    }
    expect(run.app.status(firstId)).toMatchObject({ state: 'recovery_required', currentMatches: 'incumbent', receipt: details })
    expect(readFileSync(join(run.attempts, firstId + '.json'), 'utf8')).not.toContain('private fixture')
    run.setRollbackUnavailable(false)
    expect(await run.app.recover(firstId)).toMatchObject({ state: 'rolled_back', ...details })
  }
  finally { run.close() }
})

async function stopWorker(run: ReturnType<typeof fixture>, phase: 'preflight' | 'switching') {
  const stoppedAt = join(run.root, 'worker-checkpoint')
  const entry = join(run.root, 'worker.ts')
  const pointers = JSON.stringify({ stoppedAt, pointer: run.pointer, attempts: run.attempts, id: firstId, phase })
  await Bun.write(entry, `
    import { readFileSync, writeFileSync } from 'node:fs'
    import { PreviewDeployment } from ${JSON.stringify(stateModule)}
    const config = ${pointers}
    const pause = async () => {
      writeFileSync(config.stoppedAt, config.phase)
      await Bun.sleep(30_000)
    }
    await new PreviewDeployment(config.attempts, {
      current: () => JSON.parse(readFileSync(config.pointer, 'utf8')),
      workerRunning: () => false,
      enqueue() {},
      prepare: async () => { if (config.phase === 'preflight') await pause() },
      select: release => writeFileSync(config.pointer, JSON.stringify(release)),
      verify: async () => { await pause(); return ['/product'] },
    }).work(config.id)
  `)
  const process = Bun.spawn([Bun.argv[0]!, '--no-env-file', entry], { cwd: run.root, stdout: 'ignore', stderr: 'pipe' })
  let available = false
  try {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await Bun.file(stoppedAt).exists()) {
        available = true
        break
      }
      if (process.exitCode !== null) break
      await Bun.sleep(20)
    }
  }
  finally {
    if (process.exitCode === null) process.kill('SIGKILL')
    await process.exited
    run.workerStopped()
  }
  if (!available)
    throw new Error('The disposable worker did not reach its interruption checkpoint: ' + await new Response(process.stderr).text())
}

test('recovery settles real worker death before and after the atomic switch', async () => {
  for (const phase of ['preflight', 'switching'] as const) {
    const run = fixture()
    try {
      run.app.start(firstId, run.candidate, incumbent, run.archive)
      await stopWorker(run, phase)
      expect(run.app.status(firstId)).toMatchObject({ state: 'recovery_required', receipt: { phase, state: 'started' } })
      expect(() => run.app.start(secondId, run.candidate, incumbent, run.archive)).toThrow()
      const result = await run.app.recover(firstId)
      expect(result).toMatchObject(phase === 'preflight'
        ? { state: 'failed', result: 'ended_before_switch', verifiedRoutes: [] }
        : { state: 'active', result: 'verified_after_interruption', verifiedRoutes: verified })
      expect(await run.app.recover(firstId)).toEqual(result)
      expect(run.selections).toEqual([])
    }
    finally { run.close() }
  }
})

test('interrupted recovery restores an unhealthy switched candidate', async () => {
  const run = fixture()
  try {
    run.app.start(firstId, run.candidate, incumbent, run.archive)
    await stopWorker(run, 'switching')
    run.failCandidate('gateway')
    expect(await run.app.recover(firstId)).toMatchObject({ state: 'rolled_back', verifiedRoutes: verified })
    expect(run.app.status(firstId)).toMatchObject({ currentMatches: 'incumbent' })
  }
  finally { run.close() }
})
