/**
 * Light/dark/auto color mode store for Mail, synced with `app.colorMode` in
 * `config/ui.ts` via `window.__STX_COLOR_MODE__`.
 *
 * When preference is `'auto'` (the default), `data-theme` is omitted from
 * `<html>` so `@media (prefers-color-scheme: dark)` responds synchronously in
 * pure CSS with zero JS latency. Explicit `'light'` or `'dark'` overrides
 * stamp `data-theme` immediately and persist via `useColorMode()`.
 */
const { useColorMode, state, onDestroy } = window.stx

function syncExplicitAttribute(pref: string): void {
  const root = document.documentElement
  if (pref === 'light' || pref === 'dark')
    root.setAttribute('data-theme', pref)
  else
    root.removeAttribute('data-theme')
}

export const useTheme = defineStore('theme', () => {
  const cm = useColorMode()
  const theme = state(cm.mode)
  const preference = state(cm.preference ?? 'auto')

  syncExplicitAttribute(cm.preference ?? 'auto')

  const stop = cm.subscribe(() => {
    const nextPref = cm.preference ?? 'auto'
    theme.set(cm.mode)
    preference.set(nextPref)
    syncExplicitAttribute(nextPref)
  })
  onDestroy(stop)

  function setMode(next: 'auto' | 'light' | 'dark'): void {
    cm.set(next)
    const nextPref = cm.preference ?? next
    theme.set(cm.mode)
    preference.set(nextPref)
    syncExplicitAttribute(nextPref)
  }

  function toggle(): void {
    setMode(cm.mode === 'dark' ? 'light' : 'dark')
  }

  function isDark(): boolean {
    return theme() === 'dark'
  }

  return { theme, preference, setMode, toggle, isDark }
})
