import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadMacosDesktop, macosScreens, validateMacosDesktop } from '@stacksjs/desktop-build'
import { compileNativeBundle } from '@stacksjs/stx/native'
import { desktopTheme, sidebarBadge } from '../../resources/native/desktop/appearance'
import {
  dressTheme,
  interfaceCommand,
  parseInterfacePrefs,
  viewMenuItems,
} from '../../resources/native/desktop/interface'
import { DEFAULT_MAIL_ORIGIN, normalizeOrigin } from '../../resources/native/desktop/mail-client'

describe('Mail native Craft desktop app', () => {
  test('config/desktop.ts macOS specification validates cleanly', async () => {
    const config = await loadMacosDesktop(process.cwd(), '0.1.0')
    expect(config).toBeTruthy()
    expect(validateMacosDesktop(config!)).toEqual([])
    expect(config!.agent?.entry).toBe('app/Desktop/NativeAgent.ts')
    expect(config!.agent?.port).toBe(47911)
    const screens = macosScreens(config!)
    expect(Object.keys(screens)).toEqual(['Main', 'Settings'])
  })

  test('compiles Main.stx and Settings.stx native Craft screens with zero errors', async () => {
    const config = await loadMacosDesktop(process.cwd(), '0.1.0')
    const screens = Object.fromEntries(
      Object.entries(macosScreens(config!)).map(([name, file]) => [name, join(process.cwd(), file)]),
    )
    const dir = mkdtempSync(join(tmpdir(), 'mail-desktop-test-'))
    try {
      const result = await compileNativeBundle({
        screens,
        initialScreen: config!.initialScreen,
        minify: false,
        outFile: join(dir, 'native-screen.js'),
        root: process.cwd(),
      })
      const errors = (result.diagnostics ?? []).filter((d: { level?: string }) => d.level === 'error')
      expect(errors).toEqual([])
      expect(result.outFile).toBeTruthy()
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('Rex desktop themes, interface preferences, sidebar badges, and View menu stay consistent', () => {
    const light = desktopTheme('light', 'ivory-gallery')
    const dark = desktopTheme('dark', 'cobalt-foundry')
    expect(light.id).toBe('ivory-gallery')
    expect(dark.id).toBe('cobalt-foundry')

    const glass = dressTheme(dark, 'dark', { style: 'glass', paneMaterial: 'glass', tint: true })
    const classic = dressTheme(dark, 'dark', { style: 'classic', paneMaterial: 'regular', tint: false })
    expect(glass.canvas.backgroundColor).not.toBe(classic.canvas.backgroundColor)

    const prefs = parseInterfacePrefs({ layout: 'right', behavior: 'hover', style: 'classic' })
    expect(prefs.layout).toBe('right')
    expect(prefs.behavior).toBe('hover')
    expect(prefs.style).toBe('classic')
    expect(interfaceCommand('layout-above')).toEqual({ layout: 'above' })
    expect(interfaceCommand('behavior-hidden')).toEqual({ behavior: 'hidden' })
    expect(viewMenuItems(prefs).some(item => item.id === 'layout-right' && item.checked === true)).toBe(true)

    const badge = sidebarBadge('inbox', 'dark', 'cobalt-foundry', 'theme')
    expect(badge?.path).toBeTruthy()
    expect(badge?.viewBox).toBe('0 0 24 24')

    expect(normalizeOrigin('mail.example.com/inbox')).toBe('https://mail.example.com')
    expect(normalizeOrigin('')).toBe(DEFAULT_MAIL_ORIGIN)
  })
})
