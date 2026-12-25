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
        sidebarBackground: 'color(display-p3 0.992 0.994 0.998)',
        paneBackground: 'color(display-p3 0.996 0.997 0.999)',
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

export const SIDEBAR_ICON_PATHS: Readonly<Record<string, string>> = {
  'inbox': 'M3 7a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z M3 7l9 6 9-6',
  'starred': 'M12 3l2.9 5.9 6.5.9-4.7 4.6 1.1 6.5L12 17.8 6.2 20.9l1.1-6.5L2.6 9.8l6.5-.9L12 3z',
  'snoozed': 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z M12 6v6l4 2',
  'scheduled': 'M8 2v4 M16 2v4 M3 10h18 M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z',
  'drafts': 'M12 20h9 M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z',
  'sent': 'M22 2L11 13 M22 2l-7 20-4-9-9-4 20-7z',
  'archive': 'M3 6h18v4H3z M5 10h14v9a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-9z M10 14h4',
  'junk': 'M12 2l8 4v6c0 5-3.4 9.7-8 11-4.6-1.3-8-6-8-11V6l8-4z M12 8v5 M12 16h.01',
  'trash': 'M4 7h16 M9 7V4h6v3 M7 7l1 13h8l1-13',
  'console': 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z M3 12h18 M12 3a14 14 0 0 1 0 18 M12 3a14 14 0 0 0 0 18',
  'self-host': 'M4 6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v4H4V6z M4 14h16v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-4z M8 7h.01 M8 17h.01',
  'accounts': 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2 M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z M22 21v-2a4 4 0 0 0-3-3.87 M16 3.13a4 4 0 0 1 0 7.75',
  'general': 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1',
  'interface': 'M4 5h16v14H4z M9 5v14',
  'themes': 'M12 3a9 9 0 0 0 0 18h1.5a2.5 2.5 0 0 0 0-5H12a2 2 0 0 1 0-4h6a3 3 0 0 0 3-3 6 6 0 0 0-9-6z',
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
  return appearance.sidebarBadge(path, scheme, themeId, { mode })
}
