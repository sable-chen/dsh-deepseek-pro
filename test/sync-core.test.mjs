/**
 * Self-checks for the sync engine core. Run with:
 *   ELECTRON_RUN_AS_NODE=1 "<DSH>\DeepSeek Harness.exe" --test test/
 * or any Node ≥ 22:  node --test test/
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { existsSync, readFileSync, writeFileSync, rmSync, mkdtempSync } from 'node:fs'

import { sha256, fingerprintOf, isSynced } from '../lib/sync/fingerprint.js'
import { normalizeDeepSeekMessage, buildImportEvents, messageIdOf } from '../lib/sync/normalize.js'
import { parseCustomer, duplicateCustomers, contentText } from '../lib/bindings.js'
import { loadMappings, saveMappings, entryOf, putEntry, recordSync } from '../lib/sync/mapping-store.js'
import { createSerialQueue } from '../lib/sync/queue.js'

test('fingerprint: stable and role-sensitive', () => {
  const user = { role: 'user', blocks: [{ type: 'text', text: '你好' }] }
  const same = { role: 'user', blocks: [{ type: 'text', text: '你好' }] }
  const assistant = { role: 'assistant', blocks: [{ type: 'text', text: '你好' }] }
  assert.equal(fingerprintOf(user), fingerprintOf(same))
  assert.notEqual(fingerprintOf(user), fingerprintOf(assistant))
  assert.equal(sha256('abc'), sha256('abc'))
})

test('isSynced: id wins, time disambiguates identical text, fp-only fallback', () => {
  const entries = [
    { id: 'm1', fp: 'a' },
    { at: '2026-01-01T00:00:00Z', fp: 'b' },
    { fp: 'c' },
  ]
  assert.equal(isSynced(entries, { id: 'm1', fp: 'zzz' }), true, 'id match')
  assert.equal(isSynced(entries, { id: 'm2', fp: 'b', at: '2026-01-01T00:00:00Z' }), true, 'fp+at match (entry has no id)')
  assert.equal(isSynced(entries, { id: 'm2', fp: 'b', at: '2026-01-02T00:00:00Z' }), false, 'same text different time is NEW')
  // Regenerated reply: both sides carry ids, ids differ → NEW even with same fp+at
  const withId = [{ id: 'old', fp: 'r', at: '2026-01-01T00:00:00Z' }]
  assert.equal(isSynced(withId, { id: 'new', fp: 'r', at: '2026-01-01T00:00:00Z' }), false, 'different id is NEW regardless of fp/at')
  assert.equal(isSynced(withId, { id: 'old', fp: 'r', at: '2026-01-01T00:00:00Z' }), true, 'same id is synced')
  assert.equal(isSynced(entries, { fp: 'c' }), true, 'fp-only fallback')
  assert.equal(isSynced(entries, { fp: 'd' }), false, 'unknown fp')
})

test('normalize: user/assistant mapping, skip, attachments preserved', () => {
  const user = normalizeDeepSeekMessage({ role: 'user', content: '你好', inserted_at: '2026-01-01T00:00:00Z', attachments: [{ name: 'a.png' }] }, 0)
  assert.equal(user.skipped, undefined)
  assert.deepEqual(user.blocks, [{ type: 'text', text: '你好' }])
  assert.equal(user.attachments.length, 1)
  assert.equal(typeof user.fp, 'string')
  const system = normalizeDeepSeekMessage({ role: 'system', content: 'x' }, 1)
  assert.equal(system.skipped, true)
  const multi = normalizeDeepSeekMessage({ role: 'assistant', content: [{ text: 'a' }, { text: 'b' }, { image_url: 'x' }] }, 2)
  assert.deepEqual(multi.blocks, [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }])
  // empty content without attachments must be skipped
  const empty = normalizeDeepSeekMessage({ role: 'user', content: '' }, 3)
  assert.equal(empty.skipped, true)
  assert.equal(empty.reason, 'empty')
  // attachment-only messages pass through (stage 8 fills the blocks)
  const imageOnly = normalizeDeepSeekMessage({ role: 'user', content: '', attachments: [{ name: 'a.png' }] }, 4)
  assert.equal(imageOnly.skipped, undefined)
  assert.equal(imageOnly.attachments.length, 1)
  // tolerant shapes seen in the live page data
  const upper = normalizeDeepSeekMessage({ role: 'USER', content: 'hi' }, 5)
  assert.deepEqual(upper.blocks, [{ type: 'text', text: 'hi' }])
  const envelope = normalizeDeepSeekMessage({ message: { role: 'assistant', content: 'yo' } }, 6)
  assert.equal(envelope.role, 'assistant')
  assert.deepEqual(envelope.blocks, [{ type: 'text', text: 'yo' }])
  const objectContent = normalizeDeepSeekMessage({ role: 'assistant', content: { text: 'block' } }, 7)
  assert.deepEqual(objectContent.blocks, [{ type: 'text', text: 'block' }])
  const numeric = normalizeDeepSeekMessage({ role: 'user', content: 'n', id: 42, inserted_at: 1795932710.275 }, 8)
  assert.equal(numeric.id, '42')
  assert.equal(numeric.at, '1795932710.275')
  // The live page data carries the text in fragments; thinking is imported as
  // a clearly marked leading section.
  const fragUser = normalizeDeepSeekMessage({ role: 'USER', message_id: 'm1', fragments: [{ type: 'REQUEST', content: '你好' }] }, 9)
  assert.deepEqual(fragUser.blocks, [{ type: 'text', text: '你好' }])
  const fragAssistant = normalizeDeepSeekMessage({
    role: 'ASSISTANT',
    fragments: [{ type: 'THINK', content: '思考过程' }, { type: 'RESPONSE', content: '正式回答' }],
  }, 10)
  assert.equal(fragAssistant.blocks.length, 1)
  assert.equal(fragAssistant.blocks[0].text, '【思考过程】\n思考过程\n\n---\n正式回答')
  // TIP notices are UI chrome, never content.
  const withTip = normalizeDeepSeekMessage({
    role: 'ASSISTANT',
    fragments: [{ type: 'RESPONSE', content: '答案' }, { type: 'TIP', content: 'Due to limited capacity, only 20 pages.' }],
  }, 11)
  assert.equal(withTip.blocks[0].text, '答案')
})

test('buildImportEvents: turn brackets cover every shape', () => {
  const rec = (role, index) => normalizeDeepSeekMessage({ role, content: 'x' }, index)
  // normal pair
  const pair = buildImportEvents([rec('user', 0), rec('assistant', 1)], 'c1')
  // The first surface event is the protected system head DSH requires.
  assert.deepEqual(pair.map((e) => e[0]), ['turn/start', 'step/start', 'system/message', 'user/message', 'assistant/message', 'step/end', 'turn/end'])
  assert.equal(pair[2][2].surfaceOp, 'append')
  assert.equal(pair[3][2].surfaceOp, 'append')
  assert.equal(pair[4][2].surfaceOp, 'append')
  assert.equal(pair[4][1].stream.length, 0, 'empty stream allowed')
  // two users in a row: first turn closes before the second opens
  const twoUsers = buildImportEvents([rec('user', 0), rec('user', 1), rec('assistant', 2)], 'c2')
  assert.deepEqual(twoUsers.map((e) => e[0]),
    ['turn/start', 'step/start', 'system/message', 'user/message', 'step/end', 'turn/end',
     'turn/start', 'step/start', 'user/message', 'assistant/message', 'step/end', 'turn/end'])
  // leading assistant gets its own bracket (and the head)
  const leading = buildImportEvents([rec('assistant', 0)], 'c3')
  assert.deepEqual(leading.map((e) => e[0]), ['turn/start', 'step/start', 'system/message', 'assistant/message', 'step/end', 'turn/end'])
  // trailing user closes at the end
  const trailing = buildImportEvents([rec('user', 0)], 'c4')
  assert.deepEqual(trailing.map((e) => e[0]), ['turn/start', 'step/start', 'system/message', 'user/message', 'step/end', 'turn/end'])
  // deterministic ids
  assert.equal(messageIdOf('c1', 0), messageIdOf('c1', 0))
  assert.notEqual(messageIdOf('c1', 0), messageIdOf('c1', 1))
})

test('buildImportEvents: protected system head matches the open turn', () => {
  const rec = (role, index) => normalizeDeepSeekMessage({ role, content: 'x' }, index)
  const events = buildImportEvents([rec('user', 0), rec('assistant', 1), rec('user', 2), rec('assistant', 3)], 'c9')
  let openTurn = null
  let openStep = null
  for (const [type, data] of events) {
    if (type === 'turn/start') openTurn = data.turn
    if (type === 'step/start') openStep = data.step
    if (type === 'system/message') {
      assert.equal(data.turn, openTurn, 'system/message turn must match the open turn')
      assert.equal(data.step, openStep, 'system/message step must match the open step')
    }
    if (type === 'turn/end') { openTurn = null; openStep = null }
  }
  assert.equal(events.filter(([type]) => type === 'system/message').length, 1, 'only one protected head per import')
})
test('mapping-store: roundtrip, corrupt file, validation, recordSync', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsp-map-'))
  const file = join(dir, 'mappings.json')
  try {
    // fresh store
    const store = loadMappings(file)
    assert.equal(store.version, 1)
    assert.deepEqual(store.entries, {})
    // put + save + reload
    putEntry(store, 'cid-1', { sessionId: 'session-1', title: '测试' })
    saveMappings(file, store)
    const reloaded = loadMappings(file)
    assert.equal(entryOf(reloaded, 'cid-1').sessionId, 'session-1')
    assert.equal(entryOf(reloaded, 'cid-1').title, '测试')
    // recordSync increments and stores fingerprints
    recordSync(reloaded, 'cid-1', { syncedEntries: [{ id: 'm1', fp: 'f1' }], count: 3 })
    assert.equal(entryOf(reloaded, 'cid-1').syncedCount, 3)
    assert.equal(entryOf(reloaded, 'cid-1').synced.length, 1)
    assert.equal(entryOf(reloaded, 'cid-1').status, 'synced')
    assert.notEqual(entryOf(reloaded, 'cid-1').firstSyncAt, null)
    // second sync only adds the delta
    recordSync(reloaded, 'cid-1', { syncedEntries: [], count: 2 })
    assert.equal(entryOf(reloaded, 'cid-1').syncedCount, 5)
    // non-string key rejected
    assert.throws(() => putEntry(reloaded, 42, {}))
    // corrupt file → empty store, never throws
    writeFileSync(file, 'not json')
    const corrupt = loadMappings(file)
    assert.deepEqual(corrupt.entries, {})
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('queue: serial order, failure isolation, cancellation', async () => {
  const q = createSerialQueue()
  const order = []
  const p1 = q.enqueue('a', async () => { order.push('a-start'); await new Promise(r => setTimeout(r, 30)); order.push('a-end'); return 1 })
  const p2 = q.enqueue('b', async () => { order.push('b'); return 2 })
  await new Promise(r => setTimeout(r, 10)) // let the first task start (microtask scheduling)
  assert.deepEqual(order, ['a-start'], 'second task waits for the first')
  assert.equal(await p1, 1)
  assert.equal(await p2, 2)
  assert.deepEqual(order, ['a-start', 'a-end', 'b'])

  // failure isolates: task 2 fails, task 3 still runs
  const order2 = []
  await assert.rejects(q.enqueue('x', async () => { throw new Error('boom') }))
  await q.enqueue('y', async () => { order2.push('y'); return 'ok' })
  assert.deepEqual(order2, ['y'])

  // cancel a pending task before it starts
  const q2 = createSerialQueue()
  const blocked = q2.enqueue('hold', async () => { await new Promise(r => setTimeout(r, 50)) })
  const cancelled = q2.enqueue('victim', async () => 'never')
  assert.equal(q2.pendingCount(), 2)
  assert.equal(q2.cancel('victim'), true)
  await assert.rejects(cancelled, (e) => e.code === 'CANCELLED')
  await blocked
  assert.equal(q2.pendingCount(), 0)
  // cancel after finish reports false
  assert.equal(q2.cancel('victim'), false)
})

// --- 补充：normalize 边界、映射 BOM 容错、指纹稳定性 ---
test('normalize: skips empty and unknown-role records', () => {
  assert.equal(normalizeDeepSeekMessage({ role: 'USER', fragments: [] }, 1).skipped, true)
  const unknown = normalizeDeepSeekMessage({ role: 'SYSTEM', content: '系统提示' }, 2)
  assert.equal(unknown.skipped, true)
  const arrayContent = normalizeDeepSeekMessage({ role: 'ASSISTANT', content: [{ type: 'text', text: '数组正文' }] }, 3)
  assert.equal(arrayContent.blocks[0].text, '数组正文')
})

test('normalize: user attachment records keep file metadata only', () => {
  // The client sends attachment metadata; a FILE-only fragment produces no text
  // block, so the record survives only because it carries attachments.
  const record = normalizeDeepSeekMessage({
    role: 'USER',
    fragments: [{ type: 'FILE', files: [{ id: 'file-1', file_name: 'a.png', file_size: 10 }] }],
    attachments: [{ fileId: 'file-1', state: 'x', name: 'a.png', expected: 10 }],
  }, 4)
  assert.equal(record.blocks.length, 0)
  assert.notEqual(record.skipped, true)
  assert.equal(record.attachments.length, 1)
})

test('mapping-store: tolerates a UTF-8 BOM instead of wiping the file', () => {
  const file = join(tmpdir(), 'dsp-bom-' + Date.now() + '.json')
  const store = { version: 1, entries: { a: { sessionId: 's1', syncedCount: 3, synced: [] } } }
  writeFileSync(file, '\uFEFF' + JSON.stringify(store))
  const loaded = loadMappings(file)
  assert.equal(Object.keys(loaded.entries).length, 1)
  assert.equal(loaded.entries.a.sessionId, 's1')
})

test('fingerprint: identical text is stable, different role differs', () => {
  const a = fingerprintOf({ role: 'user', blocks: [{ type: 'text', text: '同一句' }] })
  const b = fingerprintOf({ role: 'user', blocks: [{ type: 'text', text: '同一句' }] })
  const c = fingerprintOf({ role: 'assistant', blocks: [{ type: 'text', text: '同一句' }] })
  assert.equal(a, b)
  assert.notEqual(a, c)
})

test('bindings: 客户名解析、内容块取文、重复绑定检测', () => {
  assert.equal(parseCustomer('客户：储银萍\n你好'), '储银萍')
  assert.equal(parseCustomer('  客户: 李云利  '), '李云利')
  assert.equal(parseCustomer('客户：未知'), '')
  assert.equal(parseCustomer('萍姐最近怎么样'), '')
  assert.equal(parseCustomer(undefined), '')
  assert.equal(contentText([{ type: 'text', text: '客户：张三' }, { type: 'file' }]), '客户：张三')
  assert.equal(contentText('客户：李四'), '客户：李四')
  assert.deepEqual(duplicateCustomers([
    { sessionId: 'a', customer: '储银萍' },
    { sessionId: 'b', customer: '储银萍' },
    { sessionId: 'c', customer: '李云利' },
    { sessionId: 'd', customer: '' },
  ]), { 储银萍: ['a', 'b'] })
  assert.deepEqual(duplicateCustomers([{ sessionId: 'a', customer: '甲' }]), {})
})