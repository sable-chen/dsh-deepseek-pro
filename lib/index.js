/**
 * dsh-deepseek-pro — host half.
 *
 * Runs in the DSH host process (Electron main in the Desktop app). Two jobs:
 *
 * 1. **Login persistence.** The shell hands every native browser guest a
 *    process-lifetime partition (`dsh-sidebar-browser-<uuid>`, no `persist:`
 *    prefix, fresh name per run), so chat.deepseek.com cookies and site storage
 *    die with the app. This half snapshots the partition's cookies (HttpOnly
 *    included — only the main process can read them) plus the page's own
 *    storage, and puts them back before the next run's first navigation.
 *    The snapshot lives under `~/.dsh/dsh-deepseek-pro/` (or `$DSH_HOME`),
 *    separate from every other plugin.
 *
 * 2. **Fallback and diagnostics.** Where no native guest bridge exists (a
 *    plain web profile), the panel asks this half to hand the page to the
 *    system browser. A dev-probe route receives the browser half's anonymous
 *    endpoint discovery (endpoint names and statuses only — never tokens,
 *    cookies, or message content).
 *
 * Everything here is new code: it shares no files, storage, or runtime state
 * with @jaychang1989/dsh-webchat.
 */

import { spawn } from 'node:child_process'
import {cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, appendFileSync} from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'

import { createSyncEngine } from './sync/engine.js'
import { contentText, duplicateCustomers, parseCustomer } from './bindings.js'
import { loadMappings, saveMappings } from './sync/mapping-store.js'

/** A CommonJS `require` anchored at this module (Electron serves CJS natively). */
const requireHere = createRequire(import.meta.url)

/** Stable cordis plugin name. */
export const name = 'deepseek-pro'

/** The web server and the session store are the services this host half needs. */
export const inject = ['webServer', 'sessions']

/** The page this plugin exists to open. */
export const PAGE_URL = 'https://chat.deepseek.com/'

/** Route family; the browser half spells the same paths. */
export const ROUTES = {
  state: '/api/dsh-deepseek-pro/state',
  restore: '/api/dsh-deepseek-pro/session/restore',
  save: '/api/dsh-deepseek-pro/session/save',
  open: '/api/dsh-deepseek-pro/open',
  external: '/api/dsh-deepseek-pro/external',
  probe: '/api/dsh-deepseek-pro/dev/probe',
  report: '/api/dsh-deepseek-pro/dev/report',
  syncStart: '/api/dsh-deepseek-pro/sync/start',
  syncStatus: '/api/dsh-deepseek-pro/sync/status',
  syncCancel: '/api/dsh-deepseek-pro/sync/cancel',
  workspaces: '/api/dsh-deepseek-pro/workspaces',
  sessionDelete: '/api/dsh-deepseek-pro/session/delete',
  sessionMove: '/api/dsh-deepseek-pro/session/move',
  sessionMeta: '/api/dsh-deepseek-pro/session/meta',
  sessions: '/api/dsh-deepseek-pro/sessions',
  reportRecent: '/api/dsh-deepseek-pro/dev/report/recent',
  metaExport: '/api/dsh-deepseek-pro/session/meta/export',
  metaImport: '/api/dsh-deepseek-pro/session/meta/import',
  sessionRepair: '/api/dsh-deepseek-pro/session/repair',
  bindings: '/api/dsh-deepseek-pro/bindings',
  bindingSet: '/api/dsh-deepseek-pro/bindings/set',
}

/** Read this package's own version, for diagnostics. */
function pkgVersion() {
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    return JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')).version
  } catch {
    return 'unknown'
  }
}

/** Expand a leading `~` prefix against the OS home. */
function expandHome(path) {
  if (path === '~') return homedir()
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2))
  return path
}

/**
 * The single DSH home root: `$DSH_HOME` when set and non-blank, else `~/.dsh`.
 * @param env - environment mapping; defaults to `process.env` (test seam).
 * @returns the normalized absolute harness home path.
 */
export function dshHome(env = process.env) {
  const fromEnv = env.DSH_HOME
  const override = fromEnv !== undefined && fromEnv.trim().length > 0 ? expandHome(fromEnv) : undefined
  return resolve(override ?? join(homedir(), '.dsh'))
}

/** Overridable snapshot path, so tests never touch the real profile directory. */
let sessionFilePath = null

/** Point the snapshot somewhere else. Test seam; production leaves it unset. */
export function setSessionFile(path) {
  sessionFilePath = path
}

/** The login snapshot file. */
export function SESSION_FILE() {
  return sessionFilePath === null ? join(dshHome(), 'dsh-deepseek-pro', 'session.json') : sessionFilePath
}

/** Where the browser half's anonymous endpoint discovery lands. */
export function PROBE_FILE() {
  return join(dshHome(), 'dsh-deepseek-pro', 'dev-probe.json')
}

/** Where the browser half appends its state reports (JSON lines). */
export function REPORT_FILE() {
  return join(dshHome(), 'dsh-deepseek-pro', 'client-report.jsonl')
}

/** Where the conversationId ⇄ DSH session mapping lives. */
export function MAPPINGS_FILE() {
  return join(dshHome(), 'dsh-deepseek-pro', 'mappings.json')
}

/** A partition name the shell issues for a browser guest, and nothing else. */
const GUEST_PARTITION = /^dsh-sidebar-browser-[0-9a-f-]{8,}$/

/** Electron reachability, probed once and reported through the state route. */
let electronStatus = 'unknown'

/** Only DeepSeek cookies belong to this plugin's snapshot, never OAuth sites. */
function isDeepSeekCookie(cookie) {
  if (cookie === null || typeof cookie !== 'object' || typeof cookie.domain !== 'string') return false
  const domain = cookie.domain.replace(/^\./, '').toLowerCase()
  return domain === 'deepseek.com' || domain.endsWith('.deepseek.com')
}

/** Read a JSON request body; a malformed or oversized body reads as null. */
function readJsonBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        req.destroy()
        resolve(null)
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
      } catch {
        resolve(null)
      }
    })
    req.on('error', () => resolve(null))
  })
}

/** Read the saved snapshot. */
export function readSnapshot(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return null
    return {
      cookies: Array.isArray(parsed.cookies) ? parsed.cookies : [],
      storage: Array.isArray(parsed.storage) ? parsed.storage : [],
      cookie: typeof parsed.cookie === 'string' ? parsed.cookie : '',
      savedAt: typeof parsed.savedAt === 'string' ? parsed.savedAt : '',
    }
  } catch {
    return null
  }
}

/** Write the snapshot atomically, user-private, so a crash cannot truncate it. */
export function writeSnapshot(file, snapshot) {
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.tmp`
  writeFileSync(temp, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600 })
  renameSync(temp, file)
}

/** Copy saved cookies onto a partition's session. */
export async function restoreCookies(cookies, snapshot) {
  let restored = 0
  for (const cookie of snapshot.cookies) {
    if (!isDeepSeekCookie(cookie)) continue
    if (typeof cookie.name !== 'string' || typeof cookie.value !== 'string') continue
    const domain = typeof cookie.domain === 'string' ? cookie.domain : ''
    if (domain === '') continue
    const path = typeof cookie.path === 'string' && cookie.path !== '' ? cookie.path : '/'
    const details = {
      url: `${cookie.secure === true ? 'https' : 'http'}://${domain.replace(/^\./, '')}${path}`,
      name: cookie.name,
      value: cookie.value,
      domain,
      path,
      secure: cookie.secure === true,
      httpOnly: cookie.httpOnly === true,
    }
    if (typeof cookie.expirationDate === 'number') details.expirationDate = cookie.expirationDate
    if (typeof cookie.sameSite === 'string') details.sameSite = cookie.sameSite
    try {
      await cookies.set(details)
      restored += 1
    } catch {
      // A cookie the running Electron refuses is not worth failing the whole restore for.
    }
  }
  return restored
}

/** Serialize a partition's cookies, HttpOnly ones included. */
export async function captureCookies(cookies) {
  const list = await cookies.get({})
  return list.filter(isDeepSeekCookie).map((cookie) => ({
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path,
    secure: cookie.secure === true,
    httpOnly: cookie.httpOnly === true,
    ...(typeof cookie.expirationDate === 'number' ? { expirationDate: cookie.expirationDate } : {}),
    ...(typeof cookie.sameSite === 'string' ? { sameSite: cookie.sameSite } : {}),
  }))
}

/** Overridable Electron lookup, so the routes are testable outside Electron. */
let electronLoader = null

/** Replace the Electron lookup. Test seam; production leaves it unset. */
export function setElectronLoader(loader) {
  electronLoader = loader
}

/**
 * Load Electron lazily, two ways: the ESM import is the honest form; the CJS
 * require is the fallback because Electron serves it natively.
 */
async function electronApi() {
  if (electronLoader !== null) return electronLoader()
  const usable = (mod) => {
    if (mod === null || typeof mod !== 'object') return undefined
    if (mod.BrowserWindow !== undefined || mod.session !== undefined) return mod
    const inner = mod.default
    if (inner !== null && typeof inner === 'object'
      && (inner.BrowserWindow !== undefined || inner.session !== undefined)) return inner
    return undefined
  }
  const failures = []
  try {
    const fromImport = usable(await import('electron'))
    if (fromImport !== undefined) return fromImport
    failures.push('esm import resolved but exposed neither BrowserWindow nor session')
  } catch (error) {
    failures.push(`esm import failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  try {
    const fromRequire = usable(requireHere('electron'))
    if (fromRequire !== undefined) return fromRequire
    failures.push('cjs require resolved but exposed neither BrowserWindow nor session')
  } catch (error) {
    failures.push(`cjs require failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  throw new Error(failures.join(' | '))
}

/**
 * The live session of a guest partition, through the Electron main process.
 * @throws when this process cannot reach Electron or refuses the partition.
 */
async function partitionSession(partition) {
  if (!GUEST_PARTITION.test(partition)) throw new Error('dsh-deepseek-pro: not a browser-guest partition')
  const electron = await electronApi()
  if (electron.session === undefined) throw new Error('dsh-deepseek-pro: this process exposes no Electron session API')
  return electron.session.fromPartition(partition)
}

/** Probe Electron once, for the state route's diagnostics. */
export async function electronProbe() {
  try {
    const electron = await electronApi()
    electronStatus = electron.session === undefined ? 'no session API' : 'ready'
  } catch (error) {
    electronStatus = error instanceof Error ? error.message : String(error)
  }
  return electronStatus
}

/** Hand a URL to the OS default browser. */
async function openSystemBrowser(url = PAGE_URL) {
  // rundll32 instead of cmd's `start`: a URL's `&` must survive as one argument.
  const [command, args] = process.platform === 'win32'
    ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin'
      ? ['open', [url]]
      : ['xdg-open', [url]]
  const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true })
  child.unref()
  return 'system-browser'
}

/** Accept only what a browser may open: an absolute http(s) URL. */
function parseExternalUrl(raw) {
  if (typeof raw !== 'string' || raw === '') return null
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
    if (parsed.hostname === '') return null
    return parsed.toString()
  } catch {
    return null
  }
}

/**
 * Register the host half's routes.
 * @param ctx - host context carrying the web server.
 */
export function apply(ctx) {
  const json = (res, status, payload) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(payload))
  }

  // The conversation import engine (serial queue + mapping + session writes).
  const engine = createSyncEngine({
    ctx,
    mappingFile: MAPPINGS_FILE(),
    // shortcut: workspace dir comes from the sync request (the panel knows the
    // active workspace); the host's own cwd is only a fallback.
    defaultWorkspaceDir: process.cwd(),
  })

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.state,
    handler: (req, res) => {
      if (req.method !== 'GET') {
        res.writeHead(405, { allow: 'GET' })
        res.end()
        return
      }
      const file = SESSION_FILE()
      const snapshot = readSnapshot(file)
      json(res, 200, {
        ok: true,
        name,
        version: pkgVersion(),
        url: PAGE_URL,
        stage: 3,
        electron: electronStatus,
        // Counts only: this endpoint is unauthenticated, so the cookie values
        // themselves never leave the snapshot file.
        session: {
          file,
          saved: snapshot === null ? null : {
            cookies: snapshot.cookies.length,
            storage: snapshot.storage.length,
            savedAt: snapshot.savedAt,
          },
        },
        probeFile: existsSync(PROBE_FILE()) ? PROBE_FILE() : null,
      })
    },
  }), 'dsh-deepseek-pro: state route')

  // The guest's session lives in a process-lifetime partition, so the browser
  // half asks this side to put the saved cookies back before it navigates…
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.restore,
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' })
        res.end()
        return
      }
      const body = await readJsonBody(req)
      const partition = body !== null && typeof body.partition === 'string' ? body.partition : ''
      if (!GUEST_PARTITION.test(partition)) {
        json(res, 400, { ok: false, error: 'dsh-deepseek-pro: not a browser-guest partition' })
        return
      }
      const file = SESSION_FILE()
      let snapshot = readSnapshot(file)
      // Fall back to the rolling backup: an older save may be the last one that still
      // held the login cookies (an empty capture used to overwrite them).
      if (snapshot === null || snapshot.cookies.length === 0) {
        const backup = readSnapshot(file + '.bak')
        if (backup !== null && backup.cookies.length > 0) {
          snapshot = {
            cookies: backup.cookies,
            storage: snapshot !== null && snapshot.storage.length > 0 ? snapshot.storage : backup.storage,
            cookie: snapshot !== null && snapshot.cookie !== '' ? snapshot.cookie : backup.cookie,
            savedAt: backup.savedAt,
          }
        }
      }
      if (snapshot === null) {
        json(res, 200, { ok: true, cookies: 0, storage: null, cookie: '', savedAt: '' })
        return
      }
      let restored = 0
      let error = ''
      try {
        const session = await partitionSession(partition)
        restored = await restoreCookies(session.cookies, snapshot)
      } catch (failure) {
        // Without a session API the HttpOnly cookies cannot come back, but the
        // guest still gets its storage and its own cookie string.
        error = failure instanceof Error ? failure.message : String(failure)
      }
      // A snapshot whose userToken value is null would restore the page into the
      // logged-out state and re-save the null (a self-locking loop). Drop that one
      // entry from what the page is seeded with; the user can log in fresh.
      const restorableStorage = Array.isArray(snapshot.storage)
        ? snapshot.storage.filter((entry) => {
          if (!Array.isArray(entry) || entry[0] !== 'userToken' || typeof entry[1] !== 'string') return true
          try {
            const parsed = JSON.parse(entry[1])
            return parsed === null || typeof parsed !== 'object' || (typeof parsed.value === 'string' && parsed.value !== '')
          } catch {
            return true
          }
        })
        : snapshot.storage
      json(res, 200, {
        ok: error === '',
        error,
        cookies: restored,
        storage: restorableStorage,
        cookie: snapshot.cookie,
        savedAt: snapshot.savedAt,
      })
    },
  }), 'dsh-deepseek-pro: session restore route')

  // …and asks it to refresh that snapshot as the page is used.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.save,
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' })
        res.end()
        return
      }
      const body = await readJsonBody(req)
      const partition = body !== null && typeof body.partition === 'string' ? body.partition : ''
      if (!GUEST_PARTITION.test(partition)) {
        json(res, 400, { ok: false, error: 'dsh-deepseek-pro: not a browser-guest partition' })
        return
      }
      const file = SESSION_FILE()
      const previous = readSnapshot(file)
      // A save without site storage (the unload beacon) must not erase what an
      // earlier save captured.
      const storage = body !== null && Array.isArray(body.storage)
        ? body.storage
        : (previous === null ? [] : previous.storage)
      const cookie = body !== null && typeof body.cookie === 'string'
        ? body.cookie
        : (previous === null ? '' : previous.cookie)
      let cookies = previous === null ? [] : previous.cookies
      let error = ''
      try {
        const session = await partitionSession(partition)
        cookies = await captureCookies(session.cookies)
      } catch (failure) {
        error = failure instanceof Error ? failure.message : String(failure)
      }
      // Clearance belongs to the client/challenge that created it, not the login.
      cookies = cookies.filter((entry) => isDeepSeekCookie(entry) && !/^aws-waf-token$/i.test(entry.name))
      const savedStorage = storage.filter((entry) => Array.isArray(entry) && !/^(aws_waf|awswaf)/i.test(entry[0]))
      const savedCookie = cookie.split(';').map((pair) => pair.trim())
        .filter((pair) => pair && !/^aws-waf-token=/i.test(pair)).join('; ')
      // A guest sitting on the login page holds no DeepSeek cookies yet. Writing that
      // empty capture over a good snapshot is what silently kills auto-login, so keep
      // the last good cookie set instead of overwriting it with nothing.
      let keptPrevious = 0
      if (cookies.length === 0 && previous !== null && previous.cookies.length > 0) {
        cookies = previous.cookies
        keptPrevious = cookies.length
      }
      if (previous !== null) {
        try {
          writeSnapshot(file + '.bak', previous)
        } catch {
          // A backup is a convenience, not a requirement.
        }
      }
      // Same for the web login token: a page that was logged out reports no
      // `userToken`; writing that over a good snapshot logs the user out for good.
      let keptToken = false
      const tokenValueOf = (list) => {
        if (!Array.isArray(list)) return null
        const found = list.find((entry) => Array.isArray(entry) && entry[0] === 'userToken')
        if (found === undefined || typeof found[1] !== 'string' || found[1] === '') return null
        try {
          const parsed = JSON.parse(found[1])
          if (parsed === null || typeof parsed !== 'object') return null
          if (typeof parsed.value !== 'string' || parsed.value === '') return null
          return parsed.value
        } catch {
          return null
        }
      }
      const hasUserToken = (list) => tokenValueOf(list) !== null
      let finalStorage = savedStorage
      if (!hasUserToken(savedStorage) && previous !== null && hasUserToken(previous.storage)) {
        const tokenEntry = previous.storage.find((entry) => Array.isArray(entry) && entry[0] === 'userToken')
        finalStorage = [tokenEntry, ...savedStorage.filter((entry) => !(Array.isArray(entry) && entry[0] === 'userToken'))]
        keptToken = true
      }
      writeSnapshot(file, { version: 1, savedAt: new Date().toISOString(), cookies, storage: finalStorage, cookie: savedCookie })
      json(res, 200, { ok: true, cookies: cookies.length, keptPrevious, keptToken, storage: finalStorage.length, cookie: savedCookie !== '', error })
    },
  }), 'dsh-deepseek-pro: session save route')

  // The browser half asks this side to hand the page to the system browser
  // when the shell provides no native guest (a plain web profile).
  // shortcut: system-browser only; add window strategies if a web-profile
  // deployment ever needs an in-window fallback.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.open,
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' })
        res.end()
        return
      }
      try {
        const via = await openSystemBrowser()
        json(res, 200, { ok: true, via })
      } catch (failure) {
        json(res, 500, { ok: false, error: failure instanceof Error ? failure.message : String(failure) })
      }
    },
  }), 'dsh-deepseek-pro: open route')

  // …and hands reply links the page pops into windows to the system browser.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.external,
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' })
        res.end()
        return
      }
      const body = await readJsonBody(req)
      const url = parseExternalUrl(body === null ? null : body.url)
      if (url === null) {
        json(res, 400, { ok: false, error: 'dsh-deepseek-pro: only absolute http(s) URLs can be opened externally' })
        return
      }
      try {
        const via = await openSystemBrowser(url)
        json(res, 200, { ok: true, via })
      } catch (failure) {
        json(res, 500, { ok: false, error: failure instanceof Error ? failure.message : String(failure) })
      }
    },
  }), 'dsh-deepseek-pro: external link route')

  // Anonymous endpoint discovery from the browser half: the probe records
  // endpoint names and HTTP statuses only. It never carries tokens, cookies,
  // or message content, and this handler stores it without logging it.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.probe,
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' })
        res.end()
        return
      }
      const body = await readJsonBody(req, 128 * 1024)
      if (body === null) {
        json(res, 400, { ok: false, error: 'dsh-deepseek-pro: probe body missing or too large' })
        return
      }
      try {
        writeSnapshot(PROBE_FILE(), { at: new Date().toISOString(), ...body })
        json(res, 200, { ok: true })
      } catch (failure) {
        json(res, 500, { ok: false, error: failure instanceof Error ? failure.message : String(failure) })
      }
    },
  }), 'dsh-deepseek-pro: dev probe route')

  // Append-only state reports from the browser half, for diagnosing readiness
  // problems without DevTools. Bounded to the last few hundred lines.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.report,
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' })
        res.end()
        return
      }
      const body = await readJsonBody(req, 64 * 1024)
      if (body === null) {
        json(res, 400, { ok: false })
        return
      }
      try {
        const file = REPORT_FILE()
        mkdirSync(dirname(file), { recursive: true })
        const line = JSON.stringify({ at: new Date().toISOString(), ...body }) + '\n'
        let previous = ''
        try {
          previous = readFileSync(file, 'utf8')
          const lines = previous.split('\n')
          if (lines.length > 400) previous = lines.slice(lines.length - 400).join('\n')
        } catch { previous = '' }
        writeFileSync(file, previous + line, { mode: 0o600 })
        json(res, 200, { ok: true })
      } catch (failure) {
        json(res, 500, { ok: false, error: failure instanceof Error ? failure.message : String(failure) })
      }
    },
  }), 'dsh-deepseek-pro: dev report route')

  // Start importing one DeepSeek conversation into its own DSH session.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.syncStart,
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' })
        res.end()
        return
      }
      const body = await readJsonBody(req, 32 * 1024 * 1024)
      if (body === null) {
        json(res, 400, { ok: false, error: 'dsh-deepseek-pro: sync body missing or too large', code: 'BAD_REQUEST' })
        return
      }
      try {
        const result = await engine.syncConversation(body)
        json(res, 200, result)
      } catch (error) {
        const code = error?.code === 'CANCELLED' ? 'CANCELLED'
          : error?.code === 'NO_PERSISTENCE' ? 'NO_PERSISTENCE'
            : error?.code === 'BAD_REQUEST' ? 'BAD_REQUEST'
              : 'SYNC_FAILED'
        try {
          appendFileSync(join(dshHome(), 'dsh-deepseek-pro', 'sync-error.log'), new Date().toISOString() + ' ' + (error instanceof Error ? error.stack : String(error)) + '\n', 'utf8')
        } catch { /* logging must never break the error path */ }
        json(res, code === 'BAD_REQUEST' ? 400 : 500, {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          code,
        })
      }
    },
  }), 'dsh-deepseek-pro: sync start route')

  // The workspace list, so the sync panel can offer a target choice (defaults
  // to the workspace named like "同步", else the most recently used one).
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.workspaces,
    handler: (req, res) => {
      if (req.method !== 'GET') {
        res.writeHead(405, { allow: 'GET' })
        res.end()
        return
      }
      let workspaces = []
      try {
        const registry = ctx.get('workspaceRegistry')
        if (registry !== undefined && typeof registry.list === 'function') {
          workspaces = registry.list()
            .filter((workspace) => workspace !== null && typeof workspace === 'object' && typeof workspace.path === 'string')
            .map((workspace) => ({ path: workspace.path, title: typeof workspace.title === 'string' ? workspace.title : '' }))
        }
      } catch {
        // Optional service: an empty list just means "automatic target".
      }
      json(res, 200, { ok: true, workspaces })
    },
  }), 'dsh-deepseek-pro: workspaces route')

  // Mapping summary and queue state.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.syncStatus,
    handler: async (req, res) => {
      if (req.method !== 'GET') {
        res.writeHead(405, { allow: 'GET' })
        res.end()
        return
      }
      json(res, 200, await engine.status())
    },
  }), 'dsh-deepseek-pro: sync status route')

  // Cancel one pending conversation sync, or all of them.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.syncCancel,
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' })
        res.end()
        return
      }
      const body = await readJsonBody(req)
      const conversationId = body !== null && typeof body.conversationId === 'string' ? body.conversationId : ''
      const cancelled = engine.cancel(conversationId)
      json(res, 200, { ok: true, cancelled: cancelled === true ? 'one' : 'all', conversationId: conversationId || null })
    },
  }), 'dsh-deepseek-pro: sync cancel route')

  /* ── Session management (delete / move / favorite-tag-note) ───────────── */

  /** Resolve one session's storage directory under $DSH_HOME/sessions. */
  const resolveSessionDir = (sessionId) => {
    const root = join(dshHome(), 'sessions')
    const stack = [root]
    while (stack.length > 0) {
      const current = stack.pop()
      let entries
      try {
        entries = readdirSync(current, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        const full = join(current, entry.name)
        if (entry.name === sessionId) return full
        stack.push(full)
      }
    }
    return null
  }

  /** The workspace that currently lists this session, if any. */
  const workspaceOf = (sessionId) => {
    const registry = ctx.get('workspaceRegistry')
    if (registry === undefined || typeof registry.list !== 'function') return undefined
    return registry.list().find((workspace) => Array.isArray(workspace?.sessionIds) && workspace.sessionIds.includes(sessionId))
  }

  /** Directory name DSH uses for a workspace cwd (ASCII kept, others ~HEX~). */
  const encodeWorkspaceDir = (workspacePath) => {
    const normalized = resolve(workspacePath)
    let encoded = ''
    for (const char of normalized) {
      const code = char.codePointAt(0)
      if (char === ':' || char === '/' || char === '\\') encoded += char === ':' ? '' : '-'
      else if (code < 128) encoded += char
      else encoded += '~' + code.toString(16).toUpperCase().padStart(4, '0') + '~'
    }
    return `--${encoded}--`
  }

  /**
   * Rewrite the session header's `cwd` (the first log frame) so the session
   * belongs to another workspace. The remaining frames are appended after the
   * rebuilt header byte for byte.
   * @returns whether the header actually changed.
   */
  const rewriteSessionCwd = (sessionDir, newCwd) => {
    for (const name of ['session.v4.jsonl.zstd', 'session.v4.jsonl']) {
      const file = join(sessionDir, name)
      if (!existsSync(file)) continue
      const raw = readFileSync(file)
      if (!name.endsWith('.zstd')) {
        const lines = raw.toString('utf8').split('\n')
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].trim() === '') continue
          const parsed = JSON.parse(lines[i])
          if (parsed?.type !== 'session') break
          if (parsed.cwd === newCwd) return false
          parsed.cwd = newCwd
          lines[i] = JSON.stringify(parsed)
          writeFileSync(file, lines.join('\n'))
          return true
        }
        return false
      }
      const starts = []
      for (let i = 0; i + 4 <= raw.length; i++) {
        if (raw[i] === 0x28 && raw[i + 1] === 0xb5 && raw[i + 2] === 0x2f && raw[i + 3] === 0xfd) starts.push(i)
      }
      if (starts.length === 0) return false
      const end = starts.length > 1 ? starts[1] : raw.length
      const first = zstdDecompressSync(raw.subarray(starts[0], end)).toString('utf8')
      const lines = first.split('\n')
      let changed = false
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].trim() === '') continue
        const parsed = JSON.parse(lines[i])
        if (parsed?.type !== 'session') break
        if (parsed.cwd === newCwd) return false
        parsed.cwd = newCwd
        lines[i] = JSON.stringify(parsed)
        changed = true
        break
      }
      if (!changed) return false
      const rebuilt = Buffer.concat([
        zstdCompressSync(Buffer.from(lines.join('\n'), 'utf8')),
        raw.subarray(end),
      ])
      writeFileSync(file, rebuilt)
      return true
    }
    return false
  }

  const META_FILE = () => join(dshHome(), 'dsh-deepseek-pro', 'session-meta.json')

  const readMeta = () => {
    try {
      const parsed = JSON.parse(readFileSync(META_FILE(), 'utf8').replace(/^\uFEFF/, ''))
      return parsed !== null && typeof parsed === 'object' && parsed.entries !== null && typeof parsed.entries === 'object' ? parsed : { version: 1, entries: {} }
    } catch {
      return { version: 1, entries: {} }
    }
  }

  const writeMeta = (meta) => {
    const file = META_FILE()
    mkdirSync(dirname(file), { recursive: true })
    const temp = `${file}.tmp`
    writeFileSync(temp, JSON.stringify(meta, null, 2), { mode: 0o600 })
    renameSync(temp, file)
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.sessionMeta,
    handler: async (req, res) => {
      if (req.method === 'GET') {
        json(res, 200, readMeta())
        return
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'GET, POST' })
        res.end()
        return
      }
      const body = await readJsonBody(req)
      const sessionId = body !== null && typeof body.sessionId === 'string' ? body.sessionId : ''
      if (sessionId === '') {
        json(res, 400, { ok: false, error: 'sessionId is required' })
        return
      }
      const meta = readMeta()
      const current = meta.entries[sessionId] ?? { favorite: false, tag: '', note: '' }
      meta.entries[sessionId] = {
        ...current,
        ...(typeof body.favorite === 'boolean' ? { favorite: body.favorite } : {}),
        ...(typeof body.tag === 'string' ? { tag: body.tag } : {}),
        ...(typeof body.note === 'string' ? { note: body.note } : {}),
        updatedAt: new Date().toISOString(),
      }
      writeMeta(meta)
      json(res, 200, { ok: true, entry: meta.entries[sessionId] })
    },
  }), 'dsh-deepseek-pro: session meta route')

  // Tail of the diagnostics log, for the in-panel troubleshooting view.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.reportRecent,
    handler: (req, res) => {
      if (req.method !== 'GET') {
        res.writeHead(405, { allow: 'GET' })
        res.end()
        return
      }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const want = Math.min(200, Math.max(1, Number(url.searchParams.get('lines') ?? 20) || 20))
      const file = join(dshHome(), 'dsh-deepseek-pro', 'client-report.jsonl')
      let lines = []
      try {
        const text = readFileSync(file, 'utf8')
        lines = text.split('\n').filter((line) => line.trim() !== '').slice(-want)
      } catch {
        lines = []
      }
      json(res, 200, { ok: true, lines })
    },
  }), 'dsh-deepseek-pro: report tail route')

  // Favorite/tag/note export and import (JSON, for backup or migration).
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.metaExport,
    handler: (req, res) => {
      if (req.method !== 'GET') {
        res.writeHead(405, { allow: 'GET' })
        res.end()
        return
      }
      json(res, 200, { ok: true, meta: readMeta() })
    },
  }), 'dsh-deepseek-pro: meta export route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.metaImport,
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' })
        res.end()
        return
      }
      const body = await readJsonBody(req, 8 * 1024 * 1024)
      const incoming = body !== null && typeof body === 'object' && body.entries !== null && typeof body.entries === 'object' ? body.entries : null
      if (incoming === null) {
        json(res, 400, { ok: false, error: 'entries expected' })
        return
      }
      const meta = readMeta()
      let merged = 0
      for (const [sessionId, value] of Object.entries(incoming)) {
        if (typeof sessionId !== 'string' || sessionId === '' || value === null || typeof value !== 'object') continue
        meta.entries[sessionId] = {
          ...(meta.entries[sessionId] ?? {}),
          ...(typeof value.favorite === 'boolean' ? { favorite: value.favorite } : {}),
          ...(typeof value.tag === 'string' ? { tag: value.tag } : {}),
          ...(typeof value.note === 'string' ? { note: value.note } : {}),
          updatedAt: new Date().toISOString(),
        }
        merged += 1
      }
      writeMeta(meta)
      json(res, 200, { ok: true, merged })
    },
  }), 'dsh-deepseek-pro: meta import route')

  // Every DSH session of a workspace (or all workspaces), with its stored title.
  // The panel lists these next to the DeepSeek conversations so a workspace view
  // also shows sessions this plugin never imported.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.sessions,
    handler: async (req, res) => {
      if (req.method !== 'GET') {
        res.writeHead(405, { allow: 'GET' })
        res.end()
        return
      }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const wanted = url.searchParams.get('workspacePath') ?? ''
      const registry = ctx.get('workspaceRegistry')
      const persistence = ctx.get('sessionPersistence')
      const out = []
      const titleOf = async (sessionId) => {
        let title = ''
        let cwd = ''
        try {
          const snapshot = persistence === undefined || typeof persistence.stat !== 'function' ? undefined : await persistence.stat(sessionId)
          title = typeof snapshot?.header?.title === 'string' ? snapshot.header.title : ''
          cwd = typeof snapshot?.header?.cwd === 'string' ? snapshot.header.cwd : ''
        } catch {
          title = ''
          cwd = ''
        }
        // The stored log's mtime is the last time this session gained events —
        // the "most recent conversation" ordering the panel sorts by.
        let updatedAt = 0
        try {
          const dir = resolveSessionDir(sessionId)
          if (dir !== null) {
            for (const name of ['session.v4.jsonl.zstd', 'session.v4.jsonl']) {
              try {
                updatedAt = statSync(join(dir, name)).mtimeMs
                break
              } catch {
                // try the next artifact name
              }
            }
          }
        } catch {
          updatedAt = 0
        }
        return { title, cwd, updatedAt }
      }
      if (registry !== undefined && typeof registry.list === 'function') {
        // Archived sessions live in their own set, not in any workspace's sessionIds.
        const archived = Array.isArray(registry.archivedSessionIds) ? registry.archivedSessionIds : []
        if (wanted === '__archived__' || wanted === '') {
          if (wanted === '__archived__') {
            for (const sessionId of archived) {
              // A deleted session can leave its id in the archive set; without this
              // check the list keeps showing ghosts that can no longer be opened.
              if (resolveSessionDir(sessionId) === null) {
                try { await registry.unarchiveSession(sessionId) } catch { /* best effort */ }
                continue
              }
              const info = await titleOf(sessionId)
              out.push({ sessionId, title: info.title, cwd: info.cwd, updatedAt: info.updatedAt, workspace: '已归档', workspacePath: '__archived__' })
            }
          }
        }
        for (const workspace of registry.list()) {
          if (wanted !== '' && wanted !== '__archived__' && (typeof workspace?.path !== 'string' || resolve(workspace.path) !== resolve(wanted))) continue
          if (wanted === '__archived__') continue
          const ids = Array.isArray(workspace?.sessionIds) ? workspace.sessionIds : []
          for (const sessionId of ids) {
            if (resolveSessionDir(sessionId) === null) continue
            const info = await titleOf(sessionId)
            out.push({ sessionId, title: info.title, cwd: info.cwd, updatedAt: info.updatedAt, workspace: typeof workspace.title === 'string' ? workspace.title : '', workspacePath: typeof workspace.path === 'string' ? workspace.path : '' })
          }
        }
      }
      json(res, 200, { ok: true, sessions: out })
    },
  }), 'dsh-deepseek-pro: sessions route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.sessionDelete,
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' })
        res.end()
        return
      }
      const body = await readJsonBody(req)
      const ids = Array.isArray(body?.sessionIds) ? body.sessionIds.filter((id) => typeof id === 'string' && id !== '') : []
      const results = []
      for (const sessionId of ids) {
        try {
          // Detach from EVERY workspace, not just the one we found: a detach is
          // what publishes the workspace feed frame that repaints the sidebar, so
          // the deleted row disappears immediately instead of on the next restart.
          const registry = ctx.get('workspaceRegistry')
          if (registry !== undefined && typeof registry.list === 'function') {
            for (const ws of registry.list()) {
              if (ws !== null && typeof ws.detachSession === 'function' && Array.isArray(ws.sessionIds) && ws.sessionIds.includes(sessionId)) {
                await ws.detachSession(sessionId).catch(() => {})
              }
            }
          }
          const dir = resolveSessionDir(sessionId)
          if (dir === null) {
            // Already gone: clean the archive set so no ghost row survives.
            const registry = ctx.get('workspaceRegistry')
            if (registry !== undefined && typeof registry.unarchiveSession === 'function') {
              try { await registry.unarchiveSession(sessionId) } catch { /* not archived */ }
            }
            results.push({ sessionId, ok: true, alreadyGone: true })
            continue
          }
          // One-click permanent delete, exactly as asked: no snapshot, no trash.
          rmSync(dir, { recursive: true, force: true })
          // Drop the projection cache too: a stale cache file keeps the session
          // visible in DSH's sidebar after a restart ("未分组" ghosts).
          try { rmSync(join(dshHome(), 'storages', 'session_projcache', 'sessions', sessionId + '.json'), { force: true }) } catch { /* best effort */ }
          try { pruneContextCache(sessionId) } catch { /* best effort */ }
          // Tell the client the session is gone: it listens for this frame and drops
          // the row from its store, so the sidebar repaints without a restart and
          // nothing lands in the "未分组" bucket.
          try { ctx.emit('api-session/removed', sessionId) } catch { /* older host: listed after restart */ }
          results.push({ sessionId, ok: true, purged: true })
        } catch (error) {
          results.push({ sessionId, ok: false, error: error instanceof Error ? error.message : String(error) })
        }
      }
      // A mapping must not point at a session that no longer exists.
      try {
        const store = loadMappings(MAPPINGS_FILE())
        let changed = false
        for (const key of Object.keys(store.entries)) {
          const entry = store.entries[key]
          if (entry !== null && typeof entry === 'object' && ids.includes(entry.sessionId)) {
            store.entries[key] = { ...entry, sessionId: null, synced: [], syncedCount: 0, turns: 0, status: 'new', error: '' }
            changed = true
          }
        }
        if (changed) saveMappings(MAPPINGS_FILE(), store)
      } catch {
        // Mapping cleanup is best effort; the session itself is already gone.
      }
      json(res, 200, { ok: results.every((r) => r.ok), results })
    },
  }), 'dsh-deepseek-pro: session delete route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.sessionMove,
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' })
        res.end()
        return
      }
      const body = await readJsonBody(req)
      const ids = Array.isArray(body?.sessionIds) ? body.sessionIds.filter((id) => typeof id === 'string' && id !== '') : []
      const targetDir = typeof body?.workspaceDir === 'string' ? body.workspaceDir : ''
      const registry = ctx.get('workspaceRegistry')
      const target = registry === undefined || typeof registry.list !== 'function'
        ? undefined
        : registry.list().find((workspace) => typeof workspace?.path === 'string' && resolve(workspace.path) === resolve(targetDir))
      if (target === undefined) {
        json(res, 404, { ok: false, error: `workspace not found: ${targetDir}` })
        return
      }
      const results = []

      const targetSessionDir = (() => {
        const dirs = new Set()
        for (const sessionId of Array.isArray(target.sessionIds) ? target.sessionIds : []) {
          const dir = resolveSessionDir(sessionId)
          if (dir !== null) dirs.add(dirname(dir))
        }
        if (dirs.size > 0) return [...dirs][0]
        return join(dshHome(), 'sessions', encodeWorkspaceDir(targetDir))
      })()
      for (const sessionId of ids) {
        let copied = null
        let backupDir = null
        let originalDir = null
        let attached = false
        try {
          const current = workspaceOf(sessionId)
          const dir = resolveSessionDir(sessionId)
          if (dir === null) {
            results.push({ sessionId, ok: false, error: 'session directory not found' })
            continue
          }
          originalDir = dirname(dir)
          const sameDir = resolve(originalDir) === resolve(targetSessionDir)
          if (!sameDir) {
            // Phase 1: COPY, never move. The original stays intact until the
            // target workspace has accepted the session.
            mkdirSync(targetSessionDir, { recursive: true })
            copied = join(targetSessionDir, sessionId)
            cpSync(dir, copied, { recursive: true })
            // The registry validates the session header's cwd, so the copy must
            // claim the target workspace path before it can be attached.
            rewriteSessionCwd(copied, targetDir)
            // Park the original out of the way (unique ids must not coexist).
            backupDir = join(dshHome(), 'dsh-deepseek-pro', 'backups', `move-${Date.now()}-${sessionId}`)
            mkdirSync(dirname(backupDir), { recursive: true })
            cpSync(dir, backupDir, { recursive: true })
            rmSync(dir, { recursive: true, force: true })
          }
          // Phase 2: join the target and verify the registry really lists it.
          // The registry validates the header cwd it loaded at startup, so a
          // just-rewritten header is only visible after a restart: keep the disk
          // move in that case and let 「修复归属」 finish the job.
          try {
            await target.attachSession(sessionId)
          } catch (attachError) {
            if (/its cwd resolves to/i.test(String(attachError?.message ?? ''))) {
              results.push({
                sessionId,
                ok: false,
                needsRestart: true,
                movedTo: targetSessionDir,
                error: '已迁移到目标目录；重启 DSH 后点「修复归属」完成归属（注册表缓存的是启动时的 cwd）',
              })
              continue
            }
            throw attachError
          }
          attached = true
          const landed = workspaceOf(sessionId)
          if (landed === undefined || landed.id !== target.id) {
            throw new Error('target workspace did not accept the session')
          }
          // Phase 3: leave the old workspace and drop the duplicated copy.
          if (current !== undefined && current.id !== target.id && typeof current.detachSession === 'function') {
            await current.detachSession(sessionId)
          }
          if (copied !== null && backupDir !== null) rmSync(backupDir, { recursive: true, force: true })
          results.push({ sessionId, ok: true, movedTo: targetSessionDir })
        } catch (error) {
          // Rollback: undo the copy and any half-done attach, keep the original.
          try {
            if (copied !== null) rmSync(copied, { recursive: true, force: true })
          } catch {
            // best effort
          }
          if (attached) {
            try { await target.detachSession(sessionId) } catch { /* already gone */ }
          }
          // Restore the original directory: nothing was lost.
          if (backupDir !== null && originalDir !== null && existsSync(backupDir)) {
            try {
              mkdirSync(originalDir, { recursive: true })
              cpSync(backupDir, join(originalDir, sessionId), { recursive: true })
              rmSync(backupDir, { recursive: true, force: true })
            } catch {
              // The backup stays on disk as a last resort.
            }
          }
          results.push({ sessionId, ok: false, rolledBack: true, error: error instanceof Error ? error.message : String(error) })
        }
      }
      json(res, 200, { ok: results.every((r) => r.ok), results })
    },
  }), 'dsh-deepseek-pro: session move route')

  // Safety net: re-attach every stored session that sits inside a workspace's
  // directory but is missing from that workspace's registry list (the "未分组"
  // shape a failed move used to leave behind).
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.sessionRepair,
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' })
        res.end()
        return
      }
      const registry = ctx.get('workspaceRegistry')
      if (registry === undefined || typeof registry.list !== 'function') {
        json(res, 200, { ok: false, error: 'workspace registry unavailable' })
        return
      }
      const repaired = []
      const failed = []
      const sessionsRoot = join(dshHome(), 'sessions')
      for (const workspace of registry.list()) {
        const candidateDirs = new Set()
        for (const sessionId of Array.isArray(workspace.sessionIds) ? workspace.sessionIds : []) {
          const dir = resolveSessionDir(sessionId)
          if (dir !== null) candidateDirs.add(dirname(dir))
        }
        if (typeof workspace.path === 'string' && workspace.path !== '') {
          candidateDirs.add(join(sessionsRoot, encodeWorkspaceDir(workspace.path)))
        }
        for (const dir of candidateDirs) {
          let entries
          try {
            entries = readdirSync(dir, { withFileTypes: true })
          } catch {
            continue
          }
          for (const entry of entries) {
            if (!entry.isDirectory()) continue
            const sessionId = entry.name
            if (Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sessionId)) continue
            try {
              await workspace.attachSession(sessionId)
              repaired.push({ sessionId, workspace: workspace.title || workspace.path })
            } catch (error) {
              failed.push({ sessionId, error: error instanceof Error ? error.message : String(error) })
            }
          }
        }
      }
      json(res, 200, { ok: true, repaired, failed })
    },
  }), 'dsh-deepseek-pro: session repair route')



  // ── Session ⇄ customer bindings ───────────────────────────────────────────
  // Each session is meant to serve exactly one customer. The binding lives in the
  // session itself (`客户：<名字>` in the first user message); a manual override in
  // this plugin's data directory covers sessions bound another way. The panel
  // lists both and flags a customer bound in more than one session (串台).
  const bindingsFile = () => join(dshHome(), 'dsh-deepseek-pro', 'bindings.json')

  const loadBindingOverrides = () => {
    try {
      const parsed = JSON.parse(readFileSync(bindingsFile(), 'utf8'))
      return parsed !== null && typeof parsed === 'object' && parsed.overrides !== null && typeof parsed.overrides === 'object'
        ? parsed.overrides
        : {}
    } catch {
      return {}
    }
  }

  const saveBindingOverrides = (overrides) => {
    const dir = join(dshHome(), 'dsh-deepseek-pro')
    mkdirSync(dir, { recursive: true })
    writeFileSync(bindingsFile(), JSON.stringify({ version: 1, overrides }, null, 2), { mode: 0o600 })
  }

  /** Title + first user message of one stored session (frame scan, bounded). */
  const readSessionHead = (sessionDir) => {
    const file = join(sessionDir, 'session.v4.jsonl.zstd')
    const result = { title: '', firstUser: '', cwd: '' }
    let raw
    try {
      raw = readFileSync(file)
    } catch {
      return result
    }
    const frames = []
    for (let index = 0; index + 4 <= raw.length; index++) {
      if (raw[index] === 0x28 && raw[index + 1] === 0xb5 && raw[index + 2] === 0x2f && raw[index + 3] === 0xfd) frames.push(index)
    }
    let decoded = ''
    const limit = Math.min(frames.length, 12)
    for (let index = 0; index < limit; index++) {
      const end = index + 1 < frames.length ? frames[index + 1] : raw.length
      try {
        decoded += zstdDecompressSync(raw.subarray(frames[index], end)).toString('utf8')
      } catch {
        break
      }
      if (decoded.includes('"user/message"') && decoded.includes('"session/title"')) break
    }
    for (const line of decoded.split('\n')) {
      if (line.trim() === '') continue
      let event
      try {
        event = JSON.parse(line)
      } catch {
        continue
      }
      if (event.type === 'session' && typeof event.cwd === 'string') result.cwd = event.cwd
      if (event.type === 'session/title' && result.title === '') result.title = String(event.data?.title ?? '')
      if (event.type === 'user/message' && result.firstUser === '') result.firstUser = contentText(event.data?.message?.content)
      if (result.title !== '' && result.firstUser !== '') break
    }
    return result
  }

  const scanBindings = () => {
    const overrides = loadBindingOverrides()
    const root = join(dshHome(), 'sessions')
    const sessions = []
    let groups = []
    try {
      groups = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory())
    } catch {
      groups = []
    }
    for (const group of groups) {
      const groupDir = join(root, group.name)
      let entries = []
      try {
        entries = readdirSync(groupDir, { withFileTypes: true }).filter((entry) => entry.isDirectory())
      } catch {
        continue
      }
      for (const entry of entries) {
        const sessionDir = join(groupDir, entry.name)
        const head = readSessionHead(sessionDir)
        const manual = typeof overrides[entry.name] === 'string' ? String(overrides[entry.name]).trim() : ''
        const auto = parseCustomer(head.firstUser)
        const customer = manual !== '' ? manual : auto
        sessions.push({
          sessionId: entry.name,
          title: head.title !== '' ? head.title : (head.firstUser.split('\n')[0] ?? '').slice(0, 40),
          workspaceDir: head.cwd,
          customer,
          source: manual !== '' ? 'manual' : (auto !== '' ? 'message' : 'none'),
        })
      }
    }
    sessions.sort((left, right) => left.customer.localeCompare(right.customer, 'zh-Hans-CN') || left.title.localeCompare(right.title, 'zh-Hans-CN'))
    return { sessions, duplicates: duplicateCustomers(sessions) }
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.bindings,
    handler: (req, res) => {
      if (req.method !== 'GET') {
        res.writeHead(405, { allow: 'GET' })
        res.end()
        return
      }
      try {
        json(res, 200, scanBindings())
      } catch (error) {
        json(res, 200, { sessions: [], duplicates: {}, error: error instanceof Error ? error.message : String(error) })
      }
    },
  }))

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.bindingSet,
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' })
        res.end()
        return
      }
      let body = {}
      try {
        body = await readJsonBody(req, 64 * 1024)
      } catch {
        json(res, 200, { ok: false, error: 'invalid JSON' })
        return
      }
      const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : ''
      if (sessionId === '') {
        json(res, 200, { ok: false, error: 'sessionId required' })
        return
      }
      const overrides = loadBindingOverrides()
      const customer = typeof body?.customer === 'string' ? body.customer.trim() : ''
      if (customer === '') delete overrides[sessionId]
      else overrides[sessionId] = customer
      try {
        saveBindingOverrides(overrides)
        json(res, 200, { ok: true, ...scanBindings() })
      } catch (error) {
        json(res, 200, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
  }))
  // Startup sweep: projection caches whose session directory is gone keep ghost
  // rows in the sidebar. Drop them (and tell clients) before the UI lists them.
  /** Rewrite the dsh-context overview cache without entries this predicate rejects. */
  const pruneContextCacheBy = (shouldDrop) => {
    const cacheDir = join(dshHome(), 'storages', 'dsh-context', 'overview-cache.v3')
    let names = []
    try {
      names = readdirSync(cacheDir).filter((name) => name.endsWith('.json'))
    } catch {
      return 0
    }
    let dropped = 0
    for (const name of names) {
      const file = join(cacheDir, name)
      let parsed
      try {
        parsed = JSON.parse(readFileSync(file, 'utf8'))
      } catch {
        continue
      }
      if (!Array.isArray(parsed?.sessions)) continue
      const before = parsed.sessions.length
      parsed.sessions = parsed.sessions.filter((item) => {
        const id = item?.materialization?.facts?.id
        if (typeof id !== 'string' || id === '') return true
        return !shouldDrop(id)
      })
      if (parsed.sessions.length !== before) {
        try {
          writeFileSync(file, JSON.stringify(parsed), { mode: 0o600 })
          dropped += before - parsed.sessions.length
        } catch {
          // best effort
        }
      }
    }
    return dropped
  }

  const pruneContextCache = (sessionId) => pruneContextCacheBy((id) => id === sessionId)

  const sweepStaleProjections = () => {
    const cacheDir = join(dshHome(), 'storages', 'session_projcache', 'sessions')
    let names = []
    try {
      names = readdirSync(cacheDir).filter((name) => name.endsWith('.json'))
    } catch {
      return
    }
    const live = new Set()
    try {
      for (const group of readdirSync(join(dshHome(), 'sessions'), { withFileTypes: true })) {
        if (!group.isDirectory()) continue
        const groupDir = join(dshHome(), 'sessions', group.name)
        for (const entry of readdirSync(groupDir, { withFileTypes: true })) {
          if (entry.isDirectory()) live.add(entry.name)
        }
      }
    } catch {
      return
    }
    let removed = 0
    for (const name of names) {
      const sessionId = name.slice(0, -'.json'.length)
      if (live.has(sessionId)) continue
      try {
        rmSync(join(cacheDir, name), { force: true })
        try { ctx.emit('api-session/removed', sessionId) } catch { /* older host */ }
        removed += 1
      } catch {
        // best effort
      }
    }
    let dropped = 0
    try {
      dropped = pruneContextCacheBy((id) => !live.has(id))
    } catch {
      dropped = 0
    }
    if (removed > 0 || dropped > 0) {
      try { ctx.logger?.info?.(`dsh-deepseek-pro: cleared ${removed} stale projection cache file(s), ${dropped} context cache entr(ies)`) } catch { /* logging optional */ }
    }
  }
  try { sweepStaleProjections() } catch { /* never block startup */ }

  void electronProbe()
}
