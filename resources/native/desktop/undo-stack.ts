/**
 * Global Undo Stack (25 entries) for instant Superhuman-style `Z` recovery
 * across Archive, Trash, Snooze, Pin, Set Aside, Read/Unread, Mute, and Gatekeeper.
 */

export interface UndoEntry {
  id: string
  label: string
  undo: () => Promise<void> | void
}

const MAX_UNDO_ENTRIES = 25

export function createUndoStack() {
  const stack: UndoEntry[] = []

  function push(label: string, undo: () => Promise<void> | void): void {
    stack.push({ id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, label, undo })
    if (stack.length > MAX_UNDO_ENTRIES)
      stack.shift()
  }

  async function popAndRun(): Promise<string | null> {
    const entry = stack.pop()
    if (!entry)
      return null
    await entry.undo()
    return entry.label
  }

  function peekLabel(): string | null {
    return stack.length > 0 ? stack[stack.length - 1]!.label : null
  }

  function size(): number {
    return stack.length
  }

  function clear(): void {
    stack.length = 0
  }

  return { push, popAndRun, peekLabel, size, clear }
}
