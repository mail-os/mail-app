/**
 * Test Setup
 *
 * Runs before every test file. Sets environment variables that must
 * be present before any @stacksjs/* packages are evaluated, then
 * initialises the test environment.
 */

import { afterAll } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// The pinned Stacks test bootstrap uses the configured SQLite path. Select
// a disposable database before importing the framework or app configuration.
const databaseDirectory = mkdtempSync(join(tmpdir(), 'mail-app-test-db-'))
Bun.env.DB_CONNECTION = 'sqlite'
Bun.env.DB_DATABASE_PATH = join(databaseDirectory, 'stacks.sqlite')
afterAll(() => rmSync(databaseDirectory, { recursive: true, force: true }))

Bun.env.STRIPE_SECRET_KEY = 'sk_test_fake_key_for_testing'

const { applyRuntimeDirectoryEnv } = await import('@stacksjs/path')
applyRuntimeDirectoryEnv()

const { bootTestEnvironment } = await import('@stacksjs/testing')
await bootTestEnvironment()

// `@stacksjs/stx`'s reactivity flushes effects through requestAnimationFrame,
// which Bun's non-DOM test runtime does not provide. It schedules through a
// NESTED rAF, so the inner callback lands well after the test that triggered
// it — any suite that installed the shim itself and tore it down afterwards
// left that callback calling a function that no longer existed, surfacing as
// "TypeError: requestAnimationFrame is not a function" between tests. That
// failed the run through bun's exit code while the summary still read 0 fail.
//
// Installed here instead: rAF never exists in this runtime, so there is
// nothing to restore and no window in which it can go missing. Guarded so a
// real DOM environment keeps its own implementation.
if (typeof globalThis.requestAnimationFrame !== 'function') {
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) =>
    setTimeout(() => cb(Date.now()), 0) as unknown as number) as typeof requestAnimationFrame

  globalThis.cancelAnimationFrame = ((handle: number) =>
    clearTimeout(handle as unknown as ReturnType<typeof setTimeout>)) as typeof cancelAnimationFrame
}
