import type { DesktopConfig } from '@stacksjs/types'
import process from 'node:process'

const envVars = typeof Bun !== 'undefined' ? Bun.env : process.env
const configuredUrl = (envVars.MAIL_DESKTOP_URL || envVars.APP_URL || '').trim()
const desktopOrigin = /^https?:\/\//i.test(configuredUrl) ? configuredUrl : 'https://mail.stacksjs.com'

/**
 * Mail native desktop application (Craft + STX).
 *
 * - `macos`: Pure native Craft AppKit host (`resources/native/desktop/Main.stx`
 *   and `Settings.stx`) powered by `@stacksjs/stx/native/desktop` and the 41
 *   Rex design-token palettes.
 * - `webview`: Cross-platform Craft webview host for direct & Pantry distribution.
 */
const config: DesktopConfig = {
  macos: {
    appName: 'Mail',
    bundleId: 'org.mailos.mail',
    teamId: envVars.APPLE_TEAM_ID || '3JJRNQW6B7',
    version: envVars.MACOS_APP_VERSION || '0.1.0',
    buildNumber: envVars.APPLE_BUILD_NUMBER || '1',
    minimumSystemVersion: '13.0',
    category: 'public.app-category.productivity',
    url: desktopOrigin,
    nativeScreens: ['Main', 'Settings'],
    nativeScreensDir: 'resources/native/desktop',
    initialScreen: 'Main',
    urlSchemes: ['mailos'],
    window: {
      width: 1180,
      height: 760,
      minWidth: 920,
      minHeight: 580,
      titlebarStyle: 'transparent',
      trafficLights: [18, 18],
    },
    icon: 'resources/assets/images/app-icon.png',
    sandbox: true,
    privacy: {
      tracking: false,
      collectedDataTypes: [],
      accessedApiTypes: [
        {
          type: 'NSPrivacyAccessedAPICategoryUserDefaults',
          reasons: ['CA92.1'],
        },
      ],
    },
  },
  webview: {
    appName: 'Mail',
    appId: 'org.mailos.mail.desktop',
    version: envVars.MACOS_APP_VERSION || '0.1.0',
    description: 'Native desktop console for Mail: webmail handoff, mailboxes, custom domains, billing, and self-hosting.',
    homepage: 'https://mail.stacksjs.com',
    icon: 'resources/assets/images/app-icon.png',
    window: {
      title: 'Mail',
      width: 1200,
      height: 780,
      titlebarHidden: true,
      arguments: [
        '--frame-autosave',
        'mail-main',
        '--persistent-storage',
        '--no-web-chrome-controls',
        '--web-sidebar-material',
        '--web-sidebar-width',
        '224',
      ],
    },
    urlSchemes: ['mailos'],
    macos: {
      bundleId: 'org.mailos.mail.desktop',
      minimumSystemVersion: '15.0',
      category: 'public.app-category.productivity',
    },
    linux: {
      categories: ['Network', 'Email'],
    },
  },
}

export default config
