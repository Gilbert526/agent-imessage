/**
 * Channel prompt layers, registered on one channel-owned Agent only.
 *
 * Three kinds of information, three carriers (see `tasks/T3-渠道提示词注入.md`):
 *
 *   L1  mechanism facts   → runtime context, `form: 'snapshot'`
 *   L2  user preferences  → runtime context, `form: 'snapshot'`
 *   L3  delivery status   → a `form: 'notice'` user message
 *
 * Runtime context is used because its text is evaluated per request and
 * appended only when it differs; the system prompt's cache key never changes.
 * A notice supersedes nothing, which is exactly what "that reply may not have
 * arrived" is (canonical shape: `@deepseek-ai/dsh-agent/model-selection.ts`).
 *
 * Registered through `agent.ctx`, so a GUI session sharing the same workspace
 * never sees these layers.
 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ChannelPreferences } from '../shared/preferences.js'
import { COUNTERPART } from '../shared/wording.js'

/** Context names are unique per Agent; order keeps them after the persona suffix. */
const FACTS_NAME = 'dsh-channels:facts'
const STYLE_NAME = 'dsh-channels:style'
const FACTS_ORDER = 10250
const STYLE_ORDER = 10260

/** Delivery contract the transport guarantees; keep in sync with telegram.ts. */
export const MAX_BUBBLES = 12
export const MAX_BUBBLE_CHARS = 4096

/** What the model must know about this channel; independent of user config. */
export interface ChannelFacts {
  /** Display name shown to the model, e.g. "Telegram". */
  readonly label: string
  /** Workspace-relative inbox where voice files skip the approval gate. */
  readonly voiceDir: string
}

/** One Agent's registered layers, so a re-bind releases the previous names. */
const layers = new WeakMap<Agent, () => void>()

const LABELS: Readonly<Record<string, string>> = {
  telegram: 'Telegram',
  imessage: 'iMessage',
  weixin: '微信',
  qqbot: 'QQ',
}

/** Human label for a channel kind; unknown kinds fall back to the raw kind. */
export function channelLabel(kind: string | undefined): string {
  if (!kind) return '聊天软件'
  return LABELS[kind] ?? kind
}

/**
 * L1. Short by design: the channel-specific facts a GUI session does not have.
 * Facts never include user preferences, so a preference edit cannot change it.
 * Deliberately device-neutral: "实时聊天" is a message stream, not a phone.
 */
export function factsText(facts: ChannelFacts): string {
  return [
    `【消息渠道-基本事实】这个会话接入了消息渠道：${facts.label}`,
    '由外部渠道发来的消息，会被包裹在声明来源的信封内。',
    `你的回复会被原样发送到这个实时聊天里，换行会拆成多条独立气泡（最多 ${MAX_BUBBLES} 条，单条 ${MAX_BUBBLE_CHARS} 字）。`,
    '实时聊天里通常不适合表格和长代码块；回复尽量短。',
    '用户通常看不到 DSH 的 GUI；需要审批的操作会通过聊天软件进行。',
    `你可以发语音、图片、文件（channel_send_media）；语音文件放 ${facts.voiceDir} 可以免审批，以聊天里的语音消息发送。`,
  ].join('\n')
}

/**
 * L2. The user's own words, or nothing at all. The voice recipe is a fallback
 * hint, not a fixed pipeline: generation depends on whatever TTS the user runs.
 */
export function styleText(preferences: ChannelPreferences | undefined): string {
  if (preferences === undefined) return ''
  const parts: string[] = ['【消息渠道-用户偏好】']
  if (preferences.chatStyle !== undefined) parts.push(`【消息偏好】\n${preferences.chatStyle}`)
  if (preferences.voiceRecipe !== undefined) parts.push(`【语音偏好】\n${preferences.voiceRecipe}`)
  return parts.length === 1 ? '' : parts.join('\n\n')
}

/**
 * Register L1 and L2 on one Agent. Re-registering releases the previous names
 * first: a binding restart re-binds to the same live Agent, and a duplicate
 * context name throws.
 *
 * @returns disposer for both layers.
 */
export function registerChannelPrompt(agent: Agent, input: {
  facts: () => ChannelFacts
  preferences: () => ChannelPreferences | undefined
}): () => void {
  layers.get(agent)?.()
  try {
    const offFacts = agent.ctx.systemPrompt.context({
      name: FACTS_NAME,
      order: FACTS_ORDER,
      // User text must never be parsed as `{{variable}}` placeholders.
      interpolate: false,
      // Operational context: it must survive a session that hides optional context.
      required: true,
      text: () => {
        try { return factsText(input.facts()) } catch { return '' }
      },
    })
    const offStyle = agent.ctx.systemPrompt.context({
      name: STYLE_NAME,
      order: STYLE_ORDER,
      interpolate: false,
      text: () => {
        try { return styleText(input.preferences()) } catch { return '' }
      },
    })
    const release = () => {
      layers.delete(agent)
      try { offFacts() } catch { /* already released */ }
      try { offStyle() } catch { /* already released */ }
    }
    layers.set(agent, release)
    return release
  } catch {
    // A profile without the systemPrompt service keeps the transport working.
    return () => {}
  }
}

/** Longest excerpt quoted back when naming a reply that may not have arrived. */
const EXCERPT_CHARS = 40

/** One reply the channel could not confirm; `text` for text, `media` for a file. */
export interface DeliveryRecord {
  readonly text?: string | undefined
  readonly media?: { readonly kind: string; readonly name: string } | undefined
}

/** Name one record inside a delivery notice. */
function describe(record: DeliveryRecord): string {
  if (record.media !== undefined) return `${record.media.kind}「${record.media.name}」`
  const body = record.text ?? ''
  const lines = body.split(/\r?\n/).map(line => line.trim()).filter(line => line !== '')
  const parts = Math.max(1, lines.length)
  const first = lines[0] ?? body.trim()
  const excerpt = first.length > EXCERPT_CHARS ? `${first.slice(0, EXCERPT_CHARS)}…` : first
  return `文字（${parts} 段，开头「${excerpt}」）`
}

/**
 * Account text for replies whose delivery was never confirmed.
 *
 * The transport reports uncertainty for a whole text batch, not per bubble:
 * the channel adapter's `send` has no segment result. The word count and the
 * first line are what the model needs to say "that one, with the part about X".
 * Media records only carry their kind and file name.
 *
 * @param records - failures queued since the last inbound message.
 * @param dropped - older failures folded away by the buffer bound.
 * @returns model-facing text plus the one-line trail summary, or undefined.
 */
export function deliveryNoticeText(records: readonly DeliveryRecord[], dropped = 0): { account: string; summary: string } | undefined {
  if (records.length === 0) return undefined
  const account = records.length === 1 && dropped === 0
    ? `[通知] ${describe(records[0]!)} 没有确认送达（可能是网络问题），${COUNTERPART}可能没收到。`
    : [
        `[通知] 下面这些回复没有确认送达（可能是网络问题），${COUNTERPART}可能没收到：`,
        ...records.map(record => `- ${describe(record)}：未确认`),
        ...(dropped > 0 ? [`（更早还有 ${dropped} 条失败记录）`] : []),
      ].join('\n')
  const kinds = records.map(record => record.media?.kind ?? '文字')
  const counter = new Map<string, number>()
  for (const kind of kinds) counter.set(kind, (counter.get(kind) ?? 0) + 1)
  const summary = `未确认送达：${[...counter].map(([kind, count]) => `${kind}×${count}`).join('、')}${dropped > 0 ? `，另有 ${dropped} 条更早` : ''}`
  return { account, summary }
}

/**
 * L3. Queue one durable note for the model. The text is what the model reads;
 * `summary` is the one-line account the conversation trail shows.
 *
 * `agent.inject` is the simple carrier: it does not wake an idle Agent, so the
 * note is claimed with the next admitted message — which is exactly when the
 * model can act on it. A per-step `agent/pre-step` append can replace this
 * later without changing the message shape.
 */
export function announceChannelNotice(agent: Agent, account: string, summary: string): void {
  try {
    agent.inject(createUserMessage({
      content: [{ type: 'text', text: account }],
      source: { kind: 'dsh-channels', form: 'notice', summary: boundContextSummary(summary) },
    }))
  } catch {
    // The note is best effort; it must never block a reply.
  }
}
