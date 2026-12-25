import { complete, createAIClient, createMCPServer, mcpTextResult } from '@stacksjs/ai'
import { readSecret, saveSecret } from './keychain'

export type DesktopAiProvider = 'ollama' | 'openai' | 'anthropic' | 'bedrock' | 'openai-compatible'

export interface DesktopAiConfig {
  enabled: boolean
  provider: DesktopAiProvider
  model: string
  baseUrl?: string
  hasApiKey: boolean
  autoSummarize: boolean
  instantReplies: boolean
  ghostComplete: boolean
  autoDrafts: boolean
  voiceStyleNotes: string
}

export interface LocalAiProbeResult {
  ollamaRunning: boolean
  ollamaHost: string
  ollamaModels: string[]
  lmStudioRunning: boolean
  lmStudioModels: string[]
}

export interface ThreadSummaryResult {
  tldr: string
  bullets: string[]
  actionItems: Array<{ text: string, dueHint?: string }>
  generatedAt: string
}

export interface AskAiResult {
  answer: string
  citations: Array<{ accountId: string, folder: string, uid: number, subject: string, fromName: string }>
}

const AI_SECRET_KEY = 'ai-provider-api-key'

export function defaultAiConfig(): DesktopAiConfig {
  return {
    enabled: true,
    provider: 'ollama',
    model: 'llama3.2',
    baseUrl: 'http://127.0.0.1:11434',
    hasApiKey: false,
    autoSummarize: true,
    instantReplies: true,
    ghostComplete: true,
    autoDrafts: false,
    voiceStyleNotes: '',
  }
}

export function saveAiApiKey(apiKey: string): string | undefined {
  const res = saveSecret(AI_SECRET_KEY, apiKey)
  return res.sealed
}

export function loadAiApiKey(sealedFallback?: string): string {
  return readSecret(AI_SECRET_KEY, sealedFallback)
}

export async function discoverLocalAi(): Promise<LocalAiProbeResult> {
  const ollamaHost = (process.env.OLLAMA_HOST || 'http://127.0.0.1:11434').replace(/\/+$/, '')
  const result: LocalAiProbeResult = {
    ollamaRunning: false,
    ollamaHost,
    ollamaModels: [],
    lmStudioRunning: false,
    lmStudioModels: [],
  }

  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 1200)
    const res = await fetch(`${ollamaHost}/api/tags`, { signal: controller.signal })
    clearTimeout(timer)
    if (res.ok) {
      const data = await res.json() as { models?: Array<{ name?: string }> }
      result.ollamaRunning = true
      result.ollamaModels = (data.models ?? []).map(m => String(m.name || '')).filter(Boolean).slice(0, 12)
    }
  }
  catch {}

  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 900)
    const res = await fetch('http://127.0.0.1:1234/v1/models', { signal: controller.signal })
    clearTimeout(timer)
    if (res.ok) {
      const data = await res.json() as { data?: Array<{ id?: string }> }
      result.lmStudioRunning = true
      result.lmStudioModels = (data.data ?? []).map(m => String(m.id || '')).filter(Boolean).slice(0, 12)
    }
  }
  catch {}

  return result
}

async function runPrompt(
  cfg: DesktopAiConfig,
  apiKey: string,
  system: string,
  userPrompt: string,
  maxTokens = 400,
): Promise<string> {
  if (!cfg.enabled)
    throw new Error('AI features are disabled in Settings.')

  if (cfg.provider === 'openai-compatible' && cfg.baseUrl) {
    const base = cfg.baseUrl.replace(/\/+$/, '')
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: cfg.model || 'local-model',
        max_tokens: maxTokens,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: userPrompt },
        ],
      }),
    })
    if (!res.ok)
      throw new Error(`Local AI server returned HTTP ${res.status}`)
    const json = await res.json() as { choices?: Array<{ message?: { content?: string } }> }
    return String(json.choices?.[0]?.message?.content || '').trim()
  }

  const client = createAIClient({
    default: cfg.provider,
    drivers: {
      ollama: { host: cfg.baseUrl || 'http://127.0.0.1:11434', model: cfg.model || 'llama3.2' },
      openai: { apiKey: apiKey || process.env.OPENAI_API_KEY, model: cfg.model || 'gpt-4o-mini' },
      anthropic: { apiKey: apiKey || process.env.ANTHROPIC_API_KEY, model: cfg.model || 'claude-3-5-haiku-latest' },
      bedrock: { model: cfg.model || 'amazon.nova-lite-v1:0' },
    },
  })
  const out = await client.generate([{ role: 'user', content: userPrompt }], {
    system,
    maxTokens,
    maxRetries: 1,
    timeoutMs: 25_000,
  })
  return String(out.content || '').trim()
}

function safeParseJson<T>(raw: string): T | null {
  const cleaned = raw.trim().replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/\s*```$/, '').trim()
  try {
    return JSON.parse(cleaned) as T
  }
  catch {
    const match = cleaned.match(/\{[\s\S]*\}|\[[\s\S]*\]/)
    if (!match)
      return null
    try {
      return JSON.parse(match[0]) as T
    }
    catch {
      return null
    }
  }
}

export function buildLocalVoiceStyle(sentSamples: readonly string[]): string {
  if (sentSamples.length === 0)
    return 'Clear, warm, concise, direct sentences without filler.'
  const avgLen = Math.round(sentSamples.reduce((s, t) => s + t.length, 0) / sentSamples.length)
  const greeting = sentSamples.some(t => /^hey\b/i.test(t.trim())) ? 'Hey' : sentSamples.some(t => /^hi\b/i.test(t.trim())) ? 'Hi' : 'Direct (often skips greeting)'
  const brevity = avgLen < 180 ? 'very brief (1-3 sentences)' : avgLen < 500 ? 'concise (short paragraphs)' : 'detailed'
  return `Greeting style: ${greeting}. Typical length: ${brevity}. Use regular hyphens, never em-dashes.`
}

export async function summarizeThreadWithAi(
  cfg: DesktopAiConfig,
  apiKey: string,
  subject: string,
  messages: Array<{ fromName: string, date: string, text: string }>,
): Promise<ThreadSummaryResult> {
  const transcript = messages
    .slice(-8)
    .map(m => `From: ${m.fromName} (${m.date})\n${m.text.slice(0, 1200)}`)
    .join('\n\n---\n\n')

  try {
    const raw = await runPrompt(
      cfg,
      apiKey,
      'You summarize email threads concisely. Return ONLY valid JSON: {"tldr": "one crisp sentence under 120 chars", "bullets": ["up to 3 short bullets"], "actionItems": [{"text": "action", "dueHint": "optional date"}]}. Never use em-dashes.',
      `Subject: ${subject}\n\n${transcript}`,
      320,
    )
    const parsed = safeParseJson<{ tldr?: string, bullets?: string[], actionItems?: Array<{ text: string, dueHint?: string }> }>(raw)
    if (parsed?.tldr) {
      return {
        tldr: String(parsed.tldr).slice(0, 160),
        bullets: (parsed.bullets ?? []).map(String).slice(0, 4),
        actionItems: (parsed.actionItems ?? []).filter(a => a && a.text).slice(0, 4),
        generatedAt: new Date().toISOString(),
      }
    }
  }
  catch {}

  // Fast deterministic offline fallback if no local/cloud model is reachable
  const latest = messages[messages.length - 1]
  const sentences = (latest?.text || '').replace(/\s+/g, ' ').split(/(?<=[.!?])\s+/).filter(Boolean)
  const tldr = sentences[0]?.slice(0, 140) || `${latest?.fromName || 'Sender'} wrote about ${subject}`
  return {
    tldr,
    bullets: sentences.slice(0, 3).map(s => s.slice(0, 120)),
    actionItems: [],
    generatedAt: new Date().toISOString(),
  }
}

export async function generateInstantReplies(
  cfg: DesktopAiConfig,
  apiKey: string,
  subject: string,
  fromName: string,
  bodyText: string,
  voiceNotes: string,
): Promise<string[]> {
  try {
    const raw = await runPrompt(
      cfg,
      apiKey,
      `Generate 3 ultra-concise 1-sentence email replies (each under 12 words) covering: 1) positive/confirm, 2) quick follow-up/clarify, 3) defer/later. Match style: ${voiceNotes || 'concise and friendly'}. Return ONLY a JSON string array.`,
      `From: ${fromName}\nSubject: ${subject}\n\n${bodyText.slice(0, 1500)}`,
      160,
    )
    const parsed = safeParseJson<string[]>(raw)
    if (Array.isArray(parsed) && parsed.length > 0)
      return parsed.map(s => String(s).trim()).filter(Boolean).slice(0, 3)
  }
  catch {}

  // Deterministic contextual chips when offline / no model configured
  const lower = `${subject} ${bodyText}`.toLowerCase()
  if (/\b(?:meet|call|chat|schedule|calendar|time|slot|tuesday|wednesday|thursday|friday|monday)\b/.test(lower))
    return ['Sounds great, that works for me!', 'Could we push this to tomorrow?', 'Let me check my calendar and get back to you.']
  if (/\b(?:review|feedback|thoughts|pr|pull request|doc|deck|draft)\b/.test(lower))
    return ['Looks great, thanks for sending!', 'Taking a look now and will share notes shortly.', 'Can we discuss one quick detail?']
  return ['Thanks for the update!', 'Got it, I will take care of this today.', 'Thanks - let me get back to you shortly.']
}

export async function generateAutoDraft(
  cfg: DesktopAiConfig,
  apiKey: string,
  subject: string,
  fromName: string,
  bodyText: string,
  voiceNotes: string,
  instruction = '',
): Promise<string> {
  const prompt = instruction
    ? `Write a reply based on this note: "${instruction}".\n\nOriginal email from ${fromName} (Subject: ${subject}):\n${bodyText.slice(0, 2000)}`
    : `Draft a natural, ready-to-send reply to ${fromName} (Subject: ${subject}):\n\n${bodyText.slice(0, 2000)}`

  return runPrompt(
    cfg,
    apiKey,
    `You draft concise, human-sounding email replies. Match the user's voice: ${voiceNotes || 'friendly, clear, concise'}. Return ONLY the email body (no subject line, no quotes, no markdown fences, regular hyphens only).`,
    prompt,
    380,
  )
}

export async function rewriteEmailText(
  cfg: DesktopAiConfig,
  apiKey: string,
  text: string,
  mode: 'shorter' | 'warmer' | 'direct' | 'grammar' | 'expand' | 'custom',
  customInstruction = '',
): Promise<string> {
  const modePrompt: Record<typeof mode, string> = {
    shorter: 'Make this email half as long while keeping every important detail and natural warmth.',
    warmer: 'Make this email warmer, friendlier, and more approachable while staying concise.',
    direct: 'Make this email crisp, confident, and executive-ready with clear next steps.',
    grammar: 'Fix spelling, grammar, and clarity without changing the author voice.',
    expand: 'Turn these brief notes into a polished, complete, concise email.',
    custom: customInstruction || 'Improve clarity and polish this email.',
  }
  return runPrompt(
    cfg,
    apiKey,
    `${modePrompt[mode]} Return ONLY the rewritten email body with no preamble or markdown code fences.`,
    text.slice(0, 4000),
    500,
  )
}

/** Inline ghost-text autocomplete reusing `@stacksjs/ai` `complete()`. */
export async function completeEmailGhostText(
  cfg: DesktopAiConfig,
  apiKey: string,
  input: { before: string, after?: string, context?: string },
): Promise<string> {
  if (!cfg.enabled || !cfg.ghostComplete || input.before.trim().length < 10)
    return ''
  try {
    const res = await complete(
      {
        before: input.before,
        after: input.after || '',
        kind: 'note',
        context: input.context || 'Email reply',
        maxTokens: 32,
        driver: cfg.provider === 'openai-compatible' ? 'openai' : cfg.provider,
        model: cfg.model || undefined,
      },
      {
        config: {
          default: cfg.provider === 'openai-compatible' ? 'openai' : cfg.provider,
          completion: { enabled: true, maxTokens: 32 },
          drivers: {
            ollama: { host: cfg.baseUrl || 'http://127.0.0.1:11434', model: cfg.model || 'llama3.2' },
            openai: { apiKey: apiKey || process.env.OPENAI_API_KEY, model: cfg.model || 'gpt-4o-mini' },
            anthropic: { apiKey: apiKey || process.env.ANTHROPIC_API_KEY, model: cfg.model || 'claude-3-5-haiku-latest' },
            bedrock: { model: cfg.model || 'amazon.nova-lite-v1:0' },
          },
        },
      },
    )
    return res.completion || ''
  }
  catch {
    return ''
  }
}

export async function askAiOverEmails(
  cfg: DesktopAiConfig,
  apiKey: string,
  question: string,
  candidates: Array<{
    accountId: string
    folder: string
    uid: number
    subject: string
    fromName: string
    fromEmail: string
    date: string
    text: string
  }>,
): Promise<AskAiResult> {
  const top = candidates.slice(0, 10)
  const citations = top.slice(0, 5).map(c => ({
    accountId: c.accountId,
    folder: c.folder,
    uid: c.uid,
    subject: c.subject,
    fromName: c.fromName,
  }))

  if (top.length === 0) {
    return {
      answer: 'No matching emails found in your local archive for that query.',
      citations: [],
    }
  }

  const contextBlock = top
    .map((m, idx) => `[${idx + 1}] From: ${m.fromName} <${m.fromEmail}> | Date: ${m.date} | Subject: ${m.subject}\n${m.text.slice(0, 700)}`)
    .join('\n\n')

  try {
    const answer = await runPrompt(
      cfg,
      apiKey,
      'You are Mail Ask AI. Answer the user question accurately using ONLY the provided emails. Cite email numbers like [1], [2]. Keep answers crisp and direct.',
      `Question: ${question}\n\nRelevant Emails:\n${contextBlock}`,
      420,
    )
    return { answer, citations }
  }
  catch {
    const fallback = top
      .slice(0, 3)
      .map((m, idx) => `[${idx + 1}] ${m.fromName} (${m.subject}): ${m.text.slice(0, 120)}`)
      .join('\n')
    return {
      answer: `Local AI is offline. Top matching messages:\n${fallback}`,
      citations,
    }
  }
}

export async function translateEmailWithAi(
  cfg: DesktopAiConfig,
  apiKey: string,
  text: string,
  targetLanguage = 'English',
): Promise<string> {
  return runPrompt(
    cfg,
    apiKey,
    `Translate the following email accurately and naturally into ${targetLanguage}. Preserve paragraph structure and tone. Return ONLY the translated text with no preamble.`,
    text.slice(0, 5000),
    800,
  )
}

export interface CatchUpDigestResult {
  headline: string
  urgent: Array<{ subject: string, fromName: string, note: string, accountId: string, folder: string, uid: number }>
  fyi: string[]
  unreadCount: number
}

export async function generateCatchUpDigest(
  cfg: DesktopAiConfig,
  apiKey: string,
  unread: Array<{ accountId: string, folder: string, uid: number, fromName: string, subject: string, snippet: string, category: string, isVip: boolean }>,
): Promise<CatchUpDigestResult> {
  if (unread.length === 0) {
    return { headline: 'You are completely caught up - zero unread emails.', urgent: [], fyi: [], unreadCount: 0 }
  }
  const top = unread.slice(0, 20)
  try {
    const listText = top.map((m, i) => `[${i}] (${m.category}${m.isVip ? ', VIP' : ''}) ${m.fromName}: ${m.subject} - ${m.snippet.slice(0, 100)}`).join('\n')
    const raw = await runPrompt(
      cfg,
      apiKey,
      'Create a crisp executive Catch-Up Digest of unread emails. Return ONLY valid JSON: {"headline": "one short sentence", "urgentIndexes": [0, 2], "urgentNotes": {"0": "why urgent"}, "fyi": ["up to 4 short summary lines"]}.',
      listText,
      400,
    )
    const parsed = safeParseJson<{ headline?: string, urgentIndexes?: number[], urgentNotes?: Record<string, string>, fyi?: string[] }>(raw)
    if (parsed?.headline) {
      const urgent = (parsed.urgentIndexes ?? [])
        .map(idx => ({ idx, msg: top[idx] }))
        .filter(item => Boolean(item.msg))
        .slice(0, 5)
        .map(({ idx, msg }) => ({
          subject: msg!.subject,
          fromName: msg!.fromName,
          note: parsed.urgentNotes?.[String(idx)] || msg!.snippet.slice(0, 90),
          accountId: msg!.accountId,
          folder: msg!.folder,
          uid: msg!.uid,
        }))
      return {
        headline: parsed.headline,
        urgent,
        fyi: (parsed.fyi ?? []).map(String).slice(0, 5),
        unreadCount: unread.length,
      }
    }
  }
  catch {}

  const priority = top.filter(m => m.isVip || m.category === 'people' || m.category === 'calendar').slice(0, 4)
  const others = top.filter(m => !priority.includes(m)).slice(0, 4)
  return {
    headline: `${unread.length} unread emails (${priority.length} direct/priority, ${unread.length - priority.length} updates).`,
    urgent: priority.map(m => ({
      subject: m.subject,
      fromName: m.fromName,
      note: m.snippet.slice(0, 100),
      accountId: m.accountId,
      folder: m.folder,
      uid: m.uid,
    })),
    fyi: others.map(m => `${m.fromName}: ${m.subject}`),
    unreadCount: unread.length,
  }
}

/** Local safe read/draft Mail MCP Server powered by `@stacksjs/ai` `createMCPServer`. */
export function createLocalMailMcpServer(deps: {
  searchEmails: (q: string, limit: number) => Array<{ accountId: string, folder: string, uid: number, fromName: string, fromEmail: string, subject: string, snippet: string, date: string }>
  getThread: (accountId: string, folder: string, uid: number) => Array<{ fromName: string, date: string, bodyText: string | null, snippet: string }>
  createDraft: (input: { accountId: string, to: string, subject: string, body: string }) => { id: string }
  getBriefing: () => Record<string, unknown>
}) {
  return createMCPServer({
    name: 'mail-desktop-local',
    version: '0.2.0',
    authenticate: async () => ({ id: 'local-desktop-user' }),
    tools: [
      {
        name: 'search_emails',
        description: 'Search local cached emails using FTS5 and operators (from:, is:unread, has:pdf, etc.).',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            query: { type: 'string', description: 'Search query or operators' },
            limit: { type: 'number', minimum: 1, maximum: 25 },
          },
          required: ['query'],
        },
        annotations: { readOnlyHint: true, openWorldHint: false },
        execute: async (args) => {
          const items = deps.searchEmails(String(args.query || ''), Number(args.limit || 10))
          return mcpTextResult({ count: items.length, items })
        },
      },
      {
        name: 'get_thread',
        description: 'Read all messages in a conversation thread by accountId, folder, and uid.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            accountId: { type: 'string' },
            folder: { type: 'string' },
            uid: { type: 'number' },
          },
          required: ['accountId', 'folder', 'uid'],
        },
        annotations: { readOnlyHint: true, openWorldHint: false },
        execute: async (args) => {
          const thread = deps.getThread(String(args.accountId), String(args.folder), Number(args.uid))
          return mcpTextResult({ messages: thread })
        },
      },
      {
        name: 'create_draft',
        description: 'Create a local email draft for the user to review before sending (never sends automatically).',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            accountId: { type: 'string' },
            to: { type: 'string' },
            subject: { type: 'string' },
            body: { type: 'string' },
          },
          required: ['to', 'subject', 'body'],
        },
        annotations: { readOnlyHint: false, openWorldHint: false },
        execute: async (args) => {
          const draft = deps.createDraft({
            accountId: String(args.accountId || ''),
            to: String(args.to),
            subject: String(args.subject),
            body: String(args.body),
          })
          return mcpTextResult({ ok: true, draftId: draft.id })
        },
      },
      {
        name: 'mail_home_briefing',
        description: 'Get today priority unread emails, follow-up reminders, and upcoming calendar invites.',
        inputSchema: { type: 'object', additionalProperties: false, properties: {} },
        annotations: { readOnlyHint: true, openWorldHint: false },
        execute: async () => mcpTextResult(deps.getBriefing()),
      },
    ],
  })
}
