/**
 * Message fingerprints and dedupe for conversation imports.
 *
 * A synced message records `{ id, at, fp }`:
 * - `id`   — the DeepSeek message id when the page data provides one (primary key);
 * - `at`   — the message's own timestamp when provided (stable across re-renders);
 * - `fp`   — sha256 over (role, canonical content, attachment digest).
 *
 * A candidate is already synced when: an entry shares its id; or shares fp AND
 * timestamp; or, when neither side has id/timestamp, shares fp alone. The
 * timestamp disambiguates identical texts at different times.
 */

import { createHash } from 'node:crypto'

/** Hex sha256 of a string. */
export function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** Canonical digest of ACP content blocks, independent of key order. */
export function contentDigest(blocks) {
  return sha256(JSON.stringify(Array.isArray(blocks) ? blocks : []))
}

/** Digest of attachment identity (name, mime, size) — data transfer comes later. */
export function attachmentDigest(attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) return ''
  const parts = attachments.map((a) => {
    const name = typeof a?.name === 'string' ? a.name : ''
    const mime = typeof a?.mime === 'string' ? a.mime : ''
    const size = typeof a?.size === 'number' ? a.size : ''
    return `${name}|${mime}|${size}`
  })
  return sha256(parts.join('\u0000'))
}

/** Fingerprint of a normalized record (role + content + attachments). */
export function fingerprintOf(message) {
  const role = typeof message?.role === 'string' ? message.role : ''
  const digest = contentDigest(message?.blocks)
  const att = attachmentDigest(message?.attachments)
  return sha256([role, digest, att].join('\u0000'))
}

/**
 * Whether a candidate record is already present in the synced entry list.
 * @param entries - synced entries `[{ id?, at?, fp }]` for ONE conversation.
 * @param candidate - normalized record `{ id?, at?, fp }`.
 * @returns true when the candidate must be skipped.
 */
export function isSynced(entries, candidate) {
  if (!Array.isArray(entries) || candidate === null || typeof candidate !== 'object') return false
  const id = candidate.id
  const at = candidate.at
  for (const e of entries) {
    if (e === null || typeof e !== 'object') continue
    if (id !== undefined && e.id !== undefined) {
      // Both sides carry an id: the id decides alone. A regenerated reply with
      // a new id is a NEW message even when its text and timestamp repeat.
      if (e.id === id) return true
      continue
    }
    if (e.fp !== candidate.fp) continue
    if (at !== undefined && e.at !== undefined && e.at === at) return true
    // Neither side can tell the messages apart by id or time: fp alone decides.
    if (id === undefined && at === undefined && e.id === undefined && e.at === undefined) return true
  }
  return false
}
