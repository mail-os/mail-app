import { escapeIcsText, exportCalendarGoogle, foldIcsLine } from '@stacksjs/calendar-api'
import { detectScheduleConflicts } from '@stacksjs/security'

export type RsvpPartstat = 'ACCEPTED' | 'TENTATIVE' | 'DECLINED'

export interface ParsedCalendarInvite {
  uid: string
  summary: string
  description: string
  location: string
  startIso: string
  endIso: string
  startMs: number
  endMs: number
  allDay: boolean
  method: string
  status: string
  sequence: number
  rrule?: string
  organizerEmail: string
  organizerName: string
  attendees: Array<{ email: string, name?: string, partstat?: string }>
  meetingUrl?: string
  googleCalendarUrl: string
}

export interface FreeTimeSlot {
  dayLabel: string
  dateIso: string
  startMs: number
  endMs: number
  formatted: string
}

const WEEKDAYS: Readonly<Record<string, number>> = {
  sun: 0,
  sunday: 0,
  mon: 1,
  monday: 1,
  tue: 2,
  tues: 2,
  tuesday: 2,
  wed: 3,
  wednesday: 3,
  thu: 4,
  thur: 4,
  thurs: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6,
}

const MONTHS: Readonly<Record<string, number>> = {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11,
}

function parseClockToken(text: string): { hours: number, minutes: number } | null {
  const trimmed = text.trim().toLowerCase()
  if (!trimmed)
    return null
  if (trimmed === 'morning')
    return { hours: 9, minutes: 0 }
  if (trimmed === 'noon' || trimmed === 'midday')
    return { hours: 12, minutes: 0 }
  if (trimmed === 'afternoon')
    return { hours: 14, minutes: 0 }
  if (trimmed === 'evening' || trimmed === 'tonight')
    return { hours: 18, minutes: 0 }
  if (trimmed === 'night')
    return { hours: 20, minutes: 0 }

  const match = trimmed.match(/^(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/)
  if (!match)
    return null
  let hours = Number(match[1])
  const minutes = match[2] ? Number(match[2]) : 0
  const meridiem = match[3]
  if (minutes < 0 || minutes > 59)
    return null
  if (meridiem === 'am') {
    if (hours < 1 || hours > 12)
      return null
    if (hours === 12)
      hours = 0
  }
  else if (meridiem === 'pm') {
    if (hours < 1 || hours > 12)
      return null
    if (hours !== 12)
      hours += 12
  }
  else if (hours < 0 || hours > 23) {
    return null
  }
  return { hours, minutes }
}

function applyClock(base: Date, clock: { hours: number, minutes: number } | null, fallbackHours = 9): Date {
  const out = new Date(base.getTime())
  if (clock)
    out.setHours(clock.hours, clock.minutes, 0, 0)
  else
    out.setHours(fallbackHours, 0, 0, 0)
  return out
}

/** Natural-language date parser matching upstream `@stacksjs/datetime` `parseNaturalDate`. */
export function parseNaturalDate(input: string, now = new Date()): Date | null {
  const raw = String(input || '').trim().toLowerCase().replace(/\s+/g, ' ')
  if (!raw)
    return null

  const relMatch = raw.match(/^(?:in\s+|\+)?(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|wk|wks|week|weeks)$/)
  if (relMatch) {
    const amount = Number(relMatch[1])
    const unit = relMatch[2]!
    if (!Number.isFinite(amount) || amount <= 0)
      return null
    const d = new Date(now.getTime())
    if (unit.startsWith('m'))
      d.setMinutes(d.getMinutes() + amount)
    else if (unit.startsWith('h'))
      d.setHours(d.getHours() + amount)
    else if (unit.startsWith('d'))
      d.setDate(d.getDate() + amount)
    else if (unit.startsWith('w'))
      d.setDate(d.getDate() + amount * 7)
    d.setSeconds(0, 0)
    return d
  }

  if (raw === 'later' || raw === 'later today') {
    const d = new Date(now.getTime() + 3 * 3_600_000)
    d.setMinutes(0, 0, 0)
    return d
  }
  if (raw === 'tonight' || raw === 'this evening') {
    const d = applyClock(now, { hours: 18, minutes: 0 })
    if (d.getTime() <= now.getTime())
      d.setHours(20, 0, 0, 0)
    return d
  }
  if (raw === 'this weekend' || raw === 'weekend') {
    const d = new Date(now.getTime())
    const daysToSat = ((6 - d.getDay()) + 7) % 7 || 7
    d.setDate(d.getDate() + daysToSat)
    return applyClock(d, { hours: 9, minutes: 0 })
  }
  if (raw === 'next week') {
    const d = new Date(now.getTime())
    const daysToMon = ((8 - d.getDay()) % 7) || 7
    d.setDate(d.getDate() + daysToMon)
    return applyClock(d, { hours: 9, minutes: 0 })
  }
  if (raw === 'next month')
    return new Date(now.getFullYear(), now.getMonth() + 1, 1, 9, 0, 0, 0)

  const dayWord = raw.match(/^(today|tomorrow|tmr|tmrw)(?:\s+(.*))?$/)
  if (dayWord) {
    const d = new Date(now.getTime())
    if (dayWord[1] !== 'today')
      d.setDate(d.getDate() + 1)
    const clock = dayWord[2] ? parseClockToken(dayWord[2]) : null
    if (dayWord[2] && !clock)
      return null
    return applyClock(d, clock, 9)
  }

  const wdMatch = raw.match(/^(?:(next|this)\s+)?(sun|sunday|mon|monday|tue|tues|tuesday|wed|wednesday|thu|thur|thurs|thursday|fri|friday|sat|saturday)(?:\s+(.*))?$/)
  if (wdMatch) {
    const qualifier = wdMatch[1]
    const targetDay = WEEKDAYS[wdMatch[2]!]!
    const clock = wdMatch[3] ? parseClockToken(wdMatch[3]) : null
    if (wdMatch[3] && !clock)
      return null
    const d = new Date(now.getTime())
    let delta = (targetDay - d.getDay() + 7) % 7
    if (delta === 0)
      delta = qualifier === 'this' ? 0 : 7
    d.setDate(d.getDate() + delta)
    const result = applyClock(d, clock, 9)
    if (result.getTime() <= now.getTime())
      result.setDate(result.getDate() + 7)
    return result
  }

  const monthMatch = raw.match(/^([a-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?(?:\s+(.*))?$/)
  if (monthMatch && monthMatch[1]! in MONTHS) {
    const month = MONTHS[monthMatch[1]!]!
    const day = Number(monthMatch[2])
    const explicitYear = monthMatch[3] ? Number(monthMatch[3]) : undefined
    const clock = monthMatch[4] ? parseClockToken(monthMatch[4]) : null
    if (monthMatch[4] && !clock)
      return null
    if (day < 1 || day > 31)
      return null
    const year = explicitYear ?? now.getFullYear()
    const d = applyClock(new Date(year, month, day, 9, 0, 0, 0), clock, 9)
    if (d.getMonth() !== month || d.getDate() !== day)
      return null
    if (!explicitYear && d.getTime() <= now.getTime())
      d.setFullYear(year + 1)
    return d
  }

  const isoMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})(?:[\st]+(.*))?$/)
  if (isoMatch) {
    const year = Number(isoMatch[1])
    const month = Number(isoMatch[2]) - 1
    const day = Number(isoMatch[3])
    const clock = isoMatch[4] ? parseClockToken(isoMatch[4]) : null
    if (isoMatch[4] && !clock)
      return null
    const d = applyClock(new Date(year, month, day, 9, 0, 0, 0), clock, 9)
    if (d.getFullYear() !== year || d.getMonth() !== month || d.getDate() !== day)
      return null
    return d
  }

  const bareClock = parseClockToken(raw)
  if (bareClock) {
    const d = applyClock(now, bareClock)
    if (d.getTime() <= now.getTime())
      d.setDate(d.getDate() + 1)
    return d
  }
  return null
}

function unfoldIcsLines(raw: string): string[] {
  const lines = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
  const out: string[] = []
  for (const line of lines) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && out.length > 0)
      out[out.length - 1] += line.slice(1)
    else if (line.length > 0)
      out.push(line)
  }
  return out
}

function unescapeIcs(val: string): string {
  return val.replace(/\\n/gi, '\n').replace(/\\,/g, ',').replace(/\\;/g, ';').replace(/\\\\/g, '\\')
}

function parseIcsStamp(raw: string, params: Record<string, string>): { ms: number, iso: string, allDay: boolean } {
  const clean = raw.trim()
  if (params.VALUE?.toUpperCase() === 'DATE' || /^\d{8}$/.test(clean)) {
    const m = clean.match(/^(\d{4})(\d{2})(\d{2})/)
    if (m) {
      const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])))
      return { ms: d.getTime(), iso: d.toISOString(), allDay: true }
    }
  }
  const m = clean.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?/i)
  if (m) {
    const d = m[7]
      ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])))
      : new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]))
    return { ms: d.getTime(), iso: d.toISOString(), allDay: false }
  }
  const ms = Date.parse(clean)
  const safe = Number.isFinite(ms) ? ms : Date.now()
  return { ms: safe, iso: new Date(safe).toISOString(), allDay: false }
}

export function parseCalendarInvite(rawIcs: string): ParsedCalendarInvite | null {
  if (!rawIcs || !/BEGIN:VEVENT/i.test(rawIcs))
    return null
  const lines = unfoldIcsLines(rawIcs)
  let method = 'REQUEST'
  let inEvent = false
  let uid = ''
  let summary = ''
  let description = ''
  let location = ''
  let status = 'CONFIRMED'
  let sequence = 0
  let rrule: string | undefined
  let organizerEmail = ''
  let organizerName = ''
  let start = { ms: 0, iso: '', allDay: false }
  let end = { ms: 0, iso: '', allDay: false }
  const attendees: Array<{ email: string, name?: string, partstat?: string }> = []

  for (const line of lines) {
    const upper = line.trim().toUpperCase()
    if (upper === 'BEGIN:VEVENT') {
      inEvent = true
      continue
    }
    if (upper === 'END:VEVENT') {
      if (inEvent)
        break
      continue
    }
    const colon = line.indexOf(':')
    if (colon <= 0)
      continue
    const headParts = line.slice(0, colon).split(';')
    const name = (headParts[0] || '').trim().toUpperCase()
    const value = line.slice(colon + 1)
    const params: Record<string, string> = {}
    for (const p of headParts.slice(1)) {
      const eq = p.indexOf('=')
      if (eq > 0)
        params[p.slice(0, eq).trim().toUpperCase()] = p.slice(eq + 1).trim().replace(/^"(.*)"$/, '$1')
    }
    if (!inEvent) {
      if (name === 'METHOD')
        method = value.trim().toUpperCase()
      continue
    }
    if (name === 'UID')
      uid = value.trim()
    else if (name === 'SUMMARY')
      summary = unescapeIcs(value).trim()
    else if (name === 'DESCRIPTION')
      description = unescapeIcs(value).trim()
    else if (name === 'LOCATION')
      location = unescapeIcs(value).trim()
    else if (name === 'STATUS')
      status = value.trim().toUpperCase()
    else if (name === 'SEQUENCE')
      sequence = Number.parseInt(value.trim(), 10) || 0
    else if (name === 'RRULE')
      rrule = value.trim()
    else if (name === 'DTSTART')
      start = parseIcsStamp(value, params)
    else if (name === 'DTEND')
      end = parseIcsStamp(value, params)
    else if (name === 'ORGANIZER') {
      organizerEmail = value.trim().replace(/^mailto:/i, '').trim()
      organizerName = params.CN || organizerEmail
    }
    else if (name === 'ATTENDEE') {
      const email = value.trim().replace(/^mailto:/i, '').trim()
      if (email)
        attendees.push({ email, name: params.CN || undefined, partstat: params.PARTSTAT || undefined })
    }
  }

  if (!summary && !uid && !start.ms)
    return null
  const startMs = start.ms || Date.now()
  const endMs = end.ms > startMs ? end.ms : startMs + (start.allDay ? 86_400_000 : 3_600_000)
  const meetingMatch = `${location}\n${description}`.match(/https?:\/\/(?:[\w-]+\.)?(?:zoom\.us\/j\/|meet\.google\.com\/|teams\.microsoft\.com\/l\/meetup-join\/|cal\.com\/|whereby\.com\/)[^\s<>()"']+/i)

  return {
    uid: uid || `evt-${startMs}`,
    summary: summary || '(Untitled event)',
    description,
    location,
    startIso: start.iso || new Date(startMs).toISOString(),
    endIso: end.iso || new Date(endMs).toISOString(),
    startMs,
    endMs,
    allDay: start.allDay,
    method,
    status,
    sequence,
    ...(rrule ? { rrule } : {}),
    organizerEmail,
    organizerName,
    attendees,
    ...(meetingMatch ? { meetingUrl: meetingMatch[0].replace(/[).,;!?]+$/, '') } : {}),
    googleCalendarUrl: exportCalendarGoogle({
      title: summary || 'Event',
      description,
      address: location,
      from: new Date(startMs),
      to: new Date(endMs),
      allDay: start.allDay,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    }),
  }
}

function formatUtcStamp(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`
}

export function buildCalendarRsvpIcs(
  event: ParsedCalendarInvite,
  attendeeEmail: string,
  attendeeName: string,
  partstat: RsvpPartstat,
): string {
  const cn = attendeeName ? `;CN="${attendeeName.replace(/[\r\n"]/g, '')}"` : ''
  const orgCn = event.organizerName ? `;CN="${event.organizerName.replace(/[\r\n"]/g, '')}"` : ''
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Mail OS//Desktop Calendar//EN',
    'METHOD:REPLY',
    'BEGIN:VEVENT',
    `UID:${event.uid}`,
    `DTSTAMP:${formatUtcStamp(Date.now())}`,
    `DTSTART:${formatUtcStamp(event.startMs)}`,
    `DTEND:${formatUtcStamp(event.endMs)}`,
    `SEQUENCE:${event.sequence}`,
    `SUMMARY:${escapeIcsText(event.summary)}`,
    ...(event.location ? [`LOCATION:${escapeIcsText(event.location)}`] : []),
    ...(event.organizerEmail ? [`ORGANIZER${orgCn}:mailto:${event.organizerEmail}`] : []),
    `ATTENDEE;PARTSTAT=${partstat}${cn}:mailto:${attendeeEmail}`,
    'END:VEVENT',
    'END:VCALENDAR',
  ]
  return `${lines.map(foldIcsLine).join('\r\n')}\r\n`
}

export function findInviteConflicts(
  target: ParsedCalendarInvite,
  existing: readonly ParsedCalendarInvite[],
): ParsedCalendarInvite[] {
  const allocations = [
    { id: '__target__', resourceId: 'primary', startsAt: target.startIso, endsAt: target.endIso },
    ...existing
      .filter(e => e.uid !== target.uid && e.status !== 'CANCELLED')
      .map(e => ({ id: e.uid, resourceId: 'primary', startsAt: e.startIso, endsAt: e.endIso })),
  ]
  const conflicts = detectScheduleConflicts(allocations)
  const ids = new Set(
    conflicts
      .filter(c => c.firstId === '__target__' || c.secondId === '__target__')
      .map(c => (c.firstId === '__target__' ? c.secondId : c.firstId)),
  )
  return existing.filter(e => ids.has(e.uid))
}

export function computeAvailableSlots(
  busyEvents: readonly ParsedCalendarInvite[],
  now = new Date(),
  daysAhead = 3,
): FreeTimeSlot[] {
  const slots: FreeTimeSlot[] = []
  for (let offset = 0; offset < daysAhead; offset++) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset)
    const dow = day.getDay()
    if (dow === 0 || dow === 6)
      continue
    const windows = [
      { startH: 9, endH: 12 },
      { startH: 13, endH: 17 },
    ]
    for (const w of windows) {
      const start = new Date(day.getFullYear(), day.getMonth(), day.getDate(), w.startH, 0, 0, 0)
      const end = new Date(day.getFullYear(), day.getMonth(), day.getDate(), w.endH, 0, 0, 0)
      if (end.getTime() <= now.getTime() + 1_800_000)
        continue
      const clampedStart = new Date(Math.max(start.getTime(), Math.ceil(now.getTime() / 1_800_000) * 1_800_000))
      if (end.getTime() - clampedStart.getTime() < 1_800_000)
        continue

      const clashes = busyEvents.some(e =>
        e.status !== 'CANCELLED' && e.startMs < end.getTime() && e.endMs > clampedStart.getTime(),
      )
      if (clashes)
        continue

      const dayLabel = day.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })
      const startText = clampedStart.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
      const endText = end.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
      slots.push({
        dayLabel,
        dateIso: day.toISOString().slice(0, 10),
        startMs: clampedStart.getTime(),
        endMs: end.getTime(),
        formatted: `${dayLabel}: ${startText} - ${endText}`,
      })
    }
  }
  return slots.slice(0, 6)
}
