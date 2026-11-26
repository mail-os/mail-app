import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PreviewDeployment, previewFileDigest } from '../../scripts/preview-deployment-receipts'
import { checkPreviewPages } from '../../scripts/production-preview-release'

const firstId = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
const secondId = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb'
const incumbent = { revision: '1'.repeat(40), digest: 'a'.repeat(64) }
const verified = ['/product', '/login', '/healthz', '/billing (404)']
const stateModule = fileURLToPath(new URL('../../scripts/preview-deployment-receipts.ts', import.meta.url))

test('preview checks the homepage through each layer and keeps the public canonical URL', () => {
  for (const [layer, home] of [['direct', '/'], ['gateway', '/product']] as const) {
    const requests: string[] = []
    checkPreviewPages((route) => {
      requests.push(route)
      return route === home ? '<link rel="canonical" href="https://mail.stacksjs.com/product">' : ''
    }, layer)
    expect(requests).toEqual([home, '/plans', '/self-host', '/help'])
  }
  expect(() => checkPreviewPages(() => '<link rel="canonical" href="http://127.0.0.1:18339/">', 'direct')).toThrow('public canonical URL')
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
  let failVerification = false
  const selections: string[] = []
  const app = new PreviewDeployment(attempts, {
    current: () => JSON.parse(readFileSync(pointer, 'utf8')),
    workerRunning: () => running,
    enqueue: () => { running = true },
    prepare: async (_candidate, retained) => expect(previewFileDigest(retained)).toBe(candidate.digest),
    select: (release) => {
      selections.push(release.revision)
      writeFileSync(pointer, JSON.stringify(release))
    },
    verify: async (release) => {
      if (failVerification && release.revision === candidate.revision) throw new Error('fixture route failure')
      return verified
    },
  })
  return {
    root, archive, attempts, candidate, pointer, app, selections,
    workerStopped: () => { running = false },
    failCandidate: () => { failVerification = true },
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

test('a failed candidate check rolls back and verifies the retained preview', async () => {
  const run = fixture()
  try {
    run.failCandidate()
    run.app.start(firstId, run.candidate, incumbent, run.archive)
    expect(await run.app.work(firstId)).toMatchObject({ state: 'rolled_back', result: 'incumbent_verified', verifiedRoutes: verified })
    run.workerStopped()
    expect(run.selections).toEqual([run.candidate.revision, incumbent.revision])
    expect(run.app.status(firstId)).toMatchObject({ currentMatches: 'incumbent', state: 'rolled_back' })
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
    run.failCandidate()
    expect(await run.app.recover(firstId)).toMatchObject({ state: 'rolled_back', verifiedRoutes: verified })
    expect(run.app.status(firstId)).toMatchObject({ currentMatches: 'incumbent' })
  }
  finally { run.close() }
})
