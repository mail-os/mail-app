import type { DesktopScheme, DesktopThemeSwatch, RexDesktopPalette } from '@stacksjs/stx/native/desktop'
import { paletteFor, themeOptions, themeSwatches } from '@stacksjs/stx/native/desktop'

/**
 * Rex 41-theme catalog for Mail web and desktop parity.
 *
 * `@stacksjs/stx/native/desktop` ships all 41 Rex design-token palettes
 * (14 light, 27 dark). Mail pairs the same default light and dark themes
 * across web and its native macOS Craft app, with a unit test enforcing
 * lockstep parity between both surfaces.
 *
 * Theme preferences live in two lightweight cookies (`mail_theme_light`,
 * `mail_theme_dark`), so the server prints the active palette on first paint
 * with zero flash. Light/dark/auto switching is coordinated by STX's
 * `app.colorMode` (`useColorMode`).
 */
export const THEME_DEFAULTS = { light: 'ivory-gallery', dark: 'cobalt-foundry' } as const

export const THEME_COOKIES: Record<DesktopScheme, string> = {
  light: 'mail_theme_light',
  dark: 'mail_theme_dark',
}

/** One year, in seconds. Display preference only, never a session credential. */
export const THEME_COOKIE_MAX_AGE = 60 * 60 * 24 * 365

/**
 * Mail's signature WCAG 2.2 AA verified cobalt identity on its default Light
 * (`ivory-gallery`) and Dark (`cobalt-foundry`) palettes. Any other Rex theme
 * keeps its own native palette accents and surfaces.
 */
export const MAIL_BRAND_TOKENS = {
  light: {
    paper: '#f5f7fa',
    surface: '#ffffff',
    surfaceSubtle: '#edf1f7',
    ink: '#172338',
    muted: '#4c5c72',
    line: '#cad4e2',
    controlBorder: '#888e98',
    accent: '#075bb6',
    accentSoft: '#e7f1fc',
    button: '#075bb6',
    buttonHover: '#064d9a',
    buttonInk: '#ffffff',
    ok: '#146c43',
    error: '#842417',
    frameShadow: '#182c4810',
  },
  dark: {
    paper: '#191b20',
    surface: '#23272f',
    surfaceSubtle: '#1e2229',
    ink: '#eff2f7',
    muted: '#b1bac9',
    line: '#363b45',
    controlBorder: '#6a727e',
    accent: '#8cbdff',
    accentSoft: '#1a2e47',
    button: '#1766c8',
    buttonHover: '#1a69ce',
    buttonInk: '#ffffff',
    ok: '#5dd39e',
    error: '#ffad9d',
    frameShadow: '#00000035',
  },
} as const

const KNOWN: Record<DesktopScheme, Set<string>> = {
  light: new Set(themeOptions('light').map(o => o.value)),
  dark: new Set(themeOptions('dark').map(o => o.value)),
}

/** True when `id` is a valid Rex catalog theme for `scheme`. */
export function isThemeId(scheme: DesktopScheme, id: unknown): id is string {
  return typeof id === 'string' && KNOWN[scheme].has(id)
}

/** Resolve light/dark theme IDs from a cookie map, falling back to Mail defaults. */
export function resolveThemeIds(cookies: Record<string, string | undefined> | undefined): Record<DesktopScheme, string> {
  const light = cookies?.[THEME_COOKIES.light]
  const dark = cookies?.[THEME_COOKIES.dark]
  return {
    light: isThemeId('light', light) ? light : THEME_DEFAULTS.light,
    dark: isThemeId('dark', dark) ? dark : THEME_DEFAULTS.dark,
  }
}

/** Resolve a palette for one scheme, applying Mail's cobalt identity on default themes. */
export function webPalette(scheme: DesktopScheme, id: string): RexDesktopPalette {
  const p = paletteFor(scheme, id, THEME_DEFAULTS)
  if (scheme === 'light' && id === THEME_DEFAULTS.light) {
    return {
      ...p,
      accent: MAIL_BRAND_TOKENS.light.accent,
      accentSolid: MAIL_BRAND_TOKENS.light.button,
      accentOnSolid: MAIL_BRAND_TOKENS.light.buttonInk,
      accentContainer: MAIL_BRAND_TOKENS.light.accentSoft,
    }
  }
  if (scheme === 'dark' && id === THEME_DEFAULTS.dark) {
    return {
      ...p,
      accent: MAIL_BRAND_TOKENS.dark.accent,
      accentSolid: MAIL_BRAND_TOKENS.dark.button,
      accentOnSolid: MAIL_BRAND_TOKENS.dark.buttonInk,
      accentContainer: MAIL_BRAND_TOKENS.dark.accentSoft,
    }
  }
  return p
}

/** Map a Rex palette (or Mail's WCAG-verified default) onto Mail's CSS custom properties. */
export function themeTokens(scheme: DesktopScheme, id: string): Record<string, string> {
  if (scheme === 'light' && id === THEME_DEFAULTS.light) {
    const t = MAIL_BRAND_TOKENS.light
    return {
      'color-scheme': 'light',
      '--paper': t.paper,
      '--surface': t.surface,
      '--surface-subtle': t.surfaceSubtle,
      '--ink': t.ink,
      '--muted': t.muted,
      '--line': t.line,
      '--control-border': t.controlBorder,
      '--accent': t.accent,
      '--accent-soft': t.accentSoft,
      '--button': t.button,
      '--button-hover': t.buttonHover,
      '--button-ink': t.buttonInk,
      '--ok': t.ok,
      '--error': t.error,
      '--frame-shadow': t.frameShadow,
      '--stx-panel': t.surface,
      '--stx-line': t.line,
      '--stx-fg': t.ink,
      '--stx-fg-muted': t.muted,
      '--stx-accent': t.accent,
      '--stx-accent-solid': t.button,
      '--stx-accent-solid-hover': t.buttonHover,
      '--stx-accent-ink': t.buttonInk,
      '--stx-link': t.accent,
      '--stx-link-hover': t.buttonHover,
    }
  }

  if (scheme === 'dark' && id === THEME_DEFAULTS.dark) {
    const t = MAIL_BRAND_TOKENS.dark
    return {
      'color-scheme': 'dark',
      '--paper': t.paper,
      '--surface': t.surface,
      '--surface-subtle': t.surfaceSubtle,
      '--ink': t.ink,
      '--muted': t.muted,
      '--line': t.line,
      '--control-border': t.controlBorder,
      '--accent': t.accent,
      '--accent-soft': t.accentSoft,
      '--button': t.button,
      '--button-hover': t.buttonHover,
      '--button-ink': t.buttonInk,
      '--ok': t.ok,
      '--error': t.error,
      '--frame-shadow': t.frameShadow,
      '--stx-panel': t.surface,
      '--stx-line': t.line,
      '--stx-fg': t.ink,
      '--stx-fg-muted': t.muted,
      '--stx-accent': t.accent,
      '--stx-accent-solid': t.button,
      '--stx-accent-solid-hover': t.buttonHover,
      '--stx-accent-ink': t.buttonInk,
      '--stx-link': t.accent,
      '--stx-link-hover': t.accent,
    }
  }

  const p = webPalette(scheme, id)
  const dark = p.appearance === 'dark'
  const buttonHover = `color-mix(in oklab, ${p.accentSolid} 88%, ${dark ? 'white' : 'black'})`
  return {
    'color-scheme': p.appearance,
    '--paper': p.terminalBackground,
    '--surface': p.surfaceRaised,
    '--surface-subtle': `color-mix(in oklab, ${p.content} ${dark ? 5 : 4}%, ${p.surfaceRaised})`,
    '--ink': p.content,
    '--muted': p.contentSecondary,
    '--line': p.strokeSubtle,
    '--control-border': p.stroke,
    '--accent': p.accent,
    '--accent-soft': p.accentContainer,
    '--button': p.accentSolid,
    '--button-hover': buttonHover,
    '--button-ink': p.accentOnSolid,
    '--ok': p.success,
    '--error': p.danger,
    '--frame-shadow': dark ? '#00000045' : '#182c4814',
    '--stx-panel': p.surfaceRaised,
    '--stx-line': p.strokeSubtle,
    '--stx-fg': p.content,
    '--stx-fg-muted': p.contentSecondary,
    '--stx-accent': p.accent,
    '--stx-accent-solid': p.accentSolid,
    '--stx-accent-solid-hover': buttonHover,
    '--stx-accent-ink': p.accentOnSolid,
    '--stx-link': p.accent,
    '--stx-link-hover': buttonHover,
  }
}

function cssBlock(selector: string, tokens: Record<string, string>): string {
  const body = Object.entries(tokens).map(([k, v]) => `${k}: ${v};`).join(' ')
  return `${selector} { ${body} }`
}

/** Generate CSS rules for the chosen light/dark pair, supporting system & explicit data-theme. */
export function themeCss(ids: Record<DesktopScheme, string>): string {
  const light = themeTokens('light', ids.light)
  const dark = themeTokens('dark', ids.dark)
  return [
    cssBlock(':root', light),
    `@media (prefers-color-scheme: dark) { ${cssBlock(':root:not([data-theme="light"])', dark)} }`,
    cssBlock(':root[data-theme="dark"]', dark),
    cssBlock(':root[data-theme="light"]', light),
  ].join('\n')
}

/**
 * Generate swatch preview CSS rules keyed by `[data-theme-swatch="<id>"]`.
 * Keeping swatch colors inside the stylesheet avoids inline `style="..."`
 * attributes in STX templates while rendering all 41 Rex palettes accurately.
 */
export function swatchPreviewCss(): string {
  const rules: string[] = []
  for (const scheme of ['light', 'dark'] as const) {
    for (const s of themeSwatches(scheme, THEME_DEFAULTS)) {
      const accent = scheme === 'light' && s.id === THEME_DEFAULTS.light
        ? MAIL_BRAND_TOKENS.light.accent
        : scheme === 'dark' && s.id === THEME_DEFAULTS.dark
          ? MAIL_BRAND_TOKENS.dark.accent
          : s.accentSolid
      rules.push(cssBlock(`[data-theme-swatch="${s.id}"]`, {
        '--sw-bg': s.backgroundHex,
        '--sw-ink': s.foregroundHex,
        '--sw-accent': accent,
        '--sw-a': s.ansi[1] ?? accent,
        '--sw-b': s.ansi[2] ?? accent,
        '--sw-c': s.ansi[4] ?? accent,
      }))
    }
  }
  return rules.join('\n')
}

export interface ThemeHead {
  meta: { 'name': string, 'content': string, 'media'?: string, 'data-stx-theme-meta': '1' }[]
}

/** `useHead()` metadata for browser chrome `theme-color` matching the chosen Rex palettes. */
export function themeHead(cookies: Record<string, string | undefined> | undefined): ThemeHead {
  const ids = resolveThemeIds(cookies)
  const lightHex = ids.light === THEME_DEFAULTS.light
    ? MAIL_BRAND_TOKENS.light.paper
    : paletteFor('light', ids.light, THEME_DEFAULTS).backgroundHex
  const darkHex = ids.dark === THEME_DEFAULTS.dark
    ? MAIL_BRAND_TOKENS.dark.paper
    : paletteFor('dark', ids.dark, THEME_DEFAULTS).backgroundHex

  return {
    meta: [
      { 'name': 'color-scheme', 'content': 'light dark', 'data-stx-theme-meta': '1' },
      { 'name': 'theme-color', 'content': lightHex, 'media': '(prefers-color-scheme: light)', 'data-stx-theme-meta': '1' },
      { 'name': 'theme-color', 'content': darkHex, 'media': '(prefers-color-scheme: dark)', 'data-stx-theme-meta': '1' },
    ],
  }
}

/** Token overrides as a `<style>` tag, printed raw so first paint is themed immediately. */
export function themeStyleTag(
  cookies: Record<string, string | undefined> | undefined,
  options: { includeSwatches?: boolean } = {},
): string {
  const ids = resolveThemeIds(cookies)
  const body = options.includeSwatches
    ? `${themeCss(ids)}\n${swatchPreviewCss()}`
    : themeCss(ids)
  return `<style data-mail-theme>${body}</style>`
}

export interface ThemeCard {
  id: string
  name: string
  scheme: DesktopScheme
  isDefault: boolean
  isOn: boolean
  cls: string
  pressed: 'true' | 'false'
}

/** Build picker cards for one scheme (`light` = 14, `dark` = 27), default first. */
export function themeCards(scheme: DesktopScheme, selected: string): ThemeCard[] {
  return themeSwatches(scheme, THEME_DEFAULTS).map((s: DesktopThemeSwatch) => ({
    id: s.id,
    name: s.name,
    scheme,
    isDefault: s.isDefault,
    isOn: s.id === selected,
    cls: s.id === selected ? 'mail-theme-card is-on' : 'mail-theme-card',
    pressed: s.id === selected ? 'true' : 'false',
  }))
}

/** Build the `Set-Cookie` header storing `id` for `scheme`. */
export function themeCookie(scheme: DesktopScheme, id: string, secure: boolean): string {
  return `${THEME_COOKIES[scheme]}=${encodeURIComponent(id)}; path=/; max-age=${THEME_COOKIE_MAX_AGE}; samesite=lax${secure ? '; secure' : ''}`
}
