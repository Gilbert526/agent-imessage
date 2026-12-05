import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { ChannelMediaArgs } from './media-tool.js'
import type { InteractionScope } from './interaction-types.js'
import type { MediaHandler } from './media-delivery.js'
import { loadOutboundMedia, DEFAULT_MAX_OUTBOUND_MEDIA_BYTES } from '../media.js'
import { prepareVoiceMedia } from './audio-preparation.js'
import { isVoiceInboxFile, VOICE_INBOX_HINT, VOICE_INBOX_HINT_ZH } from './voice-inbox.js'

/** All explicit and presented-file uploads use the same approval/read/commit order. */
export async function sendApprovedMedia(ctx: Context, input: {
  agent: Agent; cwd: string; args: ChannelMediaArgs; callId: string
  scope: InteractionScope; deliver: MediaHandler; flush: () => Promise<void>; channelKind?: string | undefined
}) {
  const { agent, args, scope } = input
  const ensureCurrent = () => {
    if (!scope.current() || scope.signal.aborted) throw new Error('Media send cancelled or channel turn ended.')
  }
  ensureCurrent()
  // The plugin owns <workspace>/voices for Telegram voice notes: files dropped
  // there are the intended outbound path, so they skip the per-send approval.
  // Anything else keeps the gate, and every failed check answers "ask".
  const telegramVoice = input.channelKind === 'telegram' && args.kind === 'voice'
  const skipsApproval = telegramVoice && await isVoiceInboxFile(input.cwd, args.path)
  // Every rejection or cancellation of a Telegram voice aimed outside the inbox
  // carries the hint: the model only ever sees this error, never the prompt text.
  const inboxNudge = telegramVoice && !skipsApproval ? ` ${VOICE_INBOX_HINT}` : ''
  ensureCurrent()
  if (!skipsApproval) {
    const approval = ctx.get('approval')
    if (!approval) throw new Error(`Media upload approval is unavailable.${inboxNudge}`)
    const reason = `Upload ${args.kind} file ${args.path} to this channel's configured recipient.`
    const mediaKind = { image: '图片', file: '文件', voice: '语音' }[args.kind]
    const outcome = await approval.request({ agent, toolName: 'channel_send_media', callId: input.callId as ToolRunContext['callId'], reason,
      displayReason: { en: `${reason}${telegramVoice ? ` ${VOICE_INBOX_HINT}` : ''}`, zh: `将工作区中的${mediaKind}「${args.path}」发送到当前渠道。${telegramVoice ? VOICE_INBOX_HINT_ZH : ''}` }, signal: scope.signal })
    if (outcome !== 'allowed-once') throw new Error(`Media upload was not approved.${inboxNudge}`)
    ensureCurrent()
  }
  const reader = ctx.agentPresets.serviceFor(agent, 'fs') ?? agent.ctx.get('fs')
  if (!reader) throw new Error('The channel Agent has no filesystem provider for media reads.')
  let media = await loadOutboundMedia({ rawPath: args.path, kind: args.kind === 'voice' ? 'audio' : args.kind,
    workspaceCwd: input.cwd, maxBytes: DEFAULT_MAX_OUTBOUND_MEDIA_BYTES, signal: scope.signal, reader })
  ensureCurrent()
  let preparationNote: string | undefined
  if (args.kind === 'voice' && input.channelKind === 'telegram') {
    const presets = ctx.agentPresets
    const policy = presets.serviceFor(agent, 'sandboxPolicy')?.resolve({ session: agent.session })
    const subprocess = presets.serviceFor(agent, 'subprocess'), sandbox = presets.serviceFor(agent, 'sandbox')
    const prepared = await prepareVoiceMedia(media, {
      ...(subprocess ? { subprocess } : {}), ...(sandbox ? { sandbox } : {}),
      ...(policy ? { policy } : {}), cwd: input.cwd,
    }, scope.signal)
    media = prepared.media
    if (prepared.status === 'unavailable') preparationNote = prepared.note
    ensureCurrent()
  }
  await input.flush()
  ensureCurrent()
  // Keep the workspace path with the payload: a later quote of this message can
  // then name the file instead of describing it as "a picture".
  const delivered = { ...media, relativePath: args.path.trim() }
  const result = await input.deliver({ ...scope, callId: input.callId, kind: args.kind, media: delivered })
  // A Telegram voice sent from outside the inbox still goes out (after approval),
  // but the model should learn the free path for next time.
  const notes = [
    telegramVoice && !skipsApproval ? VOICE_INBOX_HINT : undefined,
    preparationNote && result.mode === 'file' ? preparationNote : undefined,
  ].filter((note): note is string => note !== undefined)
  return notes.length > 0 ? { ...result, reason: notes.join(' ') } : result
}
