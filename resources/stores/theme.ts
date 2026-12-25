/**
 * Light/dark/auto color mode store for Mail, synced with `app.colorMode` in
 * `config/ui.ts` via `window.__STX_COLOR_MODE__`.
 *
 * Mirrors BugHQ's `resources/stores/theme.ts`: no options are passed to
 * `useColorMode()` so the pre-paint boot script and client runtime always agree
 * on the storage key (`mail_theme`) and attribute (`data-theme`).
 */
const { useColorMode, state, onDestroy } = window.stx

export const useTheme = defineStore('theme', () => {
  const cm = useColorMode()
  const theme = state(cm.mode)
  const preference = state(cm.preference ?? 'auto')

  const stop = cm.subscribe(() => {
    theme.set(cm.mode)
    preference.set(cm.preference ?? 'auto')
  })
  onDestroy(stop)

  function setMode(next: 'auto' | 'light' | 'dark'): void {
    cm.set(next)
    theme.set(cm.mode)
    preference.set(cm.preference ?? next)
  }

  function toggle(): void {
    setMode(cm.mode === 'dark' ? 'light' : 'dark')
  }

  function isDark(): boolean {
    return theme() === 'dark'
  }

  return { theme, preference, setMode, toggle, isDark }
})
