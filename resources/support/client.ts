import type { NativeSupportMountOptions, SupportBrowser } from '@stacksjs/support/browser'
import { mountNativeSupport } from '@stacksjs/support/browser'

interface HostedSupport extends SupportBrowser {
  boot: (options: Parameters<SupportBrowser['boot']>[0] & {
    externalLauncher?: HTMLElement
    resumeAnonymousSession?: boolean
  }) => Promise<void>
}

interface SupportProject {
  project: string
  endpoint: string
  loaderUrl: string
}

async function loadSupport(project: SupportProject): Promise<{ createSupport: (options: { container: HTMLElement, inline: boolean }) => HostedSupport }> {
  return await import(/* @vite-ignore */ project.loaderUrl)
}

export async function openGuestSupport(project: SupportProject, container: HTMLElement, launcher: HTMLElement, signal: AbortSignal): Promise<void> {
  const module = await loadSupport(project)
  signal.throwIfAborted()
  const support = module.createSupport({ container, inline: true })
  const shutdown = () => support.shutdown()
  signal.addEventListener('abort', shutdown, { once: true })
  try {
    await support.boot({ project: project.project, endpoint: project.endpoint, externalLauncher: launcher, resumeAnonymousSession: true })
    signal.throwIfAborted()
    support.open()
  }
  catch (error) {
    signal.removeEventListener('abort', shutdown)
    shutdown()
    throw error
  }
}

export function openAccountSupport(project: SupportProject, container: HTMLElement, launcher: HTMLElement,
  auth: Pick<NativeSupportMountOptions, 'getToken' | 'getCsrfToken' | 'fetch'>, unavailable: () => void) {
  return mountNativeSupport(container, {
    ...auth,
    onError: unavailable,
    async load() {
      const module = await loadSupport(project)
      return {
        createSupport() {
          const support = module.createSupport({ container, inline: true })
          return {
            ...support,
            async boot(options) {
              if (!options.endpoint || new URL(options.endpoint).origin !== project.endpoint || options.project !== project.project)
                throw new Error('Support project changed.')
              await support.boot({ ...options, externalLauncher: launcher })
              support.open()
            },
          }
        },
      }
    },
  })
}
