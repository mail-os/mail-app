import type {
  DesktopAppearanceMode,
  DesktopScheme,
  DesktopShortcutHintMode,
  DesktopSidebarBadge,
  DesktopSidebarIconMode,
  DesktopSidebarPosition,
  DesktopSurfaceTheme,
} from '@stacksjs/stx/native/desktop'
import { createDesktopAppearance } from '@stacksjs/stx/native/desktop'
import { notifyOtherWindows, readCraftStorage, writeCraftStorage } from '../desktop-sync'

export type Scheme = DesktopScheme

/** Must stay in lockstep with `THEME_DEFAULTS` in `app/Support/web-theme.ts`. */
export const MAIL_DESKTOP_DEFAULTS = { light: 'ivory-gallery', dark: 'cobalt-foundry' } as const

const appearance = createDesktopAppearance({
  storagePrefix: 'mail',
  defaults: MAIL_DESKTOP_DEFAULTS,
  surfaces: 'wash',
  brand: {
    badge: {
      light: { top: '#2576d6', middle: '#075bb6', bottom: '#064d9a', edge: '#043873' },
      dark: { top: '#2b7de0', middle: '#1766c8', bottom: '#1151a3', edge: '#0a3369' },
    },
    colors: {
      light: {
        accent: 'color(display-p3 0.03 0.36 0.71)',
        accentSolid: 'color(display-p3 0.03 0.36 0.71)',
        accentOnSolid: 'color(display-p3 1 1 1)',
        accentContainer: 'color(display-p3 0.91 0.95 0.99)',
        accentBorder: 'color(display-p3 0.03 0.36 0.71 / 0.24)',
        // Neutral Rex light chrome: translucent vibrancy canvas beside a clean floating pane.
        sidebarBackground: 'color(display-p3 0.996 0.996 0.996)',
        paneBackground: 'color(display-p3 0.992 0.992 0.992)',
      },
      dark: {
        accent: 'color(display-p3 0.55 0.74 1)',
        accentSolid: 'color(display-p3 0.09 0.40 0.78)',
        accentOnSolid: 'color(display-p3 1 1 1)',
        accentContainer: 'color(display-p3 0.10 0.18 0.28)',
        accentBorder: 'color(display-p3 0.55 0.74 1 / 0.26)',
      },
    },
  },
  readStorage: readCraftStorage,
  writeStorage: writeCraftStorage,
  notifyOtherWindows,
})

export const defaultThemes = appearance.defaults
export const paletteFor = appearance.paletteFor
export const themeOptions = appearance.themeOptions
export const themeSwatches = appearance.themeSwatches
export const selectedTheme = appearance.selectedTheme
export const selectTheme = appearance.selectTheme
export const desktopTheme = appearance.desktopTheme
export const desktopThemeCss = appearance.cssVariables
export const interfaceOptions = appearance.interfaceOptions
export const sidebarIconModeOptions = appearance.sidebarIconModeOptions
export const selectedSidebarIconMode = appearance.selectedSidebarIconMode
export const selectSidebarIconMode = appearance.selectSidebarIconMode
export const selectedAppearanceMode = appearance.selectedAppearanceMode
export const selectAppearanceMode = appearance.selectAppearanceMode
export const selectedExtendedPalette = appearance.selectedExtendedPalette
export const selectExtendedPalette = appearance.selectExtendedPalette
export const selectedShortcutHintMode = appearance.selectedShortcutHintMode
export const selectShortcutHintMode = appearance.selectShortcutHintMode
export const selectedTintWindow = appearance.selectedTintWindow
export const selectTintWindow = appearance.selectTintWindow
export const selectedCompactSidebar = appearance.selectedCompactSidebar
export const selectCompactSidebar = appearance.selectCompactSidebar
export const selectedSidebarPosition = appearance.selectedSidebarPosition
export const selectSidebarPosition = appearance.selectSidebarPosition

export type {
  DesktopAppearanceMode,
  DesktopShortcutHintMode,
  DesktopSidebarBadge,
  DesktopSidebarIconMode,
  DesktopSidebarPosition,
  DesktopSurfaceTheme,
}

/**
 * Clean, high-legibility 24x24 geometric paths tuned for 10x10 pt Retina badges
 * (no microscopic dots or overcrowded parallel strokes).
 */
export const SIDEBAR_ICON_PATHS: Readonly<Record<string, string>> = {
  'briefing': 'M12 3.5v2.5 M12 18v2.5 M5.5 5.5l1.8 1.8 M16.7 16.7l1.8 1.8 M3.5 12H6 M18 12h2.5 M5.5 18.5l1.8-1.8 M16.7 7.3l1.8-1.8 M12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z',
  'inbox': 'M3.5 7.5A2 2 0 0 1 5.5 5.5h13a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2v-9z M4 8l8 5.5L20 8',
  'starred': 'M12 3.5l2.6 5.4 5.9.8-4.3 4.2 1 5.9L12 17l-5.2 2.8 1-5.9-4.3-4.2 5.9-.8L12 3.5z',
  'set-aside': 'M6 4.5h12a1.5 1.5 0 0 1 1.5 1.5v14L12 16l-7.5 4V6A1.5 1.5 0 0 1 6 4.5z',
  'snoozed': 'M12 20.5a8.5 8.5 0 1 0 0-17 8.5 8.5 0 0 0 0 17z M12 7.5V12l3.5 2',
  'scheduled': 'M5 5.5h14a1.5 1.5 0 0 1 1.5 1.5v12a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 19V7A1.5 1.5 0 0 1 5 5.5z M8 3.5v4 M16 3.5v4 M3.5 10.5h17',
  'feed': 'M4.5 5.5h15v13h-15z M8 9.5h8 M8 13.5h8 M8 17h5',
  'paper-trail': 'M6 3.5h12v17l-3-2-3 2-3-2-3 2v-17z M9 8.5h6 M9 12.5h6',
  'files': 'M14 3.5H6.5A1.5 1.5 0 0 0 5 5v14a1.5 1.5 0 0 0 1.5 1.5h11A1.5 1.5 0 0 0 19 19V8.5L14 3.5z M14 3.5v5h5',
  'subscriptions': 'M4.5 6.5h15 M4.5 12h15 M4.5 17.5h9 M16.5 15.5l3 3 M19.5 15.5l-3 3',
  'drafts': 'M16.5 4a2.1 2.1 0 0 1 3 3L8.5 18l-4 1 1-4L16.5 4z',
  'sent': 'M20.5 4L10.5 14 M20.5 4l-6.5 16.5-3.5-7-7-3.5L20.5 4z',
  'archive': 'M3.5 5.5h17v4h-17z M5.5 9.5h13v8.5a1.5 1.5 0 0 1-1.5 1.5H7a1.5 1.5 0 0 1-1.5-1.5V9.5z M10 13.5h4',
  'junk': 'M12 3.5l7.5 3.5v5c0 4.5-3 8.2-7.5 9.5-4.5-1.3-7.5-5-7.5-9.5V7L12 3.5z M12 9v5',
  'trash': 'M4.5 7h15 M9.5 7V4.5h5V7 M7 7l1 12.5h8L17 7',
  'console': 'M12 20.5a8.5 8.5 0 1 0 0-17 8.5 8.5 0 0 0 0 17z M3.5 12h17 M12 3.5c2.6 2.5 4 5.4 4 8.5s-1.4 6-4 8.5c-2.6-2.5-4-5.4-4-8.5s1.4-6 4-8.5z',
  'self-host': 'M4.5 5.5h15v5h-15z M4.5 13.5h15v5h-15z',
  'accounts': 'M16 20v-2a3.5 3.5 0 0 0-3.5-3.5h-5A3.5 3.5 0 0 0 4 18v2 M10 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z',
  'splits': 'M3.5 5.5h7v13h-7z M13.5 5.5h7v5.5h-7z M13.5 13h7v5.5h-7z',
  'snippets': 'M4.5 4.5h15v15h-15z M8 9h8 M8 13h8 M8 17h5',
  'rules': 'M4 6.5h16 M4 12h10 M4 17.5h13 M17 10l3 2-3 2',
  'ai': 'M12 3l2.2 6.2L20.5 11.5l-6.3 2.2L12 20l-2.2-6.3L3.5 11.5l6.3-2.3L12 3z',
  'general': 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z M12 3.5v2 M12 18.5v2 M3.5 12h2 M18.5 12h2',
  'interface': 'M4 5.5h16v13H4z M9.5 5.5v13',
  'themes': 'M12 3.5a8.5 8.5 0 1 0 0 17h1.5a2.5 2.5 0 0 0 0-5H12a2 2 0 0 1 0-4h5.5a3 3 0 0 0 3-3 5.5 5.5 0 0 0-8.5-5z',
}

export function sidebarBadge(
  id: string,
  scheme: DesktopScheme,
  themeId: string,
  mode: DesktopSidebarIconMode,
): DesktopSidebarBadge | null {
  const path = SIDEBAR_ICON_PATHS[id]
  if (!path)
    return null
  return appearance.sidebarBadge(path, scheme, themeId, { mode, strokeWidth: 2.1 })
}
