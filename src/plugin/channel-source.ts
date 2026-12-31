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

/**
 * A turn started by a person in the DSH desktop/CLI: a typed prompt (`user`) or
 * the GUI's "continue generation" action (`retry`). Non-QQ channels mirror every
 * turn EXCEPT these (and channel-owned inputs, checked separately), so a future
 * proactive source does not need to be added to a whitelist. Notices are context.
 */
export function isDesktopInitiatedSource(source: unknown): boolean {
  if (!source || typeof source !== 'object') return false
  const { kind, form } = source as { kind?: unknown; form?: unknown }
  if (form === 'notice') return false
  return kind === 'user' || kind === 'retry'
}
