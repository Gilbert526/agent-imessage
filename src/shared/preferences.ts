/**
 * Chat-style preferences: user-authored text that shapes how the agent talks
 * inside a chat channel.
 *
 * Stored outside the binding config on purpose. Editing a binding changes its
 * fingerprint and restarts the transport (`management.ts:50-58`); a chat
 * preference must never cost a reconnect. The file is read through a stat
 * cache on every prompt assembly, so a save takes effect on the next message
 * without a plugin reload.
 *
 * File: `~/.dsh/channels/preferences.json`
 *
 *   {
 *     "version": 1,
 *     "default": { "chatStyle": "…", "voiceRecipe": "…" },
 *     "bindings": { "tg-main": { "useDefault": false, "chatStyle": "…" } }
 *   }
 *
 * A binding without an entry, or with `useDefault: true`, inherits `default`.
 */
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** One layer of user text, already trimmed. */
export interface ChannelPreferences {
  readonly chatStyle?: string | undefined
  readonly voiceRecipe?: string | undefined
}

interface PreferenceEntry extends ChannelPreferences {
  /** False opts out of `default` and uses this entry alone. */
  readonly useDefault?: boolean | undefined
}

/** Shape of the on-disk document; every failure is treated as "no preferences". */
export interface PreferencesDocument {
  readonly version?: number | undefined
  readonly default?: PreferenceEntry | undefined
  readonly bindings?: Readonly<Record<string, PreferenceEntry>> | undefined
}

export interface PreferenceStore {
  /** The preferences in force for one binding; undefined when nothing applies. */
  forBinding(bindingId: string): ChannelPreferences | undefined
}

/** Bounds user text so a pasted document cannot flood every request. */
export const MAX_PREFERENCE_CHARS = 4_000

export const DEFAULT_PREFERENCES_FILE = (): string =>
  join(homedir(), '.dsh', 'channels', 'preferences.json')

const clean = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed.slice(0, MAX_PREFERENCE_CHARS)
}

/** Own entry wins unless it explicitly defers to the shared default. */
const entryFor = (bindingId: string, document: PreferencesDocument): PreferenceEntry | undefined => {
  const own = document.bindings?.[bindingId]
  if (own === undefined) return document.default
  return own.useDefault === true ? document.default : own
}

const resolve = (bindingId: string, document: PreferencesDocument | null): ChannelPreferences | undefined => {
  if (document === null) return undefined
  const entry = entryFor(bindingId, document)
  if (entry === undefined) return undefined
  const chatStyle = clean(entry.chatStyle)
  const voiceRecipe = clean(entry.voiceRecipe)
  return chatStyle === undefined && voiceRecipe === undefined ? undefined : { chatStyle, voiceRecipe }
}

/**
 * Read the preferences document behind a stat cache.
 *
 * `systemPrompt.context` providers run several times per request, so the file
 * is only parsed when its mtime or size changed. A missing or malformed file
 * answers "no preferences" instead of throwing into prompt assembly.
 */
export function createPreferenceStore(file: string = DEFAULT_PREFERENCES_FILE()): PreferenceStore {
  let cache: { stamp: string; document: PreferencesDocument | null } | undefined
  const load = (): PreferencesDocument | null => {
    try {
      const info = statSync(file)
      const stamp = `${info.mtimeMs}:${info.size}`
      if (cache?.stamp === stamp) return cache.document
      const document = JSON.parse(readFileSync(file, 'utf8')) as PreferencesDocument
      cache = { stamp, document }
      return document
    } catch {
      cache = { stamp: 'unreadable', document: null }
      return null
    }
  }
  return { forBinding: (bindingId: string) => resolve(bindingId, load()) }
}
