/**
 * Superhuman-grade single-key & chord keyboard router + shortcut coaching.
 */

export interface KeyEventPayload {
  key?: string
  code?: string
  metaKey?: boolean
  ctrlKey?: boolean
  altKey?: boolean
  shiftKey?: boolean
}

export type ShortcutActionId =
  | 'next'
  | 'prev'
  | 'archive'
  | 'trash'
  | 'spam'
  | 'snooze'
  | 'pin'
  | 'set-aside'
  | 'toggle-read'
  | 'mute'
  | 'toggle-vip'
  | 'label-message'
  | 'move-folder'
  | 'print-thread'
  | 'reply'
  | 'reply-all'
  | 'forward'
  | 'compose'
  | 'undo'
  | 'next-split'
  | 'prev-split'
  | 'toggle-select'
  | 'palette'
  | 'ask-ai'
  | 'ai-compose'
  | 'toggle-contacts'
  | 'toggle-calendar'
  | 'toggle-briefing'
  | 'cheat-sheet'
  | 'escape'
  | 'go-inbox'
  | 'go-starred'
  | 'go-snoozed'
  | 'go-drafts'
  | 'go-sent'
  | 'go-archive'
  | 'go-set-aside'
  | 'go-feed'
  | 'go-paper-trail'
  | 'instant-intro'
  | 'send-now'
  | 'send-and-archive'
  | 'insert-snippet'
  | 'insert-times'
  | 'font-increase'
  | 'font-decrease'
  | 'font-reset'

export interface ShortcutCheatGroup {
  title: string
  items: Array<{ keys: string, label: string }>
}

export const SHORTCUT_CHEAT_SHEET: readonly ShortcutCheatGroup[] = [
  {
    title: 'Triage (Single Key)',
    items: [
      { keys: 'J / K', label: 'Next / Previous conversation' },
      { keys: 'E', label: 'Mark Done (Archive)' },
      { keys: 'H', label: 'Snooze / Remind Me' },
      { keys: 'S', label: 'Pin / Star conversation' },
      { keys: 'B', label: 'Set Aside for later' },
      { keys: 'U', label: 'Mark Read / Unread' },
      { keys: '# / ⌫', label: 'Move to Trash' },
      { keys: '!', label: 'Report Junk / Spam' },
      { keys: 'M', label: 'Mute thread' },
      { keys: 'P', label: 'Toggle VIP Priority sender' },
      { keys: 'L', label: 'Apply / Create colored Labels' },
      { keys: 'V', label: 'Move conversation to folder' },
      { keys: '⌘ P', label: 'Print / Save conversation as PDF' },
      { keys: 'Z', label: 'Global Undo last action' },
    ],
  },
  {
    title: 'Compose & AI',
    items: [
      { keys: 'C', label: 'New Message' },
      { keys: 'R / A / F', label: 'Reply / Reply All / Forward' },
      { keys: '⌘ ↵', label: 'Send email' },
      { keys: '⇧ ⌘ ↵', label: 'Send & Archive' },
      { keys: '⇧ ⌘ B', label: 'Instant Intro (move sender to Bcc)' },
      { keys: '⌘ ;', label: 'Insert Snippet template' },
      { keys: '⇧ ⌘ T', label: 'Insert Available Calendar Times' },
      { keys: '⌘ J', label: 'AI Write / Rewrite bar' },
      { keys: 'Tab', label: 'Accept AI Ghost-Text in Compose' },
    ],
  },
  {
    title: 'Navigation & Panels',
    items: [
      { keys: '⌘ K', label: 'Command Palette' },
      { keys: '⇧ ⌘ K', label: 'Ask AI across all emails' },
      { keys: 'Tab', label: 'Cycle Split Inbox tabs' },
      { keys: '⌘ .', label: 'Toggle Contact Insights sidebar' },
      { keys: '0', label: 'Toggle Calendar Agenda drawer' },
      { keys: 'G then I/S/H/D/T/A/E/F', label: 'Jump to Inbox, Starred, Snoozed, Drafts, Sent, Archive, Set Aside, Feed' },
      { keys: '?', label: 'Show / Hide Shortcut Cheat Sheet' },
    ],
  },
]

const CHORD_TIMEOUT_MS = 1000

export function createShortcutRouter() {
  let pendingChord: 'g' | null = null
  let chordAt = 0
  const coachCounts = new Map<string, number>()

  function resolve(ev: KeyEventPayload, options: {
    editingText: boolean
    composeOpen: boolean
    overlayOpen: boolean
  }): ShortcutActionId | null {
    const rawKey = String(ev.key || '')
    const lower = rawKey.toLowerCase()
    const meta = Boolean(ev.metaKey)
    const shift = Boolean(ev.shiftKey)

    if (lower === 'escape') {
      pendingChord = null
      return 'escape'
    }

    // Modifier shortcuts work even while editing text
    if (meta) {
      pendingChord = null
      if (lower === 'k' && shift)
        return 'ask-ai'
      if (lower === 'k')
        return 'palette'
      if (lower === 'j')
        return 'ai-compose'
      if (lower === '.')
        return 'toggle-contacts'
      if (lower === ';')
        return 'insert-snippet'
      if (lower === 'b' && shift)
        return 'instant-intro'
      if (lower === 't' && shift)
        return 'insert-times'
      if (lower === 'p' && !options.composeOpen)
        return 'print-thread'
      if (lower === 'enter' && shift && options.composeOpen)
        return 'send-and-archive'
      if (lower === 'enter' && options.composeOpen)
        return 'send-now'
      if (rawKey === '=' || rawKey === '+')
        return 'font-increase'
      if (rawKey === '-')
        return 'font-decrease'
      if (rawKey === '0')
        return 'font-reset'
      return null
    }

    // Never hijack bare typing when a TextInput or overlay is active
    if (options.editingText || options.composeOpen || options.overlayOpen)
      return null

    const now = Date.now()
    if (pendingChord === 'g' && now - chordAt <= CHORD_TIMEOUT_MS) {
      pendingChord = null
      if (lower === 'i')
        return 'go-inbox'
      if (lower === 's')
        return 'go-starred'
      if (lower === 'h')
        return 'go-snoozed'
      if (lower === 'd')
        return 'go-drafts'
      if (lower === 't')
        return 'go-sent'
      if (lower === 'a')
        return 'go-archive'
      if (lower === 'e')
        return 'go-set-aside'
      if (lower === 'f')
        return 'go-feed'
      if (lower === 'p')
        return 'go-paper-trail'
      return null
    }
    pendingChord = null

    if (lower === 'g') {
      pendingChord = 'g'
      chordAt = now
      return null
    }

    if (lower === 'j' || lower === 'arrowdown')
      return 'next'
    if (lower === 'k' || lower === 'arrowup')
      return 'prev'
    if (lower === 'e')
      return 'archive'
    if (lower === 'h')
      return 'snooze'
    if (lower === 's')
      return 'pin'
    if (lower === 'b')
      return 'set-aside'
    if (lower === 'u')
      return 'toggle-read'
    if (rawKey === '#' || lower === 'backspace' || lower === 'delete')
      return 'trash'
    if (rawKey === '!')
      return 'spam'
    if (lower === 'm')
      return 'mute'
    if (lower === 'p')
      return 'toggle-vip'
    if (lower === 'l')
      return 'label-message'
    if (lower === 'v')
      return 'move-folder'
    if (lower === 'r')
      return 'reply'
    if (lower === 'a')
      return 'reply-all'
    if (lower === 'f')
      return 'forward'
    if (lower === 'c')
      return 'compose'
    if (lower === 'z')
      return 'undo'
    if (lower === 'x')
      return 'toggle-select'
    if (lower === '0')
      return 'toggle-calendar'
    if (rawKey === '?')
      return 'cheat-sheet'
    if (lower === 'tab')
      return shift ? 'prev-split' : 'next-split'

    return null
  }

  /** Record shortcut usage and optionally return a coaching suffix when clicked via mouse. */
  function markMastered(key: string): void {
    coachCounts.set(key, 99)
  }

  function coachSuffix(key: string, fromMouse: boolean): string {
    if (!fromMouse) {
      markMastered(key)
      return ''
    }
    const seen = coachCounts.get(key) ?? 0
    if (seen >= 3)
      return ''
    coachCounts.set(key, seen + 1)
    return ` (Tip: press ${key})`
  }

  return { resolve, markMastered, coachSuffix }
}
