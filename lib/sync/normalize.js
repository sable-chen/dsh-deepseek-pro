/**
 * Normalize DeepSeek web messages into import records and ordered ACP events.
 *
 * Stage 5 covers text; `attachments` ride along on the record so stage 8 can
 * add image/file blocks without changing the record shape or the fingerprints.
 */

import { fingerprintOf } from './fingerprint.js'

/** Provider identity stamped on imported assistant messages. */
export const IMPORT_PROVIDER = 'deepseek-web-import'

/**
 * DeepSeek web message → normalized import record.
 * Tolerant on purpose: the page data may wrap the message, lowercase the role,
 * or carry content as a string, an array of parts, or an object.
 * @param raw - a message object from the page's own data.
 * @param index - position within the conversation (0-based, for deterministic ids).
 * @returns a record with `{ role, blocks, at, id, attachments, index, fp }`,
 *   or `{ skipped: true, reason, index }` for non-chat messages.
 */
export function normalizeDeepSeekMessage(raw, index) {
  // Unwrap a { message: {...} } envelope when the item has no role of its own.
  let source = raw
  if (source !== null && typeof source === 'object' && typeof source.role !== 'string'
    && source.message !== null && typeof source.message === 'object') {
    source = source.message
  }
  const roleRaw = typeof source?.role === 'string' ? source.role.trim().toLowerCase() : ''
  const role = roleRaw === 'user' ? 'user' : roleRaw === 'assistant' ? 'assistant' : null
  if (role === null) {
    return { skipped: true, reason: `role:${String(source?.role ?? 'missing')}`, index }
  }
  let blocks = []
  const content = source?.content
  if (typeof content === 'string') {
    if (content !== '') blocks = [{ type: 'text', text: content }]
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (part !== null && typeof part === 'object' && typeof part.text === 'string' && part.text !== '') {
        blocks.push({ type: 'text', text: part.text })
      } else if (typeof part === 'string' && part !== '') {
        blocks.push({ type: 'text', text: part })
      }
    }
  } else if (content !== null && typeof content === 'object') {
    // Some payloads carry { text } or { content: '...' } inside the block.
    if (typeof content.text === 'string' && content.text !== '') {
      blocks = [{ type: 'text', text: content.text }]
    } else if (typeof content.content === 'string' && content.content !== '') {
      blocks = [{ type: 'text', text: content.content }]
    }
  }
  // The live page data carries no `content` at all: the text lives in
  // `fragments[]` (REQUEST / RESPONSE / THINK…). Thinking is imported as a
  // clearly marked leading section (user requested it), never silently mixed
  // into the answer.
  if (blocks.length === 0 && Array.isArray(source?.fragments)) {
    const answerParts = []
    const thinkParts = []
    for (const fragment of source.fragments) {
      const type = typeof fragment?.type === 'string' ? fragment.type.toUpperCase() : ''
      // TIP fragments are UI notices ("Due to limited capacity…", "AI-generated"),
      // never conversation content.
      if (type === 'TIP') continue
      // FILE fragments carry attachments, not text.
      if (type === 'FILE') continue
      const text = typeof fragment?.content === 'string' ? fragment.content
        : typeof fragment?.text === 'string' ? fragment.text
          : fragment !== null && typeof fragment?.content === 'object' && typeof fragment.content?.text === 'string' ? fragment.content.text
            : ''
      if (text === '') continue
      if (type === 'THINK' || type === 'THINKING' || type === 'REASONING') thinkParts.push(text)
      else answerParts.push(text)
    }
    const thinking = thinkParts.join('')
    const answer = answerParts.join('')
    // Thinking first, then the answer — same order as the DeepSeek web page.
    if (thinking !== '' && answer !== '') {
      blocks = [{ type: 'text', text: `【思考过程】\n${thinking}\n\n---\n${answer}` }]
    } else if (thinking !== '') {
      blocks = [{ type: 'text', text: `【思考过程】\n${thinking}` }]
    } else if (answer !== '') {
      blocks = [{ type: 'text', text: answer }]
    }
  }
  const at = typeof source?.inserted_at === 'string' ? source.inserted_at
    : typeof source?.inserted_at === 'number' ? String(source.inserted_at)
      : undefined
  const id = typeof source?.id === 'string' ? source.id
    : typeof source?.message_id === 'string' ? source.message_id
      : typeof source?.id === 'number' ? String(source.id)
        : undefined
  const attachments = Array.isArray(source?.attachments) ? source.attachments
    : Array.isArray(source?.files) ? source.files
      : []
  if (blocks.length === 0 && attachments.length === 0) {
    // Empty messages (loading artifacts, whitespace-only records) must not
    // produce empty turns in the DSH log.
    return { skipped: true, reason: 'empty', index }
  }
  const record = { role, blocks, at, id, attachments, index }
  record.fp = fingerprintOf(record)
  return record
}

/** Deterministic per-conversation message id, stable across re-imports. */
export function messageIdOf(conversationId, index) {
  return `imp-${fingerprintOf({ role: 'user', blocks: [], attachments: [{ name: conversationId, mime: String(index) }] }).slice(0, 24)}`
}

/** Build the ACP message payload for one normalized record. */
export function buildMessage(record, conversationId) {
  return {
    id: messageIdOf(conversationId, record.index),
    role: record.role,
    content: record.blocks,
    source: record.role === 'user'
      ? { kind: 'user' }
      : { kind: 'model', provider: IMPORT_PROVIDER, model: 'deepseek-chat' },
  }
}

/**
 * Build the ordered, turn-bracketed event list for one conversation import.
 * Event shapes follow docs/设计-Session写入路径.md (surfaceOp required, empty
 * assistant stream allowed). A user message opens a turn; an assistant message
 * closes it; a leading assistant or trailing user gets a synthetic bracket.
 * @param records - normalized records in conversation order.
 * @param conversationId - used for deterministic message ids.
 * @param startTurn - the last turn number already in the log (0 for a new session).
 * @returns `[type, data]` or `[type, data, opts]` tuples, ready for `session.append(...tuple)`.
 */
/** Count the turns buildImportEvents would add for these records. */
export function importTurnCount(records) {
  let turns = 0
  let open = false
  for (const record of records) {
    if (record.skipped) continue
    if (record.role === 'user') {
      turns += 1
      open = true
    } else {
      if (!open) turns += 1
      open = false
    }
  }
  return turns
}

export function buildImportEvents(records, conversationId, startTurn = 0) {
  const events = []
  let turn = startTurn
  let open = false
  const closeTurn = () => {
    if (!open) return
    events.push(['step/end', { turn, step: 1 }])
    events.push(['turn/end', { turn, reason: { kind: 'completed' } }])
    open = false
  }
  // DSH requires the FIRST surface event to be a "protected head" system/message;
  // without it, any later system/message (the agent loop writes one per prompt
  // commit) makes the whole stored log unreadable
  // (`system/message requires a protected first surface head`).
  let headWritten = startTurn > 0
  const writeProtectedHead = () => {
    if (headWritten) return
    events.push(['system/message', {
      turn: turn + 1,
      step: 1,
      message: {
        id: `${conversationId}-head`,
        role: 'system',
        content: [],
        source: { kind: 'system-prompt' },
      },
    }, { surfaceOp: 'append' }])
    headWritten = true
  }
  for (const record of records) {
    if (record.skipped) continue
    if (record.role === 'user') {
      closeTurn()
      turn += 1
      events.push(['turn/start', { turn }])
      events.push(['step/start', { turn, step: 1 }])
      writeProtectedHead()
      events.push(['user/message', buildMessage(record, conversationId), { surfaceOp: 'append' }])
      open = true
    } else {
      if (!open) {
        turn += 1
        events.push(['turn/start', { turn }])
        events.push(['step/start', { turn, step: 1 }])
        writeProtectedHead()
        open = true
      }
      events.push(['assistant/message', { turn, step: 1, message: buildMessage(record, conversationId), stream: [] }, { surfaceOp: 'append' }])
      closeTurn()
    }
  }
  closeTurn()
  return events
}
