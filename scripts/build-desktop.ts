#!/usr/bin/env bun
/**
 * Build or validate the Mail native macOS desktop app (Craft AppKit + STX).
 *
 * Usage:
 *   bun scripts/build-desktop.ts --check-only
 *   bun scripts/build-desktop.ts --distribution development
 *   DESKTOP_DISTRIBUTION=developer-id bun scripts/build-desktop.ts
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import {
  assembleMacosApp,
  loadMacosDesktop,
  macosOutputDirectory,
  macosScreens,
  validateMacosDesktop,
} from '@stacksjs/desktop-build'

const root = process.cwd()

function argValue(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag)
  return idx >= 0 ? process.argv[idx + 1] : undefined
}

function hostCacheKey(minimumSystemVersion: string): string {
  const hash = createHash('sha256')
  hash.update(`minimumSystemVersion:${minimumSystemVersion}`)
  const entryPath = Bun.resolveSync('craft-native/macos', root)
  hash.update(readFileSync(entryPath))
  const templates = join(dirname(entryPath), '../templates')
  if (existsSync(templates)) {
    for (const file of readdirSync(templates).sort())
      hash.update(readFileSync(join(templates, file)))
  }
  return hash.digest('hex').slice(0, 16)
}

async function main(): Promise<void> {
  const checkOnly = process.argv.includes('--check-only')
  const pkg = existsSync(join(root, 'package.json'))
    ? JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version?: string }
    : {}
  const config = await loadMacosDesktop(root, pkg.version)
  if (!config)
    throw new Error('config/desktop.ts has no macos section.')

  const errors = validateMacosDesktop(config)
  if (errors.length)
    throw new Error(`config/desktop.ts macos is not buildable:\n${errors.map(e => `  - ${e}`).join('\n')}`)

  const screens = Object.fromEntries(
    Object.entries(macosScreens(config)).map(([name, file]) => [name, join(root, file)]),
  )
  for (const [name, file] of Object.entries(screens)) {
    if (!existsSync(file))
      throw new Error(`macos.nativeScreens: screen "${name}" points to ${file}, which does not exist.`)
  }

  const customOut = argValue('--output-dir') || process.env.MAIL_DESKTOP_OUTPUT_DIR
  const output = customOut ? resolve(root, customOut) : macosOutputDirectory(root, config)
  const work = join(output, '.native-build')
  mkdirSync(work, { recursive: true })

  const { compileNativeBundle } = await import('@stacksjs/stx/native')
  const nativeBundlePath = join(work, 'native-screen.js')
  console.log('[mail-desktop] Compiling STX native screens (Main, Settings)...')
  const compiled = await compileNativeBundle({
    screens,
    initialScreen: config.initialScreen,
    minify: !checkOnly,
    outFile: nativeBundlePath,
    root,
  })
  const problems = (compiled.diagnostics ?? []).filter((item: { message?: string }) => item.message !== 'dropped-subtree: script')
  for (const item of problems)
    console.warn(`[stx] ${item.file ? `${item.file}: ` : ''}${item.message}`)
  if (problems.some((item: { level?: string }) => item.level === 'error'))
    throw new Error('Native STX desktop screens failed to compile.')

  const nativeBundle = compiled.outFile ?? nativeBundlePath
  console.log(`[mail-desktop] Compiled native STX bundle: ${nativeBundle}`)

  if (checkOnly) {
    console.log('[mail-desktop] Desktop config and native STX screens verified.')
    return
  }

  if (process.platform !== 'darwin')
    throw new Error('Full Craft AppKit macOS app builds require macOS.')

  const key = hostCacheKey(config.minimumSystemVersion)
  const hostDirectory = join(root, 'storage/framework/desktop/host', key)
  const hostBinary = join(hostDirectory, 'craft-native-macos')

  if (!existsSync(hostBinary)) {
    console.log('[mail-desktop] Building Craft AppKit host...')
    const { buildMacOSNative } = await import('craft-native/macos')
    mkdirSync(hostDirectory, { recursive: true })
    await buildMacOSNative({
      outdir: hostDirectory,
      nativeBundle,
      minimumSystemVersion: config.minimumSystemVersion,
    })
  }
  else {
    console.log('[mail-desktop] Reusing cached Craft AppKit host.')
  }

  const distribution = (argValue('--distribution') || process.env.DESKTOP_DISTRIBUTION || 'development') as 'development' | 'developer-id'
  const signingIdentity = process.env.DESKTOP_SIGNING_IDENTITY?.trim() || undefined
  const assembled = assembleMacosApp({
    root,
    config,
    output,
    host: hostBinary,
    nativeBundle,
    distribution,
    ...(signingIdentity ? { signingIdentity } : {}),
  })
  console.log(`[mail-desktop] Assembled ${assembled.app}`)
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})
