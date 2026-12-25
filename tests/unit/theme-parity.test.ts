import { describe, expect, test } from 'bun:test'
import { saveTheme } from '../../app/Actions/SaveThemeAction'
import {
  isThemeId,
  MAIL_BRAND_TOKENS,
  resolveThemeIds,
  swatchPreviewCss,
  THEME_COOKIES,
  THEME_DEFAULTS,
  themeCards,
  themeCookie,
  themeCss,
  themeHead,
  themeStyleTag,
  themeTokens,
} from '../../app/Support/web-theme'
import { MAIL_DESKTOP_DEFAULTS } from '../../resources/native/desktop/appearance'

function luminance(hex: string): number {
  const clean = hex.replace('#', '')
  const channels = [0, 2, 4].map((offset) => {
    const v = Number.parseInt(clean.slice(offset, offset + 2), 16) / 255
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!
}

function contrastRatio(a: string, b: string): number {
  const la = luminance(a)
  const lb = luminance(b)
  const [hi, lo] = la > lb ? [la, lb] : [lb, la]
  return (hi + 0.05) / (lo + 0.05)
}

describe('Rex 41-theme web & desktop parity', () => {
  test('web and native desktop share the exact same default light and dark Rex palettes', () => {
    expect(THEME_DEFAULTS).toEqual(MAIL_DESKTOP_DEFAULTS)
  })

  test('exposes all 41 Rex palettes (14 light and 27 dark) with defaults listed first', () => {
    const light = themeCards('light', THEME_DEFAULTS.light)
    const dark = themeCards('dark', THEME_DEFAULTS.dark)
    expect(light).toHaveLength(14)
    expect(dark).toHaveLength(27)
    expect(light[0]?.id).toBe(THEME_DEFAULTS.light)
    expect(light[0]?.isDefault).toBe(true)
    expect(light[0]?.isOn).toBe(true)
    expect(dark[0]?.id).toBe(THEME_DEFAULTS.dark)
    expect(dark[0]?.isDefault).toBe(true)
    expect(dark[0]?.isOn).toBe(true)
  })

  test('default light and dark brand tokens meet WCAG 2.2 AA contrast (>= 4.5:1)', () => {
    for (const scheme of ['light', 'dark'] as const) {
      const t = MAIL_BRAND_TOKENS[scheme]
      expect(contrastRatio(t.ink, t.paper)).toBeGreaterThanOrEqual(7)
      expect(contrastRatio(t.ink, t.surface)).toBeGreaterThanOrEqual(7)
      expect(contrastRatio(t.muted, t.paper)).toBeGreaterThanOrEqual(4.5)
      expect(contrastRatio(t.muted, t.surface)).toBeGreaterThanOrEqual(4.5)
      expect(contrastRatio(t.accent, t.paper)).toBeGreaterThanOrEqual(4.5)
      expect(contrastRatio(t.accent, t.surface)).toBeGreaterThanOrEqual(4.5)
      expect(contrastRatio(t.buttonInk, t.button)).toBeGreaterThanOrEqual(4.5)
      expect(contrastRatio(t.error, t.surface)).toBeGreaterThanOrEqual(4.5)
    }
  })

  test('resolves cookie preferences safely and falls back on unknown IDs', () => {
    expect(resolveThemeIds(undefined)).toEqual(THEME_DEFAULTS)
    expect(resolveThemeIds({
      [THEME_COOKIES.light]: 'alpine-milk',
      [THEME_COOKIES.dark]: 'oxblood-library',
    })).toEqual({ light: 'alpine-milk', dark: 'oxblood-library' })
    expect(resolveThemeIds({
      [THEME_COOKIES.light]: 'not-a-real-theme',
      [THEME_COOKIES.dark]: 'also-invalid',
    })).toEqual(THEME_DEFAULTS)
    expect(isThemeId('light', 'oxblood-library')).toBe(false)
    expect(isThemeId('dark', 'oxblood-library')).toBe(true)
  })

  test('generates CSS custom properties, head metas, and swatch rules for every palette', () => {
    const css = themeCss({ light: 'alpine-milk', dark: 'oxblood-library' })
    expect(css).toContain(':root {')
    expect(css).toContain('@media (prefers-color-scheme: dark)')
    expect(css).toContain(':root[data-theme="dark"]')
    expect(css).toContain(':root[data-theme="light"]')
    expect(themeTokens('light', 'alpine-milk')['--paper']).toBeTruthy()
    expect(themeStyleTag(undefined, { includeSwatches: true })).toContain('[data-theme-swatch="cobalt-foundry"]')
    expect(swatchPreviewCss()).toContain('[data-theme-swatch="ivory-gallery"]')
    expect(themeHead(undefined).meta).toHaveLength(3)
    expect(themeCookie('dark', 'oxblood-library', true)).toContain('mail_theme_dark=oxblood-library')
    expect(themeCookie('dark', 'oxblood-library', true)).toContain('; secure')
  })

  test('saveTheme validates origin, scheme, and theme ID and sets persistent cookie', async () => {
    const form = new FormData()
    form.set('scheme', 'dark')
    form.set('theme', 'oxblood-library')
    form.set('returnTo', '/appearance')
    const req = new Request('https://mail.stacksjs.com/api/theme', {
      method: 'POST',
      headers: { origin: 'https://mail.stacksjs.com' },
      body: form,
    })
    const res = await saveTheme(req as any)
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('/appearance')
    expect(res.headers.get('set-cookie')).toContain('mail_theme_dark=oxblood-library')

    const crossOrigin = await saveTheme(new Request('https://mail.stacksjs.com/api/theme', {
      method: 'POST',
      headers: { origin: 'https://evil.example' },
      body: form,
    }) as any)
    expect(crossOrigin.status).toBe(403)

    const badTheme = await saveTheme(new Request('https://mail.stacksjs.com/api/theme', {
      method: 'POST',
      headers: { 'origin': 'https://mail.stacksjs.com', 'content-type': 'application/json' },
      body: JSON.stringify({ scheme: 'dark', theme: 'does-not-exist' }),
    }) as any)
    expect(badTheme.status).toBe(422)
  })
})
