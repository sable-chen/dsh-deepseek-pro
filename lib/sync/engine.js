/**
 * Host-side sync engine: conversation import into persistent DSH sessions.
 *
 * Flow per conversation (serialized by the queue):
 * 1. Normalize the page data into records and drop already-synced ones
 *    (fingerprint dedupe against the per-conversation mapping entry).
 * 2. First sync: mint a DSH session id, `sessions.prepare()` a live header,
 *    `persistence.create()` the durable log (claims single-writer ownership),
 *    then append the events directly through the handle with explicit seqs.
 *    Later syncs: `persistence.open(id, 'write')` and append only new events.
 * 3. Record fingerprints + counters in the mapping file (atomic write).
 *
 * The engine never touches the in-memory session store (enter/announce), so
 * it can neither double-write through live routing nor conflict with an agent
 * that has the session open — `prepare`/`create` fail loudly in that case.
 * Session id, ownership, and event shapes follow docs/设计-Session写入路径.md.
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { loadMappings, saveMappings, entryOf, putEntry, recordSync } from './mapping-store.js'
import { normalizeDeepSeekMessage, buildImportEvents, importTurnCount } from './normalize.js'
import { isSynced } from './fingerprint.js'
import { createSerialQueue } from './queue.js'

/** Public result shape of one sync task. */
export function okResult(payload) {
  return { ok: true, ...payload }
}

export function errorResult(message, code = 'SYNC_FAILED') {
  return { ok: false, error: message, code }
}

/**
 * Build the engine.
 * @param ctx - host context (sessions service + optional sessionPersistence).
 * @param mappingFile - absolute path of the mapping file.
 * @param defaultWorkspaceDir - absolute meta.cwd fallback.
 */
export function createSyncEngine({ ctx, mappingFile, defaultWorkspaceDir }) {
  const queue = createSerialQueue()
  const sessions = ctx.sessions
  // A profile without the persistence backend must not break the whole plugin
  // (webchat + login): tolerate a missing service and fail only sync tasks.
  let persistence
  try {
    persistence = ctx.get('sessionPersistence')
  } catch {
    persistence = undefined
  }

  if (sessions === undefined) {
    throw new Error('dsh-deepseek-pro: sessions service is unavailable')
  }

  /** meta.cwd for new sessions: request value → registry workspace → fallback. */
  function resolveCwd(request) {
    const fromRequest = typeof request?.workspaceDir === 'string' && request.workspaceDir !== ''
      ? request.workspaceDir
      : undefined
    const dir = fromRequest ?? workspaceFromRegistry() ?? defaultWorkspaceDir ?? process.cwd()
    if (typeof dir !== 'string' || dir === '') throw new Error('dsh-deepseek-pro: no workspace directory available')
    if (!isAbsolute(dir)) throw new Error(`dsh-deepseek-pro: workspace directory must be absolute: ${dir}`)
    const resolved = resolve(dir)
    // DSH validates a session's cwd by resolving it on disk, and refuses to attach
    // a session whose cwd does not resolve. A workspace directory that vanished
    // (renamed/deleted) is therefore recreated before the header is written.
    try {
      mkdirSync(resolved, { recursive: true })
    } catch (error) {
      throw new Error(`workspace directory is not writable: ${resolved} (${error instanceof Error ? error.message : String(error)})`)
    }
    return resolved
  }

  /**
   * The workspace the user is actually working in. The host process cwd is the
   * profile directory (not a workspace), and the DSH boot payload does not
   * expose one, so the registry is the signal: a workspace named like "同步"
   * wins (that is where imported sessions belong), otherwise the most recently
   * updated one.
   */
  function workspaceFromRegistry() {
    try {
      const registry = ctx.get('workspaceRegistry')
      if (registry === undefined || typeof registry.list !== 'function') return undefined
      const workspaces = registry.list()
      if (!Array.isArray(workspaces) || workspaces.length === 0) return undefined
      const usable = workspaces.filter((workspace) => workspace !== null && typeof workspace === 'object'
        && typeof workspace.path === 'string' && workspace.path !== '')
      if (usable.length === 0) return undefined
      const preferred = usable.find((workspace) => typeof workspace.title === 'string' && workspace.title.includes('同步'))
      if (preferred !== undefined) return preferred.path
      let best
      for (const workspace of usable) {
        if (best === undefined || String(workspace.updatedAt ?? '') > String(best.updatedAt ?? '')) best = workspace
      }
      return best === undefined ? undefined : best.path
    } catch {
      return undefined
    }
  }

  /** Latest-wins title text: trimmed, bounded, empty when unusable. */
  function normalizeTitle(title) {
    return typeof title === 'string' ? title.trim().slice(0, 120) : ''
  }

  /**
   * Attach the new session to its workspace and **verify** the registry really
   * lists it. Retries once: a workspace whose directory was just created needs a
   * beat before `attachSession` resolves its cwd. Every failure mode is reported
   * verbatim so the panel can show why a session did not reach its workspace.
   */
  async function attachToWorkspace(sessionId, cwd) {
    const registry = ctx.get('workspaceRegistry')
    if (registry === undefined || typeof registry.list !== 'function') return 'no-registry'
    const target = resolve(cwd)
    const findWorkspace = () => registry.list().find((candidate) => candidate !== null && typeof candidate === 'object'
      && typeof candidate.path === 'string' && resolve(candidate.path) === target)
    const lists = () => {
      const workspace = findWorkspace()
      return workspace !== undefined && Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sessionId)
    }
    let lastError = ''
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const workspace = findWorkspace()
        if (workspace === undefined) {
          lastError = `workspace-not-found: ${target}`
        } else if (typeof workspace.attachSession !== 'function') {
          lastError = 'attach-unsupported'
        } else if (lists()) {
          return 'attached'
        } else {
          await workspace.attachSession(sessionId)
          if (lists()) return 'attached'
          lastError = 'attach-not-listed'
        }
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
      }
      if (attempt < 2) await new Promise((resolveWait) => setTimeout(resolveWait, 150 * (attempt + 1)))
    }
    return 'attach-failed: ' + (lastError === '' ? 'unknown' : lastError)
  }

  /** Whether a stored-session failure is a write-ownership conflict (the DSH UI
   * has the session open) rather than a data problem. */
  function sessionBusyError(error) {
    const name = String(error?.name ?? '')
    const message = String(error?.message ?? '')
    return /AlreadyOwned/i.test(name) || /already owned|active write handle/i.test(message)
  }

  /** The stored log's current event count — the seq base for an incremental append. */
  async function eventCountOf(sessionId) {
    const snapshot = await persistence.stat(sessionId)
    if (snapshot !== undefined && typeof snapshot.eventCount === 'number' && Number.isSafeInteger(snapshot.eventCount)) {
      return snapshot.eventCount
    }
    // Fallback: count by reading (stat normally reports the count; the read
    // result is `{ eventState, events }`, not a bare array).
    const handle = await persistence.open(sessionId, 'read')
    try {
      const result = await handle.read(0, 1_000_000)
      return Array.isArray(result?.events) ? result.events.length : 0
    } finally {
      await handle.close().catch(() => {})
    }
  }

  /** The file host the web app's own images point at (ty=p is the original). */
  const ATTACHMENT_CDN = 'https://files.deepseeksvc.com/api/file'

  /** Image media type by file extension (used until the bytes are sniffed). */
  function mimeByName(name) {
    const lower = String(name || '').toLowerCase()
    if (lower.endsWith('.png')) return 'image/png'
    if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
    if (lower.endsWith('.webp')) return 'image/webp'
    if (lower.endsWith('.gif')) return 'image/gif'
    return 'application/octet-stream'
  }

  /** Media type from magic bytes, or null when the bytes are not an image. */
  function sniffImageMime(bytes) {
    if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50) return 'image/png'
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg'
    if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57) return 'image/webp'
    if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return 'image/gif'
    return null
  }

  /** Human-readable byte size for the file-information placeholder. */
  function formatSize(bytes) {
    if (typeof bytes !== 'number' || !Number.isFinite(bytes)) return '大小未知'
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
    return `${bytes} B`
  }

  /**
   * Save one message's attachments into the attachment service and turn them
   * into ACP blocks.
   *
   * Images are downloaded HERE from the file CDN (`file_id` + `state` + `ty=p`)
   * because a browser fetch of that host is blocked by CORS. DeepSeek exposes no
   * download endpoint for non-image files (its JS only has fetch_files /
   * upload_file / fork_file_task), so those keep their name and size as an
   * explicit information block instead of pretending to be attached.
   */
  async function importAttachments(record, job) {
    if (!Array.isArray(record.attachments) || record.attachments.length === 0) return
    const service = ctx.get('attachments')
    for (const attachment of record.attachments) {
      // Cancelling the batch must interrupt a pending download immediately.
      if (job?.cancelled === true) {
        throw Object.assign(new Error('sync cancelled'), { code: 'CANCELLED' })
      }
      const name = typeof attachment?.name === 'string' ? attachment.name : 'file'
      const expected = typeof attachment?.expected === 'number' ? attachment.expected : null
      const looksLikeImage = /^image\//.test(mimeByName(name))
      const timeout = AbortSignal.timeout(120000)
      const signal = job?.signal === undefined ? timeout : AbortSignal.any([timeout, job.signal])
      try {
        if (service === undefined) throw new Error('附件服务不可用')
        let bytes = null
        if (typeof attachment?.data === 'string' && attachment.data !== '') {
          bytes = new Uint8Array(Buffer.from(attachment.data, 'base64'))
        } else if (typeof attachment?.fileId === 'string' && attachment.fileId !== '') {
          // No state means DeepSeek never exposed a download URL for this file
          // (image uploads stored as file cards have none either). Nothing is
          // downloadable there — keep it as file information.
          if (typeof attachment?.state !== 'string' || attachment.state === '') {
            throw Object.assign(new Error('no download url'), { code: 'NO_STATE' })
          }
          // ty=p is the original; ty=t is the 240px thumbnail. Older messages
          // sometimes answer 404 for the original, so fall back to the thumbnail.
          let response = null
          for (const ty of ['p', 't']) {
            const url = `${ATTACHMENT_CDN}?file_id=${encodeURIComponent(attachment.fileId)}&state=${encodeURIComponent(attachment.state)}&ty=${ty}`
            response = await fetch(url, { signal })
            if (response.ok) break
            if (response.status !== 404) {
              const text = await response.text().catch(() => '')
              throw new Error(`CDN HTTP ${response.status} ${text.slice(0, 120)}`)
            }
          }
          if (response === null || !response.ok) {
            throw new Error(`CDN HTTP ${response === null ? '?' : response.status} (ty=p/t)`)
          }
          bytes = new Uint8Array(await response.arrayBuffer())
          // The CDN may transcode images (png→webp), so the byte size only has
          // to match for non-image files.
          if (expected !== null && sniffImageMime(bytes) === null && Math.abs(bytes.length - expected) > 1024) {
            throw new Error(`size mismatch: got ${bytes.length}, expected ${expected}`)
          }
        }
        if (bytes === null || bytes.length === 0) throw new Error('empty attachment')
        const sniffed = sniffImageMime(bytes)
        const declared = typeof attachment?.mime === 'string' && attachment.mime !== '' ? attachment.mime : mimeByName(name)
        const mediaType = sniffed ?? (/^image\/(png|jpeg|webp|gif)$/.test(declared) ? declared : null)
        if (mediaType !== null) {
          const ref = await service.saveImage({ data: bytes, mediaType, name })
          record.blocks.push({ type: 'image', attachment: ref })
        } else {
          const ref = await service.saveFile({ data: bytes, name })
          record.blocks.push({ type: 'file', attachment: ref })
        }
      } catch (error) {
        // A cancel aborts the download; that must stop the conversation, not
        // become a placeholder attachment.
        if (job?.cancelled === true) {
          throw Object.assign(new Error('sync cancelled'), { code: 'CANCELLED' })
        }
        if (error?.code === 'NO_STATE') {
          record.blocks.push({ type: 'text', text: `[文件附件: ${name}（${formatSize(expected)}）— DeepSeek 不提供原文件下载，仅保留文件信息]` })
          continue
        }
        const reason = error instanceof Error ? error.message : String(error)
        if (!looksLikeImage) {
          // DeepSeek keeps the file for model reading only; there is nothing to download.
          record.blocks.push({ type: 'text', text: `[文件附件: ${name}（${formatSize(expected)}）— DeepSeek 不提供原文件下载，仅保留文件信息]` })
        } else {
          record.blocks.push({ type: 'text', text: `[图片未导入: ${name}（${reason}）]` })
        }
      }
    }
  }

  /** Read every stored event of a session (read-only; never claims ownership). */
  async function readLogEvents(sessionId) {
    const handle = await persistence.open(sessionId, 'read')
    try {
      const result = await handle.read(0, 1_000_000)
      return Array.isArray(result?.events) ? result.events : []
    } finally {
      await handle.close().catch(() => {})
    }
  }

  /**
   * Validate the log's turn invariant and return the next turn number.
   * DSH requires turn/start values to open exactly the next turn from 1; an
   * appended batch that restarts at 1 makes the whole stored log unreadable.
   * @throws when the sequence is broken (the log must be recreated).
   */
  function nextTurnOf(events) {
    let expected = 1
    for (const event of events) {
      if (event?.type !== 'turn/start') continue
      const turn = event?.data?.turn
      if (turn !== expected) {
        throw Object.assign(new Error(`turn sequence broken: expected ${expected}, found ${turn}`), { code: 'SESSION_FORMAT' })
      }
      expected += 1
    }
    return expected
  }

  /** Turn count of a live session, when the store exposes its log. */
  function turnFromLive(sessionId) {
    try {
      const live = sessions.get(sessionId)
      if (live === undefined || typeof live.snapshotEvents !== 'function') return null
      const events = live.snapshotEvents(0)
      return Array.isArray(events) ? nextTurnOf(events) - 1 : null
    } catch {
      return null
    }
  }

  /** The tracked write handle for a session, opening (claiming) it on first use. */
  async function handleFor(sessionId) {
    const handle = await persistence.open(sessionId, 'write')
    const base = await eventCountOf(sessionId)
    return { handle, count: base }
  }

  function recoverableSessionError(error) {
    const name = String(error?.name ?? '')
    const message = String(error?.message ?? '')
    return /NotFound/i.test(name) || /not found|corrupt|invalid committed event|stored session|turn sequence|does not open/i.test(message)
  }

  /**
   * Append events to a durable handle in bounded chunks with explicit seq
   * numbers. On failure, the count of already-appended events is attached to
   * the error so the caller can persist fingerprints for exactly that prefix.
   * @param handle - the open write handle (create or open(write)).
   * @param events - `[type, data, opts?]` tuples from buildImportEvents.
   * @param base - first seq number (0 for a fresh log; the handle's
   *   inheritedEventCount for an existing one). Must be a non-negative integer.
   * @param job - optional queue job; checked between chunks for cancellation.
   * @returns how many events were appended.
   */
  async function appendThrough(handle, events, base, job) {
    if (typeof base !== 'number' || !Number.isSafeInteger(base) || base < 0) {
      // A wrong base silently rewrites the tail of an existing log — never guess.
      throw new Error(`dsh-deepseek-pro: invalid event base ${String(base)}`)
    }
    const chunkSize = 100
    let appended = 0
    const fail = (error) => {
      if (error !== null && typeof error === 'object') {
        try { error.appendedEvents = appended } catch { /* non-extensible */ }
      }
      throw error
    }
    for (let start = 0; start < events.length; start += chunkSize) {
      if (job?.cancelled === true) {
        const error = new Error('sync cancelled')
        error.code = 'CANCELLED'
        fail(error)
      }
      const chunk = events.slice(start, start + chunkSize).map(([type, data, opts], index) => ({
        type,
        data,
        ...(opts === undefined ? {} : opts),
        seq: base + start + index,
        // The stored-log format requires the envelope timestamp (epoch ms).
        time: Date.now(),
      }))
      try {
        await handle.append(chunk)
      } catch (error) {
        fail(error)
      }
      appended += chunk.length
    }
    return appended
  }

  /**
   * Compute how many of the fresh messages are fully inside the appended
   * event prefix, given each message's event range.
   * @param ranges - per message `{ end }` (last event index + 1, cumulative).
   * @param appendedEvents - how many events the handle confirmed.
   * @returns the number of fully-written messages.
   */
  function fullyWrittenCount(ranges, appendedEvents) {
    let count = 0
    for (const range of ranges) {
      if (range.end <= appendedEvents) count += 1
      else break
    }
    return count
  }

  /**
   * Import one conversation. Runs on the serial queue; one conversation never
   * overlaps another, and a second request for the same conversation while one
   * is running returns `busy`.
   * @param request - `{ conversationId, title, messages, workspaceDir? }`.
   */
  function syncConversation(request) {
    const conversationId = request?.conversationId
    if (typeof conversationId !== 'string' || conversationId === '') {
      return Promise.reject(Object.assign(new Error('conversationId is required'), { code: 'BAD_REQUEST' }))
    }
    return queue.enqueue(`conversation:${conversationId}`, async (job) => {
      if (persistence === undefined) {
        throw Object.assign(new Error('sessionPersistence 服务不可用，无法持久化同步结果'), { code: 'NO_PERSISTENCE' })
      }
      const cwd = resolveCwd(request)
      const store = loadMappings(mappingFile)
      let existing = entryOf(store, conversationId)
      // Verify a stored session before trusting its dedupe state: a corrupt log
      // (broken turn sequence, deleted file) must not block re-import — drop the
      // mapping and let this run recreate everything from scratch.
      let storedEvents = null
      if (existing !== undefined && typeof existing.sessionId === 'string' && existing.sessionId !== '') {
        try {
          storedEvents = await readLogEvents(existing.sessionId)
          nextTurnOf(storedEvents)
        } catch (error) {
          storedEvents = null
          // Only a genuinely broken or absent log is recreated. A transient read
          // failure (e.g. the session is open in the UI) must NOT fork a new
          // session — that produced duplicate sessions on every re-sync.
          if (recoverableSessionError(error)) {
            putEntry(store, conversationId, { sessionId: null, synced: [], syncedCount: 0, turns: 0, status: 'error', error: 'stored session unusable, recreated' })
            saveMappings(mappingFile, store)
            existing = entryOf(store, conversationId)
          }
        }
      }
      const synced = existing === undefined || !Array.isArray(existing.synced) ? [] : existing.synced

      // 1. Normalize and dedupe.
      const rawMessages = Array.isArray(request?.messages) ? request.messages : []
      const records = rawMessages.map((raw, index) => normalizeDeepSeekMessage(raw, index))
      // Dedupe state can be lost (a manual mapping repair) while the session is
      // intact. Re-importing blindly would duplicate every message, so the safe
      // answer is to skip: the user can use reset-sync to force a full import.
      if (synced.length === 0 && typeof existing?.sessionId === 'string' && existing.sessionId !== '' && (existing.syncedCount ?? 0) > 0) {
        const total = records.length
        return okResult({
          conversationId,
          sessionId: existing.sessionId,
          imported: 0,
          skipped: total,
          total,
          status: 'unchanged',
          note: 'dedupe state missing; run reset-sync to force a full re-import',
        })
      }
      // The stored session already holds at least as many messages as the source:
      // importing again can only duplicate, so report unchanged.
      if (typeof existing?.sessionId === 'string' && existing.sessionId !== '' && (existing.syncedCount ?? 0) >= records.length && records.length > 0) {
        const total = records.length
        return okResult({
          conversationId,
          sessionId: existing.sessionId,
          imported: 0,
          skipped: total,
          total,
          status: 'unchanged',
          note: 'stored session already covers every source message',
        })
      }

      const fresh = []
      for (const record of records) {
        if (record.skipped) continue
        if (job.cancelled) {
          throw Object.assign(new Error('sync cancelled'), { code: 'CANCELLED' })
        }
        if (!isSynced(synced, record)) fresh.push(record)
      }
      if (fresh.length === 0) {
        const sessionId = existing?.sessionId ?? null
        recordSync(store, conversationId, { syncedEntries: [], count: 0 })
        putEntry(store, conversationId, { total: records.length })
        saveMappings(mappingFile, store)
        return okResult({ conversationId, sessionId, imported: 0, skipped: records.length, total: records.length, status: 'unchanged' })
      }

      // 1b. Turn downloaded attachments into ACP blocks before building events.
      for (const record of fresh) {
        await importAttachments(record, job)
      }

      // 2. Build the ordered event list for the NEW messages only, and record
      // each message's cumulative event range for partial-failure accounting.
      const title = typeof request?.title === 'string' ? request.title : (existing?.title ?? '')
      const titleText = normalizeTitle(title)
      let isFirst = (existing?.sessionId ?? null) === null
      // Turn numbering continues from the mapping's own counter; the stored-log
      // read is only a fallback (it fails while the session is open in the UI).
      const startTurn = isFirst
        ? 0
        : (Number.isSafeInteger(existing?.turns)
          ? existing.turns
          : ((storedEvents !== null ? nextTurnOf(storedEvents) - 1 : null) ?? turnFromLive(existing.sessionId) ?? 0))
      let events = buildImportEvents(fresh, conversationId, startTurn)
      if (events.length === 0) {
        throw Object.assign(new Error('no importable messages'), { code: 'EMPTY' })
      }
      // The title lives in the log itself (`session/title`, log-only, latest
      // wins) — append it with the import so the session is not "untitled".
      const titleTuple = ['session/title', { title: titleText, messageSeqs: [], source: { kind: 'user' } }]
      if (isFirst && titleText !== '') {
        events = [titleTuple, ...events]
      } else if (!isFirst && titleText !== '') {
        // Always re-assert the title on incremental syncs: latest wins, and it
        // also backfills sessions imported before titles were set.
        events = [...events, titleTuple]
      }
      let eventCursor = isFirst && titleText !== '' ? 1 : 0
      const ranges = []
      for (const record of fresh) {
        if (record.skipped) continue
        // rebuild per-record range from the same builder (identical output)
        const own = buildImportEvents([record], conversationId, startTurn)
        eventCursor += own.length
        ranges.push({ record, end: eventCursor })
      }
      const syncedEntries = (count) => fresh.slice(0, count).map((record) => ({
        ...(record.id !== undefined ? { id: record.id } : {}),
        ...(record.at !== undefined ? { at: record.at } : {}),
        fp: record.fp,
      }))
      try {
        const createSession = async () => {
          // The session id is persisted only AFTER the durable session exists,
          // so a failed first create can never poison the mapping.
          const candidate = `deepseek-pro-${randomUUID()}`
          // DSH 0.3.0 replaced `sessions.prepare(id, {meta})` with
          // `sessionData.create(header, {seed})` + `agents.createFromData(data)`.
          // Use that path when the new services exist; keep the 0.2.x path as fallback.
          const sessionData = ctx.get('sessionData')
          const agents = ctx.get('agents')
          if (sessionData !== undefined && agents !== undefined
            && typeof sessionData.create === 'function' && typeof agents.createFromData === 'function') {
            const header = { version: 4, id: candidate, createdAt: Date.now(), cwd, isSeeded: false }
            const seed = []
            let seq = 0
            for (const [type, data, opts] of events) {
              const event = { type, data, seq: seq++, time: Date.now() }
              if (opts !== undefined && typeof opts === 'object' && opts.surfaceOp !== undefined) event.surfaceOp = opts.surfaceOp
              seed.push(event)
            }
            const data = await sessionData.create(header, { seed })
            const handle = await agents.createFromData(data, { mode: 'create' })
            try { await handle.dispose() } catch { /* already disposed is fine */ }
            return candidate
          }
          const session = sessions.prepare(candidate, { meta: { cwd } })
          const handle = await persistence.create(session.header, { inheritedEventCount: 0 })
          try {
            await appendThrough(handle, events, 0, job)
          } finally {
            await handle.close()
          }
          return candidate
        }
        let sessionId = existing?.sessionId ?? null
        if (sessionId === null) {
          sessionId = await createSession()
        } else {
          const live = sessions.get(sessionId)
          if (live !== undefined) {
            // The DSH UI has this session open: its live writer owns the log, so
            // appending through the live session is the sanctioned path — no
            // separate write claim, and the UI sees the new events immediately.
            try {
              for (const [type, data, opts] of events) {
                if (opts === undefined) live.append(type, data)
                else live.append(type, data, opts)
              }
            } catch (error) {
              throw Object.assign(new Error('会话正在 DSH 中追加写入失败：' + (error instanceof Error ? error.message : String(error))), { code: 'SESSION_LIVE_APPEND' })
            }
          } else {
            try {
              const entry = await handleFor(sessionId)
              try {
                await appendThrough(entry.handle, events, entry.count, job)
              } finally {
                await entry.handle.close()
              }
            } catch (error) {
              // A session opened between the check and the write still owns it.
              if (sessionBusyError(error)) {
                throw Object.assign(new Error('会话正在 DSH 中打开，请先关闭该会话再同步'), { code: 'SESSION_BUSY' })
              }
              // A mapping whose stored session vanished or is corrupt must recover:
              // clear the dedupe state too, so the next click re-imports all messages.
              if (recoverableSessionError(error)) {
                putEntry(store, conversationId, { sessionId: null, synced: [], syncedCount: 0, status: 'error', error: 'stored session unusable, click sync again' })
                saveMappings(mappingFile, store)
                throw Object.assign(new Error('存储会话不可用，映射已重置，请再点一次同步重新导入'), { code: 'SESSION_RESET' })
              }
              throw error
            }
          }
        }

        // 4. Persist the dedupe state for exactly the messages that were written.
        const attachStatus = await attachToWorkspace(sessionId, cwd)
        // Persist the turn counter and the source message count, so the panel can
        // show "已同步 N / 共 M 条" without refetching every conversation.
        putEntry(store, conversationId, { turns: startTurn + importTurnCount(fresh), total: records.length })
        const written = syncedEntries(fresh.length)
        recordSync(store, conversationId, { title, sessionId, syncedEntries: written, count: written.length })
        saveMappings(mappingFile, store)

        return okResult({
          conversationId,
          sessionId,
          imported: written.length,
          skipped: records.length - fresh.length,
          total: records.length,
          status: 'synced',
          workspaceAttach: attachStatus,
        })
      } catch (error) {
        // A partial append must not lose its fingerprints: account for every
        // message whose events the handle confirmed before the failure.
        const appendedEvents = typeof error?.appendedEvents === 'number' ? error.appendedEvents : 0
        const writtenCount = fullyWrittenCount(ranges, appendedEvents)
        if (writtenCount > 0) {
          const existingAfter = entryOf(store, conversationId)
          const already = existingAfter === undefined || !Array.isArray(existingAfter.synced) ? [] : existingAfter.synced
          const written = syncedEntries(writtenCount)
          const merged = already.concat(written.filter((entry) => !isSynced(already, entry)))
          putEntry(store, conversationId, {
            synced: merged,
            syncedCount: (existingAfter?.syncedCount ?? 0) + written.length,
            error: error instanceof Error ? error.message : String(error),
            status: 'error',
            lastSyncAt: new Date().toISOString(),
          })
          saveMappings(mappingFile, store)
        } else {
          recordSync(store, conversationId, { error: error instanceof Error ? error.message : String(error) })
          saveMappings(mappingFile, store)
        }
        throw error
      }
    }, {})
  }

  /** Mapping summary + queue state for the status route. */
  async function status() {
    const store = loadMappings(mappingFile)
    // sessionId → workspace identity, so the panel can filter by workspace.
    const workspaceOf = new Map()
    try {
      const registry = ctx.get('workspaceRegistry')
      if (registry !== undefined && typeof registry.list === 'function') {
        for (const workspace of registry.list()) {
          const title = typeof workspace?.title === 'string' && workspace.title !== '' ? workspace.title : String(workspace?.path ?? '')
          const path = typeof workspace?.path === 'string' ? workspace.path : ''
          if (Array.isArray(workspace?.sessionIds)) {
            for (const sessionId of workspace.sessionIds) workspaceOf.set(sessionId, { title, path })
          }
        }
      }
    } catch {
      // Optional service: without it the workspace column stays empty.
    }
    const entries = Object.keys(store.entries).map((conversationId) => {
      const entry = store.entries[conversationId]
      const place = typeof entry.sessionId === 'string' ? workspaceOf.get(entry.sessionId) : undefined
      return {
        conversationId,
        sessionId: entry.sessionId,
        title: entry.title,
        firstSyncAt: entry.firstSyncAt,
        lastSyncAt: entry.lastSyncAt,
        syncedCount: entry.syncedCount,
        total: entry.total,
        turns: entry.turns,
        workspace: place === undefined ? '' : place.title,
        workspacePath: place === undefined ? '' : place.path,
        status: entry.status,
        error: entry.error,
      }
    })
    // Session titles for a title-based "already synced" check: a conversation
    // whose id changed still matches the session created earlier for the same
    // DeepSeek title, and the result survives restarts because it is derived
    // from the live session list every time.
    let sessionTitles = []
    try {
      const query = ctx.get('sessionQuery')
      if (query !== undefined && typeof query.listSessions === 'function') {
        const summaries = await query.listSessions()
        if (Array.isArray(summaries)) {
          sessionTitles = summaries
            .map((item) => ({
              sessionId: typeof item?.id === 'string' ? item.id : (typeof item?.sessionId === 'string' ? item.sessionId : ''),
              title: typeof item?.title === 'string' ? item.title : '',
            }))
            .filter((item) => item.sessionId !== '' && item.title !== '')
        }
      }
    } catch {
      sessionTitles = []
    }
    return okResult({ version: store.version, entries, sessionTitles, queuePending: queue.pendingCount() })
  }

  return {
    syncConversation,
    status,
    cancel: (conversationId) => {
      if (conversationId === undefined || conversationId === null || conversationId === '') return queue.cancelAll()
      return queue.cancel(`conversation:${conversationId}`)
    },
    cancelAll: () => queue.cancelAll(),
  }
}
