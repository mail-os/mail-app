import type { DesktopScheme } from '@stacksjs/stx/native/desktop'

function craftHandle(): Record<string, any> | null {
  return (globalThis as Record<string, any>).craft ?? null
}

function nativeBridge(): Record<string, any> | null {
  return (globalThis as Record<string, any>).__stxNativeBridge ?? null
}

export function readCraftStorage(key: string): string | null {
  try {
    const craft = craftHandle()
    if (typeof craft?.storage?.getSync === 'function') {
      const val = craft.storage.getSync(key)
      if (typeof val === 'string' && val.length > 0)
        return val
      if (val && typeof val === 'object')
        return JSON.stringify(val)
    }
    if (typeof craft?.storage?.get === 'function') {
      const val = craft.storage.get(key)
      if (typeof val === 'string' && val.length > 0)
        return val
    }
    if (typeof localStorage !== 'undefined')
      return localStorage.getItem(key)
  }
  catch {}
  return null
}

export function writeCraftStorage(key: string, value: string): void {
  try {
    const craft = craftHandle()
    if (typeof craft?.storage?.setSync === 'function')
      craft.storage.setSync(key, value)
    else if (typeof craft?.storage?.set === 'function')
      craft.storage.set(key, value)
    if (typeof localStorage !== 'undefined')
      localStorage.setItem(key, value)
  }
  catch {}
}

export function getAppVersionLabel(): string {
  const bridge = nativeBridge()
  const ver = String(bridge?.appVersion ?? '').trim()
  const build = String(bridge?.appBuild ?? '').trim()
  if (ver && build)
    return `${ver} (${build})`
  return ver || '0.1.0'
}

export function getInitialWindowParam(key: string): string {
  try {
    const params = (globalThis as Record<string, any>).__stxNativeParams
    if (params && typeof params === 'object' && params[key] != null)
      return String(params[key])
  }
  catch {}
  return ''
}

export function desktopScheme(): DesktopScheme {
  try {
    const current = craftHandle()?.desktop?.appearance?.scheme?.()
      ?? nativeBridge()?.colorScheme
    if (current === 'dark' || current === 'light')
      return current
  }
  catch {}
  return 'light'
}

export function onDesktopScheme(cb: (scheme: DesktopScheme) => void): () => void {
  try {
    const sub = craftHandle()?.desktop?.onAppearanceChange
    if (typeof sub === 'function')
      return sub((next: string) => cb(next === 'dark' ? 'dark' : 'light'))
  }
  catch {}
  return () => {}
}

export function onDesktopCommand(cb: (id: string) => void): () => void {
  try {
    const sub = craftHandle()?.desktop?.onCommand
    if (typeof sub === 'function')
      return sub(cb)
  }
  catch {}
  return () => {}
}

export function onDesktopMessage(cb: (payload: Record<string, unknown>) => void): () => void {
  try {
    const sub = craftHandle()?.desktop?.onMessage
    if (typeof sub === 'function')
      return sub((msg: unknown) => {
        if (msg && typeof msg === 'object')
          cb(msg as Record<string, unknown>)
      })
  }
  catch {}
  return () => {}
}

export function notifyOtherWindows(payload: Record<string, unknown>): void {
  try {
    const post = craftHandle()?.desktop?.post
    if (typeof post === 'function')
      void post(payload)
  }
  catch {}
}

export async function setNativeAppearance(mode: 'system' | 'light' | 'dark'): Promise<void> {
  try {
    const native = craftHandle()?.desktop?.appearance
    if (typeof native?.get !== 'function' || typeof native?.set !== 'function')
      return
    if (await native.get() === mode)
      return
    await native.set(mode)
    setTimeout(() => void native.set(mode), 300)
  }
  catch {}
}

export function setNativeAppMenus(menus: Array<Record<string, unknown>>): void {
  try {
    const setMenus = craftHandle()?.desktop?.setMenus
    if (typeof setMenus === 'function')
      void setMenus(menus)
  }
  catch {}
}

export function openNativeSettingsWindow(pane?: string): boolean {
  try {
    const desktop = craftHandle()?.desktop
    if (typeof desktop?.openWindow === 'function') {
      void desktop.openWindow({
        name: 'settings',
        route: 'Settings',
        title: 'Mail Settings',
        titlebarStyle: 'transparent',
        width: 760,
        height: 580,
        minWidth: 640,
        minHeight: 460,
        ...(pane ? { params: { pane } } : {}),
      })
      return true
    }
  }
  catch {}
  return false
}

export function copyToClipboard(text: string): boolean {
  try {
    const clipboard = craftHandle()?.clipboard
    if (typeof clipboard?.writeText === 'function') {
      void clipboard.writeText(text)
      return true
    }
    if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
      void navigator.clipboard.writeText(text)
      return true
    }
  }
  catch {}
  return false
}

export function openExternalUrl(url: string): boolean {
  try {
    const open = craftHandle()?.desktop?.openExternal ?? craftHandle()?.shell?.openExternal
    if (typeof open === 'function') {
      void open(url)
      return true
    }
  }
  catch {}
  return false
}

export function scheduleDesktopTimeout(fn: () => void, ms: number): () => void {
  const id = setTimeout(fn, ms)
  return () => clearTimeout(id)
}

export function startDesktopPolling(fn: () => void, ms: number): () => void {
  const id = setInterval(fn, ms)
  return () => clearInterval(id)
}
