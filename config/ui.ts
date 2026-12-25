import type { StxOptions as UiOptions } from '@stacksjs/stx'
import { hostedBillingConfig } from '../app/Billing/config'
import { hostedSupportProject } from '../app/Support/config'
import app from './app'

/**
 * STX Configuration for Mail
 *
 * Mirrors BugHQ's explicit STX architecture: pinned template topology, strict
 * DOM-free client validation, pre-paint `app.colorMode` bootstrap synced with
 * `useColorMode()`, and opt-in SPA routing via `data-stx-link` / `<StxLink>`.
 */
export default {
  deferScripts: true,

  inlineGeneratedCssBytes: 64 * 1024,

  root: 'resources',
  pagesDir: 'views',

  stateDir: 'storage/framework/stx',

  componentsDir: 'components',
  layoutsDir: 'views/layouts',
  partialsDir: 'partials',
  storesDir: 'stores',

  plugins: ['@stacksjs/defaults/stx-components-plugin.ts'],

  strict: {
    enabled: true,
    failOnViolation: ['local', 'dev', 'development'].includes(process.env.APP_ENV ?? ''),
    allowPatterns: [],
  },

  router: {
    container: 'main',
    interceptAllLinks: false,
  },

  defaultViews: hostedBillingConfig() || hostedSupportProject() ? undefined : false,

  defaultTitle: app.name,

  app: {
    colorMode: {
      storageKey: 'mail_theme',
      attribute: 'data-stx-color-mode',
      darkClass: null,
      initialMode: 'auto',
    },
    head: {
      title: app.name,
    },
  },

  seo: {
    enabled: true,
    socialPreview: true,
    defaultConfig: {
      title: app.name,
      description: app.description || app.name,
    },
  },
} satisfies UiOptions
