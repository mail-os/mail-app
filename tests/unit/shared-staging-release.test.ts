import { expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { switchRelease } from '../../scripts/shared-staging-release'

async function withReleaseFixture(verify: (fixture: {
  current: string
  incumbent: string
  candidate: string
  refresh: (release: string) => Promise<void>
  check: () => Promise<string>
}) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'mail-app-release-switch-'))
  const incumbent = join(root, 'incumbent')
  const candidate = join(root, 'candidate')
  const current = join(root, 'current')
  mkdirSync(incumbent)
  mkdirSync(candidate)
  writeFileSync(join(incumbent, 'response'), 'incumbent')
  writeFileSync(join(candidate, 'response'), 'candidate')
  symlinkSync(incumbent, current)

  function service() {
    const release = readFileSync(join(current, 'response'), 'utf8')
    return Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => new Response(release, { status: release === 'unhealthy' ? 503 : 200 }),
    })
  }

  let server = service()
  const check = async () => {
    const response = await fetch(server.url, { signal: AbortSignal.timeout(2_000) })
    const message = await response.text()
    if (!response.ok)
      throw new Error('Disposable health response failed.')
    return message
  }
  const refresh = async (release: string) => {
    expect(readlinkSync(current)).toBe(release)
    await server.stop(true)
    server = service()
    await check()
  }
  try {
    await verify({ current, incumbent, candidate, refresh, check })
  }
  finally {
    await server.stop(true)
    rmSync(root, { force: true, recursive: true })
  }
}

test('switches a healthy release and restores the explicitly selected incumbent', async () => {
  await withReleaseFixture(async ({ current, incumbent, candidate, refresh, check }) => {
    await switchRelease(current, candidate, refresh)
    expect(readlinkSync(current)).toBe(candidate)
    expect(await check()).toBe('candidate')
    await switchRelease(current, incumbent, refresh)
    expect(readlinkSync(current)).toBe(incumbent)
    expect(await check()).toBe('incumbent')
  })
})

test('restores the incumbent when the candidate fails after switching', async () => {
  await withReleaseFixture(async ({ current, incumbent, candidate, refresh, check }) => {
    writeFileSync(join(candidate, 'response'), 'unhealthy')
    await expect(switchRelease(current, candidate, refresh)).rejects.toThrow('incumbent was restored and verified')
    expect(readlinkSync(current)).toBe(incumbent)
    expect(await check()).toBe('incumbent')
  })
})
