/**
 * Persistent conversationId ⇄ DSH sessionId mapping, one file per install.
 *
 * Schema (version 1):
 * {
 *   version: 1,
 *   entries: {
 *     [conversationId]: {
 *       sessionId,          // DSH session id; null until first sync succeeds
 *       title,              // DeepSeek conversation title (display only)
 *       createdAt,          // mapping creation time
 *       firstSyncAt, lastSyncAt,
 *       syncedCount,        // number of imported messages
 *       synced,             // [{ id?, at?, fp }] — per-conversation dedupe state
 *       status,             // 'new' | 'synced' | 'error'
 *       error               // last failure message
 *     }
 *   }
 * }
 *
 * One file keeps the layout simple; a conversation with thousands of messages
 * adds only its fingerprint list. shortcut: single-file store; split per-id
 * state files if fingerprint lists ever reach the megabyte range.
 */

import { copyFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export const MAPPING_VERSION = 1

function emptyStore() {
  return { version: MAPPING_VERSION, entries: {} }
}

/** Load the mapping file; a missing file returns an empty store, a corrupt one
 * is preserved as `mappings.json.bak-<time>` before the empty store takes over. */
export function loadMappings(file) {
  try {
    // Tolerate a UTF-8 BOM: an editor or a repair tool may add one, and treating
    // it as corruption would silently drop every mapping on the next save.
    const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
    const parsed = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object') return emptyStore()
    return {
      version: typeof parsed.version === 'number' ? parsed.version : 0,
      entries: parsed.entries !== null && typeof parsed.entries === 'object' ? parsed.entries : {},
    }
  } catch (error) {
    // Keep the damaged file for recovery instead of letting the next save
    // overwrite the only copy of the conversationId → sessionId mapping.
    if (error?.code === 'ENOENT') return emptyStore()
    try {
      copyFileSync(file, `${file}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`)
    } catch {
      // Best effort: the backup is a safety net, not a requirement.
    }
    return emptyStore()
  }
}

/** Atomic write; a crash cannot truncate the previous file. */
export function saveMappings(file, store) {
  mkdirSync(dirname(file), { recursive: true })
  // Keep a rotating safety copy before overwriting: a repair or a partial state
  // must never cost the only copy of the conversationId → sessionId mapping.
  try {
    copyFileSync(file, `${file}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`)
  } catch {
    // First write: nothing to back up.
  }
  const temp = `${file}.tmp`
  writeFileSync(temp, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 })
  renameSync(temp, file)
}

/** The entry for one conversation, or undefined. */
export function entryOf(store, conversationId) {
  return store.entries[conversationId]
}

/**
 * Create or update one conversation's entry.
 * @throws on a non-string conversationId (the key must stay a lossless JSON scalar).
 */
export function putEntry(store, conversationId, patch) {
  if (typeof conversationId !== 'string' || conversationId === '') {
    throw new Error('conversationId must be a non-empty string')
  }
  const current = store.entries[conversationId] ?? {
    sessionId: null,
    title: '',
    createdAt: new Date().toISOString(),
    firstSyncAt: null,
    lastSyncAt: null,
    syncedCount: 0,
    synced: [],
    status: 'new',
    error: '',
  }
  store.entries[conversationId] = { ...current, ...patch }
  return store.entries[conversationId]
}

/** Append synced fingerprints and bump the counters/status in one step. */
export function recordSync(store, conversationId, { title, sessionId, syncedEntries, count, error }) {
  const previous = entryOf(store, conversationId)
  const oldCount = previous === undefined ? 0 : previous.syncedCount
  const entry = putEntry(store, conversationId, {
    ...(title !== undefined ? { title } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(error !== undefined ? { error, status: 'error' } : { error: '', status: 'synced' }),
    syncedCount: oldCount + (typeof count === 'number' ? count : 0),
  })
  if (Array.isArray(syncedEntries) && syncedEntries.length > 0) {
    entry.synced = entry.synced.concat(syncedEntries)
  }
  const now = new Date().toISOString()
  entry.lastSyncAt = now
  if (entry.firstSyncAt === null) entry.firstSyncAt = now
  return entry
}
