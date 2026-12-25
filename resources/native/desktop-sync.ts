import type { DesktopScheme } from '@stacksjs/stx/native/desktop'

const SYNC_INTERVAL_KEY = 'mail.native.syncIntervalSec.v1'
const MESSAGE_DENSITY_KEY = 'mail.native.messageDensity.v1'
const READER_FONT_SIZE_KEY = 'mail.native.readerFontSize.v1'

export type MessageDensity = 'comfortable' | 'compact'
export type ReaderFontSize = 'sm' | 'md' | 'lg'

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

export function getSyncIntervalSec(): number {
  const raw = readCraftStorage(SYNC_INTERVAL_KEY)
  if (raw == null)
    return 60
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 60
}

export function setSyncIntervalSec(sec: number): number {
  const clean = Math.max(0, Math.round(sec))
  writeCraftStorage(SYNC_INTERVAL_KEY, String(clean))
  notifyOtherWindows({ type: 'mail:sync-interval', sec: clean })
  return clean
}

export function getMessageDensity(): MessageDensity {
  const raw = readCraftStorage(MESSAGE_DENSITY_KEY)
  return raw === 'compact' ? 'compact' : 'comfortable'
}

export function setMessageDensity(density: MessageDensity): MessageDensity {
  const clean: MessageDensity = density === 'compact' ? 'compact' : 'comfortable'
  writeCraftStorage(MESSAGE_DENSITY_KEY, clean)
  notifyOtherWindows({ type: 'mail:reading-prefs', density: clean, fontSize: getReaderFontSize() })
  return clean
}

export function getReaderFontSize(): ReaderFontSize {
  const raw = readCraftStorage(READER_FONT_SIZE_KEY)
  return raw === 'sm' || raw === 'lg' ? raw : 'md'
}

export function setReaderFontSize(size: ReaderFontSize): ReaderFontSize {
  const clean: ReaderFontSize = size === 'sm' || size === 'lg' ? size : 'md'
  writeCraftStorage(READER_FONT_SIZE_KEY, clean)
  notifyOtherWindows({ type: 'mail:reading-prefs', density: getMessageDensity(), fontSize: clean })
  return clean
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
    const craft = craftHandle()
    const current = craft?.appearance?.colorScheme?.()
      ?? craft?.desktop?.appearance?.scheme?.()
      ?? nativeBridge()?.colorScheme
    if (current === 'dark' || current === 'light')
      return current
  }
  catch {}
  return 'light'
}

export function onDesktopScheme(cb: (scheme: DesktopScheme) => void): () => void {
  try {
    const craft = craftHandle()
    const sub = craft?.appearance?.onChange ?? craft?.desktop?.onAppearanceChange
    if (typeof sub === 'function') {
      const stop = sub((next: string) => cb(next === 'dark' ? 'dark' : 'light'))
      if (typeof stop === 'function')
        return stop
    }
  }
  catch {}
  return () => {}
}

export function onDesktopCommand(cb: (id: string) => void): () => void {
  try {
    const sub = craftHandle()?.desktop?.onCommand
    if (typeof sub === 'function') {
      const stop = sub(cb)
      if (typeof stop === 'function')
        return stop
    }
  }
  catch {}
  return () => {}
}

export function onDesktopCommandKey(cb: (held: boolean) => void): () => void {
  try {
    const sub = craftHandle()?.desktop?.onModifiers
    if (typeof sub === 'function') {
      const stop = sub((keys: { command?: boolean }) => cb(Boolean(keys?.command)))
      if (typeof stop === 'function')
        return stop
    }
  }
  catch {}
  return () => {}
}

export function onDesktopMessage(cb: (payload: Record<string, unknown>) => void): () => void {
  try {
    const sub = craftHandle()?.desktop?.onMessage
    if (typeof sub === 'function') {
      const stop = sub((msg: unknown) => {
        if (msg && typeof msg === 'object')
          cb(msg as Record<string, unknown>)
      })
      if (typeof stop === 'function')
        return stop
    }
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

export async function getLaunchAtLogin(): Promise<boolean> {
  try {
    const login = craftHandle()?.desktop?.launchAtLogin
    if (typeof login?.get === 'function')
      return (await login.get())?.enabled === true
  }
  catch {}
  return false
}

export async function setLaunchAtLogin(enabled: boolean): Promise<boolean> {
  try {
    const login = craftHandle()?.desktop?.launchAtLogin
    if (typeof login?.set === 'function')
      return (await login.set(enabled))?.enabled === true
  }
  catch {}
  return false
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
        trafficLights: [18, 18],
        width: 800,
        height: 580,
        minWidth: 700,
        minHeight: 460,
        ...(pane ? { params: { pane } } : {}),
      })
      if (pane)
        notifyOtherWindows({ type: 'mail:settings-pane', pane })
      return true
    }
  }
  catch {}
  return false
}

export function copyToClipboard(text: string): boolean {
  const value = String(text ?? '')
  if (!value)
    return false
  try {
    const clipboard = craftHandle()?.clipboard
    if (typeof clipboard?.write === 'function') {
      void clipboard.write(value)
      return true
    }
    if (typeof clipboard?.setString === 'function') {
      void clipboard.setString(value)
      return true
    }
    if (typeof clipboard?.writeText === 'function') {
      void clipboard.writeText(value)
      return true
    }
    if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
      void navigator.clipboard.writeText(value)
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

export function setDockBadge(count: number): void {
  try {
    const fn = craftHandle()?.desktop?.setBadge
    if (typeof fn === 'function')
      void fn(Math.max(0, Math.floor(count)))
  }
  catch {}
}

export function setTrayStatus(label: string): void {
  try {
    const fn = craftHandle()?.desktop?.setTrayStatus
    if (typeof fn === 'function')
      void fn({ title: label, tooltip: 'Mail' })
  }
  catch {}
}

export interface NativeContextMenuItem {
  id?: string
  label?: string
  shortcut?: string
  type?: 'separator'
  enabled?: boolean
  checked?: boolean
}

export async function showNativeContextMenu(items: NativeContextMenuItem[]): Promise<string | null> {
  try {
    const fn = craftHandle()?.desktop?.contextMenu
    if (typeof fn === 'function') {
      const chosen = await fn(items)
      return typeof chosen === 'string' && chosen.length > 0 ? chosen : null
    }
  }
  catch {}
  return null
}

export function registerGlobalShortcut(accelerator: string, cb: () => void): () => void {
  try {
    const sc = craftHandle()?.desktop?.shortcuts
    if (typeof sc?.register === 'function') {
      const stop = sc.register(accelerator, cb)
      if (typeof stop === 'function')
        return stop
      return () => {
        try {
          sc.unregister?.(accelerator)
        }
        catch {}
      }
    }
  }
  catch {}
  return () => {}
}

export function getMailUiPref<T>(key: string, fallback: T): T {
  const raw = readCraftStorage(`mail.native.ui.${key}.v1`)
  if (raw == null)
    return fallback
  try {
    return JSON.parse(raw) as T
  }
  catch {
    return fallback
  }
}

export function setMailUiPref(key: string, value: unknown): void {
  writeCraftStorage(`mail.native.ui.${key}.v1`, JSON.stringify(value))
}

