/**
 * Source marker for a message a person sent through a channel binding.
 *
 * DSH treats a `user/message` as the human's own prompt when `source.kind` is
 * `'user'` (and so do plugins that only look at `kind`, such as dsh-feiyu-mood).
 * `via` keeps our provenance visible to code in this plugin that must tell a
 * relayed channel input apart from a desktop prompt.
 */
export const CHANNEL_USER_VIA = 'dsh-channels' as const

export const channelUserSource = { kind: 'user', via: CHANNEL_USER_VIA } as const

/**
 * True for a message this plugin admitted for a channel user. The legacy
 * `kind: 'dsh-channels'` form is still recognized for old session records and
 * for our own context notices, which deliberately keep that kind so consumers
 * do not mistake them for the human speaking.
 */
export function isChannelOwnedSource(source: unknown): boolean {
  if (!source || typeof source !== 'object') return false
  const { kind, via } = source as { kind?: unknown; via?: unknown }
  return kind === 'dsh-channels' || (kind === 'user' && via === CHANNEL_USER_VIA)
}
