import { constants, Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { chmodSync, closeSync, createReadStream, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { checkHostedRecovery } from './check-hosted-recovery'

const appStores = ['accounts', 'signup', 'billing'] as const
type AppStore = typeof appStores[number]
type AppDatabases = Record<AppStore, string>

interface FileReceipt {
  bytes: number
  sha256: string
}

interface AppCapture {
  version: 1
  appRevision: string
  capturedAt: string
  files: Record<AppStore, FileReceipt>
}

interface PairedCheckpoint extends AppCapture {
  nativeRevision: string
  paidDomain: string
  sealedAt: string
  nativeArchive: FileReceipt
  stripeReconciliationRequired: boolean
}

const fullRevision = /^[a-f0-9]{40}$/
const sha256 = /^[a-f0-9]{64}$/
const appRecord = 'app-capture.json'
const pairedRecord = 'paired-checkpoint.json'
const archiveName = 'native.tgz'

function privateDirectory(directory: string): void {
  const info = lstatSync(directory)
  if (!info.isDirectory() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.())
    throw new Error('Use a private operator-owned checkpoint directory.')
}

function validateDatabase(path: string): void {
  const uri = pathToFileURL(resolve(path)).href + '?mode=ro&immutable=1'
  using database = new Database(uri, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI)
  if (database.query<{ quick_check: string }, []>('PRAGMA quick_check(1)').get()?.quick_check !== 'ok')
    throw new Error('A captured database failed SQLite verification.')
}

async function receipt(path: string): Promise<FileReceipt> {
  const info = lstatSync(path)
  if (!info.isFile() || (info.mode & 0o077) !== 0 || !info.size)
    throw new Error('Checkpoint files must be private regular files.')
  const hash = createHash('sha256')
  let bytes = 0
  for await (const chunk of createReadStream(path)) {
    bytes += chunk.length
    hash.update(chunk)
  }
  if (bytes !== info.size || lstatSync(path).mtimeMs !== info.mtimeMs)
    throw new Error('A checkpoint file changed during verification.')
  return { bytes, sha256: hash.digest('hex') }
}

function verifyReceipt(expected: FileReceipt, observed: FileReceipt, label: string): void {
  if (expected?.bytes !== observed.bytes || !sha256.test(expected?.sha256 ?? '') || expected.sha256 !== observed.sha256)
    throw new Error(`Checkpoint size or SHA-256 mismatch for ${label}.`)
}

function saveRecord(directory: string, filename: string, record: PairedCheckpoint | AppCapture): void {
  const work = mkdtempSync(join(directory, '.record-'))
  const temporary = join(work, filename)
  try {
    writeFileSync(temporary, JSON.stringify(record, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
    // Publish the complete record without replacing an earlier capture or seal.
    linkSync(temporary, join(directory, filename))
  }
  finally {
    if (existsSync(temporary))
      unlinkSync(temporary)
    rmdirSync(work)
  }
}

function readRecord<T extends AppCapture>(directory: string, filename: string): T {
  const path = join(directory, filename)
  const info = lstatSync(path)
  if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > 16384)
    throw new Error('The checkpoint record must be a private regular file.')
  const record = JSON.parse(readFileSync(path, 'utf8')) as T
  if (record?.version !== 1 || !fullRevision.test(record.appRevision) || !Number.isFinite(Date.parse(record.capturedAt)) || !record.files)
    throw new Error('The app capture record is invalid.')
  return record
}

async function verifyAppFiles(directory: string, record: AppCapture): Promise<void> {
  for (const store of appStores) {
    const path = join(directory, `${store}.sqlite`)
    if (['-wal', '-shm', '-journal'].some(suffix => existsSync(path + suffix)))
      throw new Error(`The ${store} checkpoint has a SQLite journal file.`)
    verifyReceipt(record.files[store], await receipt(path), store)
  }
}

export async function captureApp(directory: string, appRevision: string, input: AppDatabases): Promise<AppCapture> {
  if (!fullRevision.test(appRevision))
    throw new Error('Supply the full commit SHA for the running app release.')
  const files = new Set<string>()
  for (const store of appStores) {
    const stat = lstatSync(input[store], { bigint: true })
    const inode = `${stat.dev}:${stat.ino}`
    if (!stat.isFile() || files.has(inode))
      throw new Error('Supply three distinct regular SQLite databases.')
    files.add(inode)
  }
  mkdirSync(directory, { mode: 0o700 })
  const record: AppCapture = { version: 1, appRevision, capturedAt: new Date().toISOString(), files: {} as AppCapture['files'] }
  for (const store of appStores) {
    const destination = join(directory, `${store}.sqlite`)
    using database = new Database(input[store], { readonly: true, strict: true })
    database.run('VACUUM main INTO ?', [destination])
    chmodSync(destination, 0o600)
    validateDatabase(destination)
    record.files[store] = await receipt(destination)
  }
  saveRecord(directory, appRecord, record)
  return record
}

export function extractNativeDatabase(archive: string, name: 'smtp.db' | 'caldav.db', destination: string): void {
  const output = openSync(destination, 'wx', 0o600)
  try {
    const extracted = Bun.spawnSync(['tar', '-xOzf', archive, name], { stdout: output, stderr: 'ignore' })
    if (!extracted.success)
      throw new Error('Unable to read the database from the native archive.')
  }
  finally {
    closeSync(output)
  }
}

export async function sealCheckpoint(directory: string, paidDomain: string, nativeRevision: string): Promise<PairedCheckpoint> {
  privateDirectory(directory)
  if (existsSync(join(directory, pairedRecord)))
    throw new Error('This checkpoint is already sealed.')
  if (!fullRevision.test(nativeRevision))
    throw new Error('Supply the full commit SHA for the native Mail archive.')
  const capture = readRecord<AppCapture>(directory, appRecord)
  await verifyAppFiles(directory, capture)
  const archive = join(directory, archiveName)
  const archiveBefore = lstatSync(archive)
  const nativeArchive = await receipt(archive)
  const list = Bun.spawnSync(['tar', '-tzf', archive, 'smtp.db', 'caldav.db'], { stdout: 'pipe', stderr: 'ignore' })
  const members = list.stdout.toString().trim().split('\n').sort()
  const maildir = Bun.spawnSync(['tar', '-tzf', archive, 'mail'], { stdout: 'ignore', stderr: 'ignore' })
  if (!list.success || members.join('\n') !== 'caldav.db\nsmtp.db' || !maildir.success)
    throw new Error('Expected a native backup archive with one SMTP database, one DAV database, and the Maildir tree.')

  const work = mkdtempSync(join(directory, '.native-check-'))
  const databases = ['smtp.db', 'caldav.db'] as const
  try {
    for (const name of databases)
      extractNativeDatabase(archive, name, join(work, name))
    validateDatabase(join(work, 'caldav.db'))
    const report = checkHostedRecovery({
      accounts: join(directory, 'accounts.sqlite'),
      signup: join(directory, 'signup.sqlite'),
      billing: join(directory, 'billing.sqlite'),
      native: join(work, 'smtp.db'),
    }, paidDomain)
    if (report.discrepancies.length)
      throw new Error('The captured ledgers need reconciliation. Inspect the copies with check-hosted-recovery.ts.')
    const archiveAfter = lstatSync(archive)
    if (archiveAfter.ino !== archiveBefore.ino || archiveAfter.dev !== archiveBefore.dev || archiveAfter.ctimeMs !== archiveBefore.ctimeMs)
      throw new Error('The archive changed while the checkpoint was being sealed.')
    const checkpoint = {
      ...capture, nativeRevision, paidDomain, sealedAt: new Date().toISOString(), nativeArchive,
      stripeReconciliationRequired: report.stripeReconciliationRequired,
    }
    saveRecord(directory, pairedRecord, checkpoint)
    return checkpoint
  }
  finally {
    for (const name of databases) {
      try {
        unlinkSync(join(work, name))
      }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
          throw error
      }
    }
    rmdirSync(work)
  }
}

export async function verifyCheckpoint(directory: string): Promise<PairedCheckpoint> {
  privateDirectory(directory)
  const record = readRecord<PairedCheckpoint>(directory, pairedRecord)
  if (!fullRevision.test(record.nativeRevision) || typeof record.paidDomain !== 'string'
    || !Number.isFinite(Date.parse(record.sealedAt)) || typeof record.stripeReconciliationRequired !== 'boolean')
    throw new Error('The paired checkpoint record is invalid.')
  await verifyAppFiles(directory, record)
  verifyReceipt(record.nativeArchive, await receipt(join(directory, archiveName)), 'native archive')
  return record
}

if (import.meta.main) {
  const [action, directory, ...args] = Bun.argv.slice(2)
  try {
    if (!directory)
      throw new Error('Supply a checkpoint directory.')
    const path = resolve(directory)
    let report: AppCapture
    if (action === 'capture-app' && args.length === 4) {
      const [appRevision, accounts, signup, billing] = args as [string, string, string, string]
      report = await captureApp(path, appRevision, { accounts, signup, billing })
    }
    else if (action === 'seal' && args.length === 2) {
      report = await sealCheckpoint(path, args[0]!, args[1]!)
    }
    else if (action === 'verify' && args.length === 0) {
      report = await verifyCheckpoint(path)
    }
    else {
      throw new Error('Use capture-app <dir> <app-commit> <accounts> <signup> <billing>, seal <dir> <paid-domain> <native-commit>, or verify <dir>.')
    }
    console.log(JSON.stringify(report, null, 2))
  }
  catch (error) {
    console.error(error instanceof Error ? error.message : 'Could not complete the checkpoint operation.')
    process.exitCode = 1
  }
}
