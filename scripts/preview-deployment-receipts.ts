import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, copyFileSync, existsSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const attemptIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
export const revisionPattern = /^[a-f0-9]{40}$/
export const digestPattern = /^[a-f0-9]{64}$/

export interface PreviewRelease {
  revision: string
  digest: string
}

type Phase = 'queued' | 'preflight' | 'switching' | 'rollback'
type Outcome = 'active' | 'rolled_back' | 'failed'
const checks = ['dependency_copy', 'page_canonical', 'http_response', 'runtime', 'operation'] as const
const reportedRoutes = ['/', '/product', '/plans', '/self-host', '/help', '/signup', '/billing', '/login', '/healthz', '/assets/mail/site.css']
type Check = typeof checks[number]
interface Failure { check: Check, route?: string }

export class PreviewCheckError extends Error {
  constructor(readonly check: Check, message: string, readonly route?: string) {
    super(message)
  }
}

function failureDetail(error: unknown): Failure {
  if (!(error instanceof PreviewCheckError) || !checks.includes(error.check))
    return { check: 'operation' }
  if (error.route && reportedRoutes.includes(error.route))
    return { check: error.check, route: error.route }
  return { check: error.check }
}

interface Receipt {
  version: 1
  id: string
  candidate: PreviewRelease
  incumbent: PreviewRelease
  state: 'started' | Outcome
  phase: Phase
  startedAt: string
  updatedAt: string
  finishedAt: string | null
  verifiedRoutes: string[]
  result?: string
  candidateFailure?: Failure
  rollbackFailure?: Failure
}

interface PreviewHost {
  current: () => PreviewRelease
  workerRunning: (id: string) => boolean
  enqueue: (id: string) => void
  prepare: (release: PreviewRelease, archive: string, incumbent: PreviewRelease, id: string) => Promise<void>
  select: (release: PreviewRelease) => void
  verify: (release: PreviewRelease) => Promise<string[]>
}

export function sameRelease(a: PreviewRelease, b: PreviewRelease): boolean {
  return a.revision === b.revision && a.digest === b.digest
}

export function validRelease(release: PreviewRelease | null | undefined): release is PreviewRelease {
  return Boolean(release && typeof release.revision === 'string' && typeof release.digest === 'string'
    && revisionPattern.test(release.revision) && digestPattern.test(release.digest))
}

export function previewFileDigest(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

export function syncPreviewDirectory(directory: string): void {
  const descriptor = openSync(directory, 'r')
  try { fsyncSync(descriptor) }
  finally { closeSync(descriptor) }
}

function validId(id: string): string {
  if (!attemptIdPattern.test(id))
    throw new Error('Supply a preview attempt UUID.')
  return id
}

function durableFile(file: string, data?: string): void {
  const fd = openSync(file, data === undefined ? 'r' : 'wx', 0o600)
  try {
    if (data !== undefined) writeFileSync(fd, data)
    fsyncSync(fd)
  }
  finally { closeSync(fd) }
}

// Mutations are called under the preview release lock. Status reads the last
// atomic receipt and does not create files or try to recover a deployment.
export class PreviewDeployment {
  constructor(private readonly directory: string, private readonly host: PreviewHost) {}

  private recordPath(id: string) {
    return join(this.directory, validId(id) + '.json')
  }

  private archivePath(id: string) {
    return join(this.directory, validId(id) + '.tar.gz')
  }

  private read(id: string): Receipt | null {
    const file = this.recordPath(id)
    if (!existsSync(file))
      return null
    const r = JSON.parse(readFileSync(file, 'utf8')) as Receipt
    if (r?.id !== id || r.version !== 1 || !validRelease(r.incumbent) || !validRelease(r.candidate)
      || !['started', 'active', 'rolled_back', 'failed'].includes(r.state)
      || !['queued', 'preflight', 'switching', 'rollback'].includes(r.phase))
      throw new Error('The preview receipt is invalid.')
    return r
  }

  private save(receipt: Receipt): Receipt {
    const record = { ...receipt, updatedAt: new Date().toISOString() }
    const destination = this.recordPath(receipt.id)
    const temporary = destination + '.' + randomUUID()
    try {
      durableFile(temporary, JSON.stringify(record) + '\n')
      renameSync(temporary, destination)
      syncPreviewDirectory(this.directory)
      return record
    }
    finally {
      if (existsSync(temporary)) unlinkSync(temporary)
    }
  }

  private finish(receipt: Receipt, state: Outcome, result: string, verifiedRoutes: string[] = []): Receipt {
    return this.save({ ...receipt, state, result, verifiedRoutes, finishedAt: new Date().toISOString() })
  }

  start(id: string, candidate: PreviewRelease, incumbent: PreviewRelease, source: string): Receipt {
    if (!validRelease(candidate) || !validRelease(incumbent) || candidate.revision === incumbent.revision)
      throw new Error('Supply different, verified candidate and incumbent preview releases.')
    const existing = this.read(id)
    if (existing) {
      if (!sameRelease(existing.incumbent, incumbent) || !sameRelease(existing.candidate, candidate))
        throw new Error('This attempt ID belongs to a different preview release.')
      return existing
    }

    if (!sameRelease(this.host.current(), incumbent))
      throw new Error('The current preview differs from the expected incumbent.')
    mkdirSync(this.directory, { mode: 0o700, recursive: true })
    for (const filename of readdirSync(this.directory)) {
      if (filename.endsWith('.json') && this.read(filename.slice(0, -5))?.state === 'started')
        throw new Error('Resolve the existing preview deployment attempt first.')
    }

    const workspace = mkdtempSync(join(this.directory, '.archive-'))
    const temporary = join(workspace, 'archive.tar.gz')
    try {
      copyFileSync(source, temporary, constants.COPYFILE_EXCL)
      if (previewFileDigest(temporary) !== candidate.digest)
        throw new Error('The preview archive differs from its expected SHA-256.')
      durableFile(temporary)
      renameSync(temporary, this.archivePath(id))
      syncPreviewDirectory(this.directory)
    }
    finally {
      if (existsSync(temporary)) unlinkSync(temporary)
      rmdirSync(workspace)
    }

    const now = new Date().toISOString()
    const receipt = this.save({ version: 1, id, candidate, incumbent, phase: 'queued', state: 'started',
      startedAt: now, updatedAt: now, finishedAt: null, verifiedRoutes: [] })
    try {
      this.host.enqueue(id)
      return receipt
    }
    catch {
      if (this.host.workerRunning(id))
        return receipt
      return this.finish(receipt, 'failed', 'worker_not_started')
    }
  }

  status(id: string, lockBusy = false) {
    const receipt = this.read(id)
    if (!receipt)
      return { state: 'missing' as const, id, lockBusy }
    const current = this.host.current()
    const currentMatches = sameRelease(current, receipt.candidate) ? 'candidate'
      : sameRelease(current, receipt.incumbent) ? 'incumbent' : 'other'
    const workerRunning = this.host.workerRunning(id)
    const state = receipt.state !== 'started' ? receipt.state : workerRunning || lockBusy ? 'running' : 'recovery_required'
    return { state, receipt, current, currentMatches, workerRunning, lockBusy }
  }

  async work(id: string): Promise<Receipt> {
    let receipt = this.read(id)
    if (!receipt || receipt.state !== 'started' || receipt.phase !== 'queued')
      throw new Error('This preview attempt is no longer queued.')
    try {
      if (!sameRelease(this.host.current(), receipt.incumbent))
        throw new Error('The incumbent changed before the preview preflight.')
      receipt = this.save({ ...receipt, phase: 'preflight' })
      await this.host.prepare(receipt.candidate, this.archivePath(id), receipt.incumbent, id)
      if (!sameRelease(this.host.current(), receipt.incumbent))
        throw new Error('The preview changed during preflight.')
      receipt = this.save({ ...receipt, phase: 'switching' })
      this.host.select(receipt.candidate)
      return this.finish(receipt, 'active', 'verified', await this.host.verify(receipt.candidate))
    }
    catch (error) {
      receipt = this.save({ ...receipt, candidateFailure: failureDetail(error) })
      return this.settle(receipt)
    }
  }

  async recover(id: string): Promise<Receipt> {
    const receipt = this.read(id)
    if (!receipt)
      throw new Error('The preview attempt does not exist.')
    if (this.host.workerRunning(id))
      throw new Error('The preview worker is still running.')
    if (receipt.state !== 'started')
      return receipt
    return this.settle(receipt)
  }

  private async settle(receipt: Receipt): Promise<Receipt> {
    const current = this.host.current()
    if (!sameRelease(current, receipt.incumbent) && !sameRelease(current, receipt.candidate))
      throw new Error('The current preview matches neither release from this attempt.')
    if (receipt.phase === 'queued' || receipt.phase === 'preflight') {
      if (!sameRelease(current, receipt.incumbent))
        throw new Error('The preview changed before the recorded switch.')
      return this.finish(receipt, 'failed', 'ended_before_switch')
    }

    if (receipt.phase !== 'rollback' && sameRelease(current, receipt.candidate)) {
      try {
        return this.finish(receipt, 'active', 'verified_after_interruption', await this.host.verify(receipt.candidate))
      }
      catch (error) {
        receipt = this.save({ ...receipt, phase: 'rollback', candidateFailure: receipt.candidateFailure ?? failureDetail(error) })
      }
    }
    try {
      if (sameRelease(this.host.current(), receipt.candidate)) {
        if (receipt.phase !== 'rollback')
          receipt = this.save({ ...receipt, phase: 'rollback' })
        this.host.select(receipt.incumbent)
      }
      let verifiedRoutes: string[]
      try { verifiedRoutes = await this.host.verify(receipt.incumbent) }
      catch {
        // A process may have stopped after atomically restoring the symlink.
        if (!sameRelease(this.host.current(), receipt.incumbent))
          throw new Error('The retained preview could not be verified.')
        receipt = this.save({ ...receipt, phase: 'rollback' })
        this.host.select(receipt.incumbent)
        verifiedRoutes = await this.host.verify(receipt.incumbent)
      }
      return this.finish(receipt, 'rolled_back', 'incumbent_verified', verifiedRoutes)
    }
    catch (error) {
      this.save({ ...receipt, phase: 'rollback', rollbackFailure: failureDetail(error) })
      throw error
    }
  }
}
