/**
 * dsh-deepseek-pro — browser half.
 *
 * One sidebar entry that renders the official chat.deepseek.com web app inside
 * the DSH window, filling the center column like any other full-page view.
 *
 * The page is the host's native browser guest, not an iframe: the renderer
 * asks `globalThis.dshDesktop.browser` for a reservation and attaches a
 * `<webview>` whose `src` is `about:blank#<lease>` and whose `partition`
 * matches; the shell's `will-attach-webview` approves it and rewrites the web
 * preferences. The guest element lives outside the React tree, in a container
 * this plugin owns at the document root, so switching panels hides the guest
 * instead of destroying it — the page and its login survive for the whole app
 * run, and the host half keeps them alive across restarts.
 *
 * React comes from the browser module table; everything else is plain DOM.
 * New code throughout: no files, storage, or runtime state are shared with
 * @jaychang1989/dsh-webchat.
 */
window.__ModuleLoader__.load({
	id: "dsh-deepseek-pro",
	factory: (require) => {
		const React = require("react")
		const h = React.createElement

		/** This plugin's panel ids: the sidebar rows and the main cells share them. */
		const PANEL_ID = "deepseek-pro"
		const SYNC_PANEL_ID = "deepseek-sync"
		/** The page this plugin exists to show. */
		const PAGE_URL = "https://chat.deepseek.com/"
		/**
		 * Same-origin seed page. localStorage and document.cookie can only be
		 * written while a document of the same origin is loaded, so the saved
		 * login is written HERE, before the app boots — writing after the app
		 * already redirected to /sign_in is what kept losing the login.
		 */
		const SEED_URL = PAGE_URL + "__dsh_deepseek_pro_seed"
		/** Storage identity: one guest partition per identity, per app run. */
		const STORAGE_IDENTITY = "dsh-deepseek-pro"
		/** Host routes. */
		const ROUTES = {
			state: "/api/dsh-deepseek-pro/state",
			restore: "/api/dsh-deepseek-pro/session/restore",
			save: "/api/dsh-deepseek-pro/session/save",
			open: "/api/dsh-deepseek-pro/open",
			external: "/api/dsh-deepseek-pro/external",
			probe: "/api/dsh-deepseek-pro/dev/probe",
			syncStart: "/api/dsh-deepseek-pro/sync/start",
			syncStatus: "/api/dsh-deepseek-pro/sync/status",
			syncCancel: "/api/dsh-deepseek-pro/sync/cancel",
			workspaces: "/api/dsh-deepseek-pro/workspaces",
			sessionDelete: "/api/dsh-deepseek-pro/session/delete",
			sessionMove: "/api/dsh-deepseek-pro/session/move",
			sessionMeta: "/api/dsh-deepseek-pro/session/meta",
			sessions: "/api/dsh-deepseek-pro/sessions",
			sessionRepair: "/api/dsh-deepseek-pro/session/repair",
			bindings: "/api/dsh-deepseek-pro/bindings",
			bindingSet: "/api/dsh-deepseek-pro/bindings/set",
			reportRecent: "/api/dsh-deepseek-pro/dev/report/recent",
			metaExport: "/api/dsh-deepseek-pro/session/meta/export",
			metaImport: "/api/dsh-deepseek-pro/session/meta/import",
			report: "/api/dsh-deepseek-pro/dev/report",
		}
		/** Client build marker: proves which browser-half code is actually running. */
		const CLIENT_VERSION = "1.3.2"
		/** How often the guest's own storage is snapshotted while it is open. */
		const SAVE_INTERVAL_MS = 30000
		/** Delay before the one-off dev probe, so the app can settle. */
		const PROBE_DELAY_MS = 2500
		/** Readiness watchdog: a stuck restore must not block the plugin forever. */
		const WATCHDOG_MS = 20000

		const STYLE_ID = "dsh-deepseek-pro-style"
		const OVERLAY_ATTR = "data-dsh-deepseek-pro-overlay"

		/** Locale at read time, so the label thunk follows the app's language. */
		function localeTag() {
			return String(document.documentElement.getAttribute("lang")
				|| (typeof navigator === "object" ? navigator.language : "")
				|| "").toLowerCase()
		}

		function isChinese() {
			return localeTag().indexOf("zh") === 0
		}

		/** Every visible string this plugin owns. */
		function copy() {
			if (isChinese()) return {
				label: "DeepSeek Pro",
				title: "DeepSeek Pro",
				failed: "载入失败",
				fallbackNote: "这个 Harness 没有提供原生浏览器访客（桌面端才有），无法在窗口内显示官方页面。",
				fallbackAction: "在默认浏览器中打开",
				fallbackOpened: "已交给系统默认浏览器打开",
				fallbackFailed: "打开失败",
				refresh: "刷新 DeepSeek 页面",
				syncLabel: "DeepSeek 同步",
				syncTitle: "历史会话同步",
				syncNeedGuest: "正在打开 DeepSeek 网页…若长时间没反应，先切到「DeepSeek Pro」面板确认网页能正常打开，再回来点刷新。",
				forceEnable: "跳过等待，直接启用同步",
				syncLoadList: "加载历史列表",
				syncLoading: "加载中…",
				syncListLoaded: "已加载",
				syncListIncomplete: "（可能不完整）",
				syncSearch: "搜索会话…",
				syncSelectAll: "全选",
				syncClearSel: "取消全选",
				syncRefresh: "刷新",
				syncSync: "同步所选",
				syncCancel: "取消任务",
				syncSyncing: "同步中…",
				syncEmpty: "没有可显示的会话",
				syncError: "错误",
				syncDone: "已同步",
				syncNone: "未同步",
				syncNoSelection: "请先勾选要同步的会话",
				syncResult: "导入 {0} 条，跳过 {1} 条",
				syncSession: "DSH 会话",
				syncListFail: "读取历史列表失败",
				syncWorkspaceAuto: "目标工作区：自动",
				syncWorkspace: "目标工作区",
			}
			return {
				label: "DeepSeek Pro",
				title: "DeepSeek Pro",
				failed: "Could not load it",
				fallbackNote: "This Harness provides no native browser guest (only the desktop app does), so the official page cannot render in the window.",
				fallbackAction: "Open in the default browser",
				fallbackOpened: "Handed to the system default browser",
				fallbackFailed: "Could not open it",
				refresh: "Refresh the DeepSeek page",
				syncLabel: "DeepSeek Sync",
				syncTitle: "Conversation sync",
				syncNeedGuest: "Opening the DeepSeek page… If nothing happens, switch to the DeepSeek Pro panel to confirm the page loads, then come back and refresh.",
				forceEnable: "Skip the wait and enable sync",
				syncLoadList: "Load history",
				syncLoading: "Loading…",
				syncListLoaded: "Loaded",
				syncListIncomplete: " (possibly incomplete)",
				syncSearch: "Search conversations…",
				syncSelectAll: "Select all",
				syncClearSel: "Clear selection",
				syncRefresh: "Refresh",
				syncSync: "Sync selected",
				syncCancel: "Cancel tasks",
				syncSyncing: "Syncing…",
				syncEmpty: "No conversations to show",
				syncError: "Error",
				syncDone: "Synced",
				syncNone: "Not synced",
				syncNoSelection: "Select conversations to sync first",
				syncResult: "Imported {0}, skipped {1}",
				syncSession: "DSH session",
				syncListFail: "Could not read the conversation list",
				syncWorkspaceAuto: "Target workspace: automatic",
				syncWorkspace: "Target workspace",
			}
		}

		const CSS = [
			".dsp-host{width:100%;height:100%;min-width:0;min-height:0;display:flex;align-items:center;justify-content:center}",
			"[" + OVERLAY_ATTR + "]{position:fixed;display:none;z-index:40}",
			"[" + OVERLAY_ATTR + "] webview{-webkit-app-region:no-drag;border:0;flex:auto;width:100%;min-width:0;height:100%;min-height:0;display:flex}",
			".dsp-message{max-width:460px;padding:22px;text-align:center;font-size:13px;line-height:1.65;color:var(--dsw-alias-label-secondary);font-family:var(--dsw-font-family)}",
			".dsp-action{margin-top:14px;padding:6px 14px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-elevated);color:var(--dsw-alias-label-primary);cursor:pointer;font-size:13px;font-family:var(--dsw-font-family)}",
			".dsp-action.inline{margin-top:0}",
			".dsp-action[disabled]{opacity:.55;cursor:progress}",
			".dsp-sync{width:100%;height:100%;min-width:0;min-height:0;display:flex;flex-direction:column;padding:14px;box-sizing:border-box;gap:8px;overflow:auto}",
			".dsp-sync-bar{display:flex;gap:8px;align-items:center;flex-wrap:wrap}",
			".dsp-sync-input{flex:1;min-width:140px;padding:6px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-elevated);color:var(--dsw-alias-label-primary);font-size:13px;font-family:var(--dsw-font-family)}",
			".dsp-sync-list{flex:0 0 auto;display:flex;flex-direction:column;gap:4px}",
			".dsp-sync-row{display:flex;gap:8px;align-items:center;padding:8px 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-elevated)}",
			".dsp-sync-title{flex:1;min-width:0;font-size:13px;color:var(--dsw-alias-label-primary);font-family:var(--dsw-font-family);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
			".dsp-sync-meta{font-size:11px;color:var(--dsw-alias-label-tertiary);font-family:var(--dsw-font-family)}",
			".dsp-sync-status{font-size:11px;padding:1px 8px;border-radius:10px;font-family:var(--dsw-font-family);white-space:nowrap}",
			".dsp-sync-status.done{color:var(--dsw-alias-success, #18a058)}",
			".dsp-sync-status.error{color:var(--dsw-alias-danger, #d03050)}",
			".dsp-sync-status.none{color:var(--dsw-alias-label-tertiary)}",
			".dsp-sync-status.running{color:var(--dsw-alias-label-secondary)}",
			".dsp-sync-note{font-size:12px;color:var(--dsw-alias-label-tertiary);font-family:var(--dsw-font-family);line-height:1.6}",
		].join("\n")

		/**
		 * The desktop shell's browser bridge, when this renderer is the desktop
		 * app's primary frame. A plain web profile exposes only a protocol
		 * version, so the fallback takes over.
		 */
		const carrier = globalThis.dshDesktop
		const bridge = carrier !== null && typeof carrier === "object" && carrier.protocolVersion === 1
			? carrier.browser
			: undefined

		/** The only state that outlives a panel mount. */
		let guest = null
		let shortcuts = null
		/** In-flight acquisition, so two mounts cannot reserve two guests. */
		let acquiring = null
		/** Last acquisition failure, if any. */
		let failure = ""
		/** The one-off dev probe has run this app run. */
		let probeDone = false
		/** The client context captured in apply, for post-sync list refresh. */
		let clientCtx = null
		/** The in-flight sync POST, so the cancel button can abort it at once. */
		let currentSyncController = null
		/** Readiness subscribers: React panels re-render when the guest becomes ready. */
		const guestListeners = new Set()

		/** Whether the guest exists and finished its restore-then-load cycle. */
		function guestReady() {
			return guest !== null && guest.ready === true
		}

		/** Notify every mounted panel that the guest state changed. */
		function notifyGuest() {
			for (const listener of guestListeners) {
				try { listener() } catch { /* listener only */ }
			}
		}

		/** Render any thrown value as a message. */
		function messageOf(error) {
			return error instanceof Error ? error.message : String(error)
		}

		/**
		 * Append one state report on the host, so a readiness problem can be
		 * diagnosed from a file instead of DevTools. Best effort, never throws.
		 * @param tag - where the state was captured.
		 * @param extra - extra fields to record.
		 */
		function reportClientState(tag, extra) {
			try {
				let url = ""
				if (guest !== null) {
					try { url = guest.element.getURL() } catch { /* detached */ }
				}
				void fetch(ROUTES.report, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						clientVersion: CLIENT_VERSION,
						tag,
						guest: guest === null ? null : {
							ready: guest.ready === true,
							restoreOk: guest.restoreOk,
							storageState: guest.storageState ?? null,
							url,
						},
						...(extra === undefined ? {} : extra),
					}),
				}).catch(function () { /* diagnostics only */ })
			} catch { /* diagnostics only */ }
		}

		/** Inject the stylesheet, rewriting it on hot swap so style and code stay in step. */
		function ensureStyle() {
			let tag = document.getElementById(STYLE_ID)
			if (tag === null) {
				tag = document.createElement("style")
				tag.id = STYLE_ID
				document.head.appendChild(tag)
			}
			tag.textContent = CSS
		}

		/** A centred message, optionally with one action button. */
		function messageBox(text, action) {
			const box = document.createElement("div")
			box.className = "dsp-message"
			box.textContent = text
			if (action !== undefined) {
				const button = document.createElement("button")
				button.type = "button"
				button.className = "dsp-action"
				button.textContent = action.label
				button.addEventListener("click", async function () {
					if (button.disabled) return
					button.disabled = true
					try {
						await action.run(button)
					} finally {
						button.disabled = false
					}
				})
				box.appendChild(button)
			}
			return box
		}

		/** Turn transport/auth failures into something a user can act on. */
		function friendlyError(message) {
			if (/HTTP 40[13]\b/.test(message) || /unauthor|not logged|token/i.test(message)) {
				return "登录已失效：请先在右侧「打开网页」里重新登录 DeepSeek，再点同步"
			}
			return message
		}

		/** Ask the client session list to refetch, so new sessions appear without a restart. */
		function refreshClientSessions() {
			try {
				const sessions = clientCtx === null ? undefined : clientCtx.get('sessions')
				if (sessions !== undefined && typeof sessions.refresh === 'function') {
					void sessions.refresh()
					reportClientState("client-refresh", { ok: true })
				} else {
					reportClientState("client-refresh", { ok: false, reason: 'sessions.refresh unavailable' })
				}
			} catch (error) {
				reportClientState("client-refresh", { ok: false, reason: messageOf(error) })
			}
		}

		/** Ask the host half to hand the page to the system browser. */
		async function openInWindow(button) {
			const text = copy()
			const note = document.createElement("div")
			note.className = "dsp-message"
			const settle = (message) => {
				note.textContent = message
				const parent = button.parentElement
				if (note.parentElement === null && parent !== null) parent.appendChild(note)
			}
			try {
				const response = await fetch(ROUTES.open, { method: "POST", headers: { accept: "application/json" } })
				let payload = {}
				try { payload = await response.json() } catch { payload = {} }
				if (payload.ok === true) {
					settle(text.fallbackOpened)
				} else {
					settle(text.fallbackFailed + "：" + String(payload.error || "HTTP " + response.status))
				}
			} catch (error) {
				settle(text.fallbackFailed + "：" + messageOf(error))
			}
		}

		/** Ask the host half to open an external link in the system browser. */
		async function openExternalLink(url) {
			try {
				const parsed = new URL(url)
				if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return
				url = parsed.href
				const response = await fetch(ROUTES.external, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ url }),
				})
				const payload = await response.json()
				if (payload.ok !== true) {
					console.warn("[dsh-deepseek-pro] external link:", payload.error || "not opened")
				}
			} catch (error) {
				console.warn("[dsh-deepseek-pro] external link failed:", error)
			}
		}

		/**
		 * Read everything the guest page itself can reach: its storage and its
		 * own cookie string. That string cannot carry HttpOnly cookies — only the
		 * host half can, and only when it reaches Electron — but it is what keeps
		 * a login alive when it cannot.
		 * @param element - the live webview.
		 * @returns the guest state as JSON text.
		 */
		function readGuestState(element) {
			return element.executeJavaScript(
				"location.origin !== 'https://chat.deepseek.com' ? null : JSON.stringify({ origin: location.origin, storage: Object.keys(localStorage).filter(function (key) { return !/^(aws_waf|awswaf)/i.test(key) }).map(function (key) { return [key, localStorage.getItem(key)] }), cookie: document.cookie.split(';').map(function (pair) { return pair.trim() }).filter(function (pair) { return pair && !/^aws-waf-token=/i.test(pair) }).join('; ') })",
			)
		}

		/**
		 * Write a guest state back into the page, ignoring stale WAF storage.
		 * Cookies are re-scoped to the site root, where a login cookie belongs.
		 * @param element - the live webview.
		 * @param state - `{ storage, cookie }`.
		 */
		function writeGuestState(element, state) {
			return element.executeJavaScript(
				"(function () { if (location.origin !== 'https://chat.deepseek.com') return false; var state = " + JSON.stringify(state) + ";"
				+ " var storage = Array.isArray(state.storage) ? state.storage : [];"
				+ " for (var i = 0; i < storage.length; i++) { if (/^(aws_waf|awswaf)/i.test(storage[i][0])) continue; try { localStorage.setItem(storage[i][0], storage[i][1]) } catch (error) {} }"
				+ " if (typeof state.cookie === 'string' && state.cookie !== '') {"
				+ " var parts = state.cookie.split(';');"
				+ " for (var j = 0; j < parts.length; j++) {"
				+ " var pair = parts[j].trim();"
				+ " if (pair.indexOf('=') === -1) continue;"
				+ " try { document.cookie = pair + '; path=/' } catch (error) {}"
				+ " } }"
				+ " return true })()",
			)
		}

		/**
		 * Ask the host to put the saved session back before the page is
		 * navigated: cookies through the shell's session API where that is
		 * reachable, and the guest's own storage and cookie string either way.
		 * @param partition - the partition the shell issued for the lease.
		 * @returns `{ storage, cookie }` to apply, or null when there is nothing.
		 */
		async function restoreGuestSession(partition) {
			try {
				const response = await fetch(ROUTES.restore, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ partition }),
				})
				const payload = await response.json()
				if (payload === null || typeof payload !== "object") return null
				if (payload.ok !== true) {
					console.warn("[dsh-deepseek-pro] session cookies:", payload.error || "not restored")
				}
				const storage = Array.isArray(payload.storage) ? payload.storage : []
				const cookie = typeof payload.cookie === "string" ? payload.cookie : ""
				if (storage.length === 0 && cookie === "") return null
				return { storage, cookie }
			} catch (error) {
				console.warn("[dsh-deepseek-pro] session restore failed:", error)
				return null
			}
		}

		/** Check the live URL before any session operation; scripts check it again. */
		function onDeepSeek(element) {
			try { return new URL(element.getURL()).origin === "https://chat.deepseek.com" }
			catch { return false }
		}

		/**
		 * Race a promise against a timeout. `executeJavaScript` on a guest that
		 * navigates mid-call can stay pending forever, which used to freeze the
		 * restore state machine (ready never became true).
		 */
		function withTimeout(promise, ms) {
			return new Promise(function (resolve, reject) {
				const timer = setTimeout(function () { reject(new Error("timed out")) }, ms)
				promise.then(function (value) {
					clearTimeout(timer)
					resolve(value)
				}, function (error) {
					clearTimeout(timer)
					reject(error)
				})
			})
		}

		/**
		 * Ask the host to refresh the snapshot. `withState` ships what only the
		 * guest can read; the unload beacon deliberately skips it (the host then
		 * keeps the previous values).
		 * @param withState - whether to include the guest's own state.
		 * @param target - the guest record; defaults to the live one, which
		 *   disposal clears before its last save.
		 */
		async function saveGuestSession(withState, target) {
			const record = target === undefined ? guest : target
			if (!record || !record.ready || !onDeepSeek(record.element)) return
			const body = { partition: record.partition }
			if (withState) {
				try {
					const state = JSON.parse(await withTimeout(readGuestState(record.element), 4000))
					if (!record.ready || !onDeepSeek(record.element) || !state || state.origin !== "https://chat.deepseek.com") return
					if (!Array.isArray(state.storage) || typeof state.cookie !== "string") return
					// A half-restored page must not erase a good snapshot: only save
					// when the page actually holds a login token, or the restore
					// completed cleanly.
					const hasToken = state.storage.some(function (kv) { return Array.isArray(kv) && kv[0] === "userToken" })
					if (record.restoreOk === false && !hasToken) return
					body.storage = state.storage
					body.cookie = state.cookie
				} catch { return }
			}
			try {
				await fetch(ROUTES.save, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
			} catch (error) {
				console.warn("[dsh-deepseek-pro] session save failed:", error)
			}
		}

		/**
		 * One-off anonymous endpoint discovery, sent once per app run after the
		 * page settles. Records endpoint names and HTTP statuses only — never
		 * tokens, cookies, or message content — so development can verify the
		 * live data mechanism without another round-trip.
		 * @param element - the live webview.
		 */
		async function runDevProbe(element) {
			if (probeDone) return
			probeDone = true
			const code = "(async function () {"
				+ " var out = { origin: location.origin, path: location.pathname, at: Date.now(),"
				+ " storageKeys: Object.keys(localStorage).filter(function (k) { return !/^(aws_waf|awswaf)/i.test(k) }).sort(),"
				+ " userTokenPresent: typeof localStorage.getItem('userToken') === 'string' };"
				+ " var endpoints = {};"
				+ " try {"
				+ "  var r = await fetch('/api/v0/chat_session/fetch_page?count=5', { headers: { accept: 'application/json' }, credentials: 'include' });"
				+ "  var body = null; try { body = await r.clone().json() } catch (e) {}"
				+ "  endpoints.sessionList = { status: r.status, ok: r.ok,"
				+ "   keys: body && body.data && typeof body.data === 'object' ? Object.keys(body.data) : (body && typeof body === 'object' ? Object.keys(body) : null) };"
				+ " } catch (e) { endpoints.sessionList = { error: String(e && e.message || e) }; }"
				+ " out.endpoints = endpoints;"
				+ " return JSON.stringify(out);"
				+ " })()"
			try {
				const raw = await element.executeJavaScript(code)
				const parsed = JSON.parse(raw)
				if (parsed === null || typeof parsed !== "object") return
				await fetch(ROUTES.probe, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(parsed),
				})
			} catch (error) {
				console.warn("[dsh-deepseek-pro] dev probe failed:", error)
			}
		}

		/**
		 * Reserve a guest and attach its webview, once per app run.
		 * @returns a promise resolving once the attempt settled.
		 */
		function ensureGuest() {
			if (guest !== null || bridge === undefined) return Promise.resolve()
			if (acquiring !== null) return acquiring
			acquiring = (async () => {
				try {
					const reservation = await bridge.acquire(STORAGE_IDENTITY)
					if (reservation === null || typeof reservation !== "object"
						|| typeof reservation.lease !== "string" || typeof reservation.partition !== "string") {
						throw new Error("the desktop browser bridge returned no reservation")
					}
					// Cookies land on the partition before anything is requested; the
					// guest's own storage and cookie string come back with them.
					const restored = await restoreGuestSession(reservation.partition)
					const element = document.createElement("webview")
					element.setAttribute("name", reservation.lease)
					element.setAttribute("partition", reservation.partition)
					element.setAttribute("allowpopups", "")
					element.setAttribute("data-sidebar-browser-frame", "")
					element.setAttribute("src", "about:blank#" + reservation.lease)
					// The site greets a UA containing "electron" with its「使用环境异常」
					// dialog — a literal substring test. Drop ONLY the Electron token;
					// the Chrome version and structure stay as the engine reports them.
					const userAgent = typeof navigator === "object" && typeof navigator.userAgent === "string"
						? navigator.userAgent.replace(/\s*Electron\/[\d.]+/i, "")
						: ""
					if (userAgent !== "") element.setAttribute("useragent", userAgent)
					element.addEventListener("dom-ready", function () {
						if (userAgent !== "") {
							try {
								element.setUserAgent(userAgent)
							} catch (error) {
								console.warn("[dsh-deepseek-pro] could not set the guest user agent:", error)
							}
						}
						// With a snapshot to restore, first load a same-origin seed page
						// so the token is written before the app boots.
						const firstUrl = restored === null ? PAGE_URL : SEED_URL
						element.loadURL(firstUrl).catch(function (error) {
							failure = messageOf(error)
						})
					}, { once: true })
					let storageState = restored === null ? "none" : "pending"
					let restoreAttempts = 0
					const record = { lease: reservation.lease, partition: reservation.partition, element, ready: false, restoreOk: restored === null, storageState }
					const saveThrottled = function () {
						const now = Date.now()
						if (record.lastSave !== undefined && now - record.lastSave < 5000) return
						record.lastSave = now
						void saveGuestSession(true, record)
					}
					// Readiness must not depend on one document load: the SPA
					// redirects without a new document, so a reloaded page can
					// legitimately never fire another did-finish-load.
					const markReady = function (reason) {
						if (guest !== record || record.ready) return
						storageState = "done"
						record.storageState = "done"
						record.ready = true
						if (record.watchdog !== undefined) clearTimeout(record.watchdog)
						notifyGuest()
						void saveGuestSession(true, record)
						reportClientState("ready", { reason })
						setTimeout(function () {
							if (guest === record && record.ready && onDeepSeek(element)) void runDevProbe(element)
						}, PROBE_DELAY_MS)
					}
					element.addEventListener("did-start-loading", function () { record.ready = false })
					element.addEventListener("did-navigate-in-page", function () {
						if (storageState === "seeding-done" || storageState === "reloading" || storageState === "done") {
							markReady("navigate-in-page")
							saveThrottled()
						}
					})
					element.addEventListener("did-finish-load", async function () {
						record.storageState = storageState
						reportClientState("load", { storageState, restoreAttempts })
						if (guest !== record || !onDeepSeek(element) || storageState === "restoring") return
						if (storageState === "pending") {
							storageState = "restoring"
							restoreAttempts += 1
							try {
								const applied = await withTimeout(writeGuestState(element, restored), 4000)
								if (guest !== record) return
								if (applied === true && onDeepSeek(element)) {
									storageState = "seeding-done"
									record.restoreOk = true
									// Boot the app with the token already in place.
									element.loadURL(PAGE_URL).catch(function () { /* watchdog covers it */ })
									setTimeout(function () {
										if (storageState === "seeding-done") markReady("post-seed")
									}, 8000)
									return
								}
								storageState = "pending"
							} catch (error) {
								storageState = "pending"
								console.warn("[dsh-deepseek-pro] could not restore site storage:", error)
							}
							if (restoreAttempts < 3) {
								// Retry on the seed page: reload and write again.
								setTimeout(function () {
									if (guest !== record) return
									try { element.reload() } catch { /* page going away */ }
								}, 1200)
								return
							}
							storageState = "none"
						}
						markReady("load")
					})
					// Watchdog: a stuck restore must never leave the plugin
					// "not ready" forever — after WATCHDOG_MS, continue without
					// restore (keeping the saved snapshot intact via record.restoreOk).
					const watchdog = setTimeout(function () {
						if (guest !== record || record.ready) return
						console.warn("[dsh-deepseek-pro] restore watchdog fired; continuing without storage restore")
						reportClientState("watchdog", { storageState })
						record.restoreOk = false
						storageState = "none"
						record.storageState = "none"
						record.ready = true
						notifyGuest()
					}, WATCHDOG_MS)
					record.watchdog = watchdog
					// The shell already reports all permitted popup requests for
					// this lease, including window.open, middle-click and
					// same-origin links.
					if (typeof bridge.onOpenRequested === "function") {
						record.unsubscribeOpen = bridge.onOpenRequested(reservation.lease, (url) => {
							if (guest === record) void openExternalLink(url)
						})
					}
					const onUnload = function () {
						if (!record.ready || !onDeepSeek(element)) return
						try { navigator.sendBeacon(ROUTES.save, JSON.stringify({ partition: record.partition })) }
						catch { /* The page is going away. */ }
					}
					window.addEventListener("beforeunload", onUnload)
					const container = overlayContainer()
					container.appendChild(element)

					record.container = container
					record.onUnload = onUnload
					record.timer = setInterval(function () { void saveGuestSession(true, record) }, SAVE_INTERVAL_MS)
					guest = record
					failure = ""
					reportClientState("guest-created", { partition: record.partition })
				} catch (error) {
					failure = messageOf(error)
					reportClientState("ensure-failed", { failure })
				} finally {
					acquiring = null
				}
			})()
			return acquiring
		}

		/** Release the guest, for plugin disposal. */
		function disposeGuest() {
			if (guest === null) return
			const releasing = guest
			guest = null
			if (releasing.timer !== undefined) clearInterval(releasing.timer)
			if (releasing.watchdog !== undefined) clearTimeout(releasing.watchdog)
			if (releasing.unsubscribeOpen) releasing.unsubscribeOpen()
			if (releasing.onUnload !== undefined) window.removeEventListener("beforeunload", releasing.onUnload)
			// Last chance to keep the login: the page is about to be torn down.
			void saveGuestSession(true, releasing)
			releasing.container.remove()
			if (bridge !== undefined) {
				try { void bridge.release(releasing.lease) } catch { /* already gone */ }
			}
		}

		/** The document-root container that keeps the guest alive. */
		function overlayContainer() {
			const existing = document.querySelector("[" + OVERLAY_ATTR + "]")
			if (existing !== null && existing !== undefined) return existing
			const box = document.createElement("div")
			box.setAttribute(OVERLAY_ATTR, "")
			document.body.appendChild(box)
			return box
		}

		/** Position the persistent guest over the area the slot gave this panel. */
		function syncBounds(host) {
			if (guest === null) return
			const rect = host.getBoundingClientRect()
			const style = guest.container.style
			style.left = rect.left + "px"
			style.top = rect.top + "px"
			style.width = rect.width + "px"
			style.height = rect.height + "px"
		}

		function installRefreshShortcuts() {
			if (!shortcuts) return () => {}
			// Registered commands are delivered from focused native webviews too;
			// fixed-input observers only see main-document DOM events in rc.2.
			const bindings = [{ code: "F5", modifiers: [] }, { code: "KeyR", modifiers: ["primary"] }]
			const disposers = bindings.map(function (binding, index) {
				return shortcuts.register({
					id: "deepseek-pro.refresh." + index, label: () => copy().refresh, aliases: [],
					defaults: { "desktop:windows": binding, "desktop:macos": binding, "desktop:linux": binding },
					regions: ["page", "editable"], modals: [],
					resolve: function (context) {
						const record = guest
						if (!record || record.container.style.display === "none" || context.modal !== null || context.region === "terminal") return { status: "pass" }
						return { status: "handled", run: function () {
							if (guest !== record || record.container.style.display === "none") return
							try { record.ready = false; record.element.reload() }
							catch (error) { console.warn("[dsh-deepseek-pro] reload failed:", error) }
						} }
					},
				})
			})
			return () => disposers.forEach((dispose) => dispose())
		}

		/* ────────────────────────────────────────────────────────────
		 * Page adapter: conversation list and messages from the guest page's
		 * own JSON endpoints (API-first; DOM is a later fallback). Response
		 * shapes come from public references and are recalibrated against the
		 * dev-probe output after the first real run — the adapter is the ONLY
		 * place that knows them.
		 * ──────────────────────────────────────────────────────────── */

		/** One page of the conversation list from inside the guest (raw query). */
		async function fetchConversationPageByQs(qs) {
			if (guest === null || !guest.ready) throw new Error("DeepSeek page is not ready")
			const code = "(async function () {"
				+ " if (location.origin !== 'https://chat.deepseek.com') return JSON.stringify({ error: 'not on chat.deepseek.com' });"
				+ " var headers = { accept: 'application/json' };"
				+ " try { var raw = localStorage.getItem('userToken'); if (raw) { var parsed = JSON.parse(raw); if (parsed && typeof parsed.value === 'string') headers.authorization = 'Bearer ' + parsed.value; else if (typeof parsed === 'string') headers.authorization = 'Bearer ' + parsed; } } catch (e) {}"
				+ " var r = await fetch('/api/v0/chat_session/fetch_page" + qs + "', { headers: headers, credentials: 'include' });"
				+ " var body = null; try { body = await r.json() } catch (e) {}"
				+ " if (r.status !== 200 || body === null) return JSON.stringify({ error: 'HTTP ' + r.status });"
				+ " var biz = body && body.data && body.data.biz_data ? body.data.biz_data : {};"
				+ " var sessions = Array.isArray(biz.chat_sessions) ? biz.chat_sessions.map(function (s) {"
				+ "  return { id: s.id, title: s.title, updated_at: s.updated_at, inserted_at: s.inserted_at, pinned: !!s.pinned }; }) : [];"
				+ " var cursorOut = typeof biz.cursor === 'string' ? biz.cursor : null;"
				+ " if (cursorOut === null && sessions.length > 0) {"
				+ "  var last = sessions[sessions.length - 1];"
				+ "  if (last.updated_at !== undefined && last.updated_at !== null) cursorOut = String(last.updated_at); }"
				+ " return JSON.stringify({ sessions: sessions, cursor: cursorOut, has_more: biz.has_more === true });"
				+ " })()"
			const raw = await withTimeout(guest.element.executeJavaScript(code), 20000)
			const parsed = JSON.parse(raw)
			if (parsed === null || typeof parsed !== "object") throw new Error("bad list response")
			if (typeof parsed.error === "string") throw new Error(parsed.error)
			reportClientState("list-page", {
				qs,
				count: Array.isArray(parsed.sessions) ? parsed.sessions.length : -1,
				cursor: parsed.cursor ?? null,
				hasMore: parsed.has_more === true,
			})
			return parsed
		}

		/** One page of the conversation list from inside the guest. */
		async function fetchConversationPage(count, cursor, offset) {
			let qs = ""
			if (typeof count === "number") qs += "?count=" + count
			if (typeof cursor === "string" && cursor !== "") qs += (qs === "" ? "?" : "&") + "cursor=" + encodeURIComponent(cursor)
			if (typeof offset === "number") qs += (qs === "" ? "?" : "&") + "offset=" + offset
			return fetchConversationPageByQs(qs)
		}

		/**
		 * One-shot pagination probe: try the plausible parameter names against a
		 * sample conversation, reporting which ones return NEW rows. The live
		 * endpoint ignores both cursor and offset today, so the working key must
		 * come from data, not from guessing twice.
		 */
		async function probePagination(firstPage, seen) {
			if (!Array.isArray(firstPage) || firstPage.length === 0) return
			const first = firstPage[0]
			const last = firstPage[firstPage.length - 1]
			const variants = ["?count=100&offset=100", "?count=100&page=1", "?count=200&offset=0"]
			if (first?.updated_at !== undefined && first?.updated_at !== null) {
				variants.push("?count=100&before=" + encodeURIComponent(String(first.updated_at)))
			}
			if (typeof last?.id === "string") {
				variants.push("?count=100&last_id=" + encodeURIComponent(last.id))
				variants.push("?count=100&start_id=" + encodeURIComponent(last.id))
			}
			for (const variant of variants) {
				try {
					const page = await fetchConversationPageByQs(variant)
					const sessions = Array.isArray(page.sessions) ? page.sessions : []
					let added = 0
					for (const session of sessions) {
						if (typeof session?.id === "string" && !seen.has(session.id)) added += 1
					}
					reportClientState("page-probe", {
						qs: variant,
						count: sessions.length,
						added,
						firstId: sessions[0]?.id ?? null,
						lastId: sessions[sessions.length - 1]?.id ?? null,
						hasMore: page.has_more === true,
					})
				} catch (error) {
					reportClientState("page-probe-error", { qs: variant, error: messageOf(error) })
				}
			}
		}

		/**
		 * Scroll the page's own conversation sidebar and harvest every chat link
		 * it renders. The JSON endpoint caps at ~100 rows and ignores every
		 * paging parameter (verified live), so the DOM is the only way past it.
		 * @returns `[{ id, title }]` — no timestamps; API rows stay authoritative.
		 */
		async function harvestConversationsFromDom() {
			if (guest === null || !guest.ready) return []
			const code = "(async function () {"
				+ " var out = {};"
				+ " function collect() {"
				+ "  var links = document.querySelectorAll('a[href*=\"/a/chat/s/\"]');"
				+ "  for (var i = 0; i < links.length; i++) {"
				+ "   var href = links[i].getAttribute('href') || '';"
				+ "   var m = href.match(/\\/a\\/chat\\/s\\/([0-9a-fA-F-]{8,})/);"
				+ "   if (!m) continue;"
				+ "   var title = (links[i].textContent || '').trim().slice(0, 160);"
				+ "   if (!out[m[1]] || (title && !out[m[1]].title)) out[m[1]] = { id: m[1], title: title };"
				+ "  }"
				+ "  return Object.keys(out).length;"
				+ " }"
				+ " collect();"
				+ " var first = document.querySelector('a[href*=\"/a/chat/s/\"]');"
				+ " var scroller = null;"
				+ " var node = first ? first.parentElement : null;"
				+ " while (node && node !== document.body) {"
				+ "  if (node.scrollHeight > node.clientHeight + 20) { scroller = node; break; }"
				+ "  node = node.parentElement;"
				+ " }"
				+ " var previous = -1;"
				+ " for (var step = 0; step < 20; step++) {"
				+ "  if (!scroller) break;"
				+ "  scroller.scrollTop = scroller.scrollHeight;"
				+ "  await new Promise(function (r) { setTimeout(r, 350); });"
				+ "  var now = collect();"
				+ "  if (now === previous) break;"
				+ "  previous = now;"
				+ " }"
				+ " var list = [];"
				+ " for (var key in out) list.push(out[key]);"
				+ " return JSON.stringify(list);"
				+ " })()"
			const raw = await withTimeout(guest.element.executeJavaScript(code), 30000)
			const parsed = JSON.parse(raw)
			if (!Array.isArray(parsed)) return []
			return parsed.filter((item) => item !== null && typeof item === "object"
				&& typeof item.id === "string" && item.id !== "")
				.map((item) => ({ id: item.id, title: typeof item.title === "string" ? item.title : "", domOnly: true }))
		}

		/** All pages of the conversation list, with dedupe and stall guards.
		 * The endpoint is known to pin paging at ~50 rows when given the wrong
		 * cursor form, so this walks a small cascade: no-params page first,
		 * then cursor paging, then offset paging, and stops when neither
		 * advances. `complete` stays false when the walk cannot reach the end.
		 */
		/**
		 * Cursor page of the conversation list, exactly as the web app asks for it:
		 * `lte_cursor.pinned` + `lte_cursor.updated_at` + `count`. The older
		 * `?cursor=`/`?offset=` guesses are ignored by the server, which is why the
		 * list used to stop at 100.
		 */
		async function fetchConversationCursorPage(last) {
			let qs = "?count=100"
			if (last !== null && typeof last === "object" && last.updated_at !== undefined && last.updated_at !== null) {
				qs += "&lte_cursor.pinned=" + (last.pinned === true ? "true" : "false")
				qs += "&lte_cursor.updated_at=" + encodeURIComponent(String(last.updated_at))
			}
			return fetchConversationPageByQs(qs)
		}

		async function fetchConversationList() {
			const seen = new Map()
			const merge = function (sessions) {
				let added = 0
				for (const session of sessions) {
					if (typeof session?.id !== "string" || seen.has(session.id)) continue
					seen.set(session.id, session)
					added += 1
				}
				return added
			}
			let page = await fetchConversationCursorPage(null)
			merge(page.sessions)
			let complete = page.has_more !== true
			let last = page.sessions.length > 0 ? page.sessions[page.sessions.length - 1] : null
			for (let guard = 0; guard < 60 && !complete && last !== null; guard++) {
				const next = await fetchConversationCursorPage(last)
				const added = merge(next.sessions)
				const nextLast = next.sessions.length > 0 ? next.sessions[next.sessions.length - 1] : null
				complete = next.has_more !== true
				if (added === 0) break
				// The page boundary repeats the cursor row; advance only when the
				// cursor actually moved, otherwise the loop would spin.
				if (nextLast === null || (last.updated_at === nextLast.updated_at && last.pinned === nextLast.pinned)) break
				last = nextLast
			}
			if (!complete) {
				try {
					const harvested = await harvestConversationsFromDom()
					let added = 0
					for (const session of harvested) {
						if (seen.has(session.id)) {
							const known = seen.get(session.id)
							if (!known.title && session.title) known.title = session.title
							continue
						}
						seen.set(session.id, session)
						added += 1
					}
					reportClientState("dom-harvest", { found: harvested.length, added })
				} catch (error) {
					reportClientState("dom-harvest-error", { error: messageOf(error) })
				}
			}
			// Newest conversation first. The API pages are not strictly ordered once
			// they are merged, so sort by updated_at (epoch seconds as a string).
			const stampOf = (session) => {
				const value = session?.updated_at ?? session?.inserted_at
				const numeric = typeof value === "number" ? value : Number.parseFloat(String(value))
				return Number.isFinite(numeric) ? numeric : 0
			}
			const ordered = [...seen.values()].sort((a, b) => stampOf(b) - stampOf(a))
			reportClientState("list-done", { total: ordered.length, complete })
			return { sessions: ordered, complete }
		}

		/** All messages of one conversation from inside the guest. */
		async function fetchConversationMessages(conversationId) {
			if (guest === null || !guest.ready) throw new Error("DeepSeek page is not ready")
			const code = "(async function () {"
				+ " if (location.origin !== 'https://chat.deepseek.com') return JSON.stringify({ error: 'not on chat.deepseek.com' });"
				+ " var headers = { accept: 'application/json' };"
				+ " try { var raw = localStorage.getItem('userToken'); if (raw) { var parsed = JSON.parse(raw); if (parsed && typeof parsed.value === 'string') headers.authorization = 'Bearer ' + parsed.value; else if (typeof parsed === 'string') headers.authorization = 'Bearer ' + parsed; } } catch (e) {}"
				+ " var r = await fetch('/api/v0/chat/history_messages?chat_session_id=' + encodeURIComponent(" + JSON.stringify(conversationId) + "), { headers: headers, credentials: 'include' });"
				+ " var body = null; try { body = await r.json() } catch (e) {}"
				+ " if (r.status !== 200 || body === null) return JSON.stringify({ error: 'HTTP ' + r.status });"
				+ " var biz = body && body.data && body.data.biz_data ? body.data.biz_data : {};"
				+ " var messages = Array.isArray(biz.chat_messages) ? biz.chat_messages : [];"
				+ " var probe = null;"
				+ " if (messages.length > 0) {"
				+ "  var m0 = messages[0];"
				+ "  probe = { keys: Object.keys(m0 || {}).slice(0, 24), role: m0 && m0.role,"
				+ "   contentType: m0 && m0.content !== undefined ? (Array.isArray(m0.content) ? 'array' : typeof m0.content) : 'missing',"
				+ "   contentKeys: m0 && m0.content && typeof m0.content === 'object' ? Object.keys(m0.content).slice(0, 12) : null,"
				+ "   fragments: Array.isArray(m0 && m0.fragments) ? m0.fragments.slice(0, 3).map(function (f) { return { type: f && f.type, contentType: f && f.content !== undefined ? (Array.isArray(f.content) ? 'array' : typeof f.content) : 'missing', contentKeys: f && f.content && typeof f.content === 'object' ? Object.keys(f.content).slice(0, 8) : null, len: f && typeof f.content === 'string' ? f.content.length : null }; }) : null,"
				+ "   fileFields: Object.keys(m0 || {}).filter(function (k) { return /file|image|attach|media|upload/i.test(k); }),"
				+ "   fragmentTypes: Array.isArray(m0 && m0.fragments) ? m0.fragments.map(function (f) { return f && f.type; }) : null,"
				+ "   sample: (function () { try { var t = m0 && m0.content; if (typeof t === 'string') return t.slice(0, 80); if (t && typeof t.text === 'string') return t.text.slice(0, 80); if (Array.isArray(t) && t[0]) return JSON.stringify(t[0]).slice(0, 80); if (Array.isArray(m0 && m0.fragments) && m0.fragments[0] && typeof m0.fragments[0].content === 'string') return m0.fragments[0].content.slice(0, 80); } catch (e) {} return null; })() };"
				+ "  var allTypes = {};"
				+ "  for (var mi = 0; mi < messages.length && mi < 60; mi++) { var frs = messages[mi] && messages[mi].fragments; if (Array.isArray(frs)) for (var fi = 0; fi < frs.length; fi++) { var ft = frs[fi] && frs[fi].type; if (ft) allTypes[ft] = true; } }"
				+ "  var nonTextDumps = [];"
				+ "  for (var mj = 0; mj < messages.length && mj < 60 && nonTextDumps.length < 6; mj++) { var fs2 = messages[mj] && messages[mj].fragments; if (!Array.isArray(fs2)) continue; for (var fj = 0; fj < fs2.length; fj++) { var f2 = fs2[fj]; var ty = String((f2 && f2.type) || ''); if (/^(REQUEST|RESPONSE|THINK)$/i.test(ty)) continue; try { nonTextDumps.push(String(ty) + ':' + JSON.stringify(f2).slice(0, 500)); } catch (e) {} } }"
				+ "  probe.allTypes = Object.keys(allTypes);"
				+ "  probe.nonTextDumps = nonTextDumps;"
				+ " }"
				+ " return JSON.stringify({ messages: messages, has_more: biz.has_more === true,"
				+ "  cursor: typeof biz.cursor === 'string' ? biz.cursor : null,"
				+ "  probe: probe,"
				+ "  session: biz.chat_session && typeof biz.chat_session === 'object' ? { id: biz.chat_session.id, title: biz.chat_session.title } : null });"
				+ " })()"
			reportClientState("history-request", { conversationId })
			const raw = await withTimeout(guest.element.executeJavaScript(code), 20000)
			const parsed = JSON.parse(raw)
			if (parsed === null || typeof parsed !== "object") throw new Error("bad history response")
			if (typeof parsed.error === "string") throw new Error(parsed.error)
			reportClientState("history-ok", {
				conversationId,
				messages: Array.isArray(parsed.messages) ? parsed.messages.length : -1,
				probe: parsed.probe ?? null,
			})
			return parsed
		}

		/** The active workspace dir, if the boot payload exposes one. */
		function bootWorkspace() {
			try {
				const boot = window.__DSH_BOOT__
				if (boot === null || typeof boot !== "object") return undefined
				for (const key of ["workspaceDir", "workspace", "cwd"]) {
					const value = boot[key]
					if (typeof value === "string" && value !== "") return value
					if (value !== null && typeof value === "object") {
						if (typeof value.dir === "string" && value.dir !== "") return value.dir
						if (typeof value.path === "string" && value.path !== "") return value.path
					}
				}
			} catch { /* optional */ }
			return undefined
		}

		/**
		 * Collect every FILE-fragment attachment as metadata only. The host
		 * downloads the bytes from files.deepseeksvc.com itself — a browser fetch
		 * of that host is blocked by CORS, while Node has no such limit.
		 */
		async function hydrateAttachments(messages) {
			if (guest === null || !guest.ready || messages.length === 0) return messages
			const payload = JSON.stringify(messages)
			const code = "(async function () {"
				+ " var messages = " + payload + ";"
				+ " var count = 0;"
				+ " function authHeaders() { var h = { accept: 'application/json' }; try { var raw = localStorage.getItem('userToken'); if (raw) { var p = JSON.parse(raw); if (p && typeof p.value === 'string') h.authorization = 'Bearer ' + p.value; else if (typeof p === 'string') h.authorization = 'Bearer ' + p; } } catch (e) {} return h; }"
				+ " function expState(signed) { try { var m = /[?&]state=([^&]+)/.exec(String(signed || '')); return m ? decodeURIComponent(m[1]) : null; } catch (e) { return null } }"
				+ " var stateCache = {};"
				+ " async function freshState(fileId) {"
				+ "  if (Object.prototype.hasOwnProperty.call(stateCache, fileId)) return stateCache[fileId];"
				+ "  var found = null;"
				+ "  try {"
				+ "   var r = await fetch('/api/v0/file/fetch_files?file_ids=' + encodeURIComponent(fileId), { headers: authHeaders(), credentials: 'include' });"
				+ "   var body = await r.json();"
				+ "   (function walk(v, d) {"
				+ "    if (found || d > 5 || v === null || typeof v !== 'object') return;"
				+ "    if (Array.isArray(v)) { for (var i = 0; i < v.length; i++) { walk(v[i], d + 1); if (found) return; } return; }"
				+ "    if (typeof v.signed_path === 'string' && v.signed_path !== '') { found = v.signed_path; return; }"
				+ "    for (var k in v) { walk(v[k], d + 1); if (found) return; }"
				+ "   })(body, 0);"
				+ "  } catch (e) {}"
				+ "  var state = expState(found);"
				+ "  stateCache[fileId] = state;"
				+ "  return state;"
				+ " }"
				+ " for (var mi = 0; mi < messages.length; mi++) {"
				+ "  var msg = messages[mi]; var frs = msg && msg.fragments; if (!Array.isArray(frs)) continue;"
				+ "  var out = [];"
				+ "  for (var fi = 0; fi < frs.length; fi++) {"
				+ "   var f = frs[fi]; if (!f || String(f.type).toUpperCase() !== 'FILE' || !Array.isArray(f.files)) continue;"
				+ "   for (var k = 0; k < f.files.length; k++) {"
				+ "    var file = f.files[k]; if (!file || typeof file.id !== 'string' || file.id === '') continue;"
				+ "    var state = await freshState(file.id);"
				+ "    if (state === null) state = expState(file.signed_path);"
				+ "    out.push({ fileId: file.id, state: state, name: file.file_name || 'file', expected: typeof file.file_size === 'number' ? file.file_size : null });"
				+ "    count += 1;"
				+ "   }"
				+ "  }"
				+ "  if (out.length > 0) msg.attachments = out;"
				+ " }"
				+ " return JSON.stringify({ messages: messages, count: count });"
				+ " })()"
			// Fresh state per file means one API call each: allow a long batch.
			const raw = await withTimeout(guest.element.executeJavaScript(code), 120000)
			const parsed = JSON.parse(raw)
			if (parsed === null || typeof parsed !== "object" || !Array.isArray(parsed.messages)) return messages
			reportClientState("attach-collect", { count: parsed.count })
			return parsed.messages
		}

		/** POST one conversation to the host sync engine. */
		async function postSync(conversation, targetDir) {
			const messages = await fetchConversationMessages(conversation.id)
			// The page API may return newest-first; the host imports in order.
			let list = Array.isArray(messages.messages) ? messages.messages.slice() : []
			if (list.length > 0) {
				try {
					const hydrated = await hydrateAttachments(list)
					if (Array.isArray(hydrated)) list = hydrated
				} catch (error) {
					reportClientState("attach-hydrate-error", { error: messageOf(error) })
				}
			}
			if (list.length > 1 && list.every(function (m) { return m !== null && typeof m === "object" && typeof m.inserted_at === "string" })) {
				const indexed = list.map(function (m, i) { return { m, i } })
				indexed.sort(function (a, b) {
					if (a.m.inserted_at === b.m.inserted_at) return a.i - b.i
					return a.m.inserted_at < b.m.inserted_at ? -1 : 1
				})
				const sorted = indexed.map(function (x) { return x.m })
				for (let i = 0; i < sorted.length; i++) list[i] = sorted[i]
			}
			const explicitDir = typeof targetDir === "string" && targetDir !== "" ? targetDir : undefined
			const workspaceDir = explicitDir ?? bootWorkspace()
			reportClientState("sync-post", {
				conversationId: conversation.id,
				title: conversation.title,
				messages: list.length,
				workspaceDir: workspaceDir ?? null,
			})
			// A long import must not hang the panel forever: 30 minutes is far
			// beyond any realistic batch; the host keeps working either way.
			const controller = new AbortController()
			currentSyncController = controller
			const timer = setTimeout(() => controller.abort(), 30 * 60 * 1000)
			try {
				const response = await fetch(ROUTES.syncStart, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						conversationId: conversation.id,
						title: typeof conversation.title === "string" ? conversation.title : "",
						messages: list,
						...(workspaceDir === undefined ? {} : { workspaceDir }),
					}),
					signal: controller.signal,
				})
				const payload = await response.json().catch(() => ({}))
				reportClientState("sync-response", {
					conversationId: conversation.id,
					status: response.status,
					ok: payload.ok === true,
					error: typeof payload.error === "string" ? payload.error : null,
					workspaceAttach: payload.workspaceAttach ?? null,
				})
				if (payload.ok !== true) {
					throw new Error(typeof payload.error === "string" ? payload.error : "HTTP " + response.status)
				}
				return payload
			} finally {
				clearTimeout(timer)
				if (currentSyncController === controller) currentSyncController = null
			}
		}

		/** The history-management panel: list, select, sync, cancel, status. */
		function SyncPanel() {
			const [list, setList] = React.useState([])
			const [complete, setComplete] = React.useState(true)
			const [loading, setLoading] = React.useState(false)
			const [listError, setListError] = React.useState("")
			const [filter, setFilter] = React.useState("")
			const [selected, setSelected] = React.useState({})
			const [running, setRunning] = React.useState({})
			const [cancelling, setCancelling] = React.useState(false)
			const [results, setResults] = React.useState({})
			const [synced, setSynced] = React.useState({})
			const [titleIndex, setTitleIndex] = React.useState({})

			/** Normalized conversation title used for the cross-id "already synced" check. */
			const titleKeyOf = function (title) {
				return typeof title === "string" ? title.trim().toLowerCase() : ""
			}
			// Guest readiness is module state, so the panel must subscribe to it:
			// a panel opened before the page finishes loading would otherwise show
			// the "not ready" hint forever and its refresh button would look dead.
			const [ready, setReady] = React.useState(() => guestReady())
			// Where imported sessions land: the explicit choice wins, otherwise
			// the host picks ("同步" workspace, else the most recently used one).
			const [workspaces, setWorkspaces] = React.useState([])
			const [sessionMeta, setSessionMeta] = React.useState({})
			const [filterWorkspace, setFilterWorkspace] = React.useState("")
			const [workspaceSessions, setWorkspaceSessions] = React.useState([])
			const [moveTarget, setMoveTarget] = React.useState("")
			const [progress, setProgress] = React.useState({ done: 0, total: 0, imported: 0 })
			const [diagOpen, setDiagOpen] = React.useState(false)
			const [bindOpen, setBindOpen] = React.useState(false)
			const [bindings, setBindings] = React.useState({ sessions: [], duplicates: {} })
			const [bindLoading, setBindLoading] = React.useState(false)

			/** Session ⇄ customer bindings, plus customers bound in more than one session. */
			const loadBindings = async function () {
				setBindLoading(true)
				try {
					const response = await fetch(ROUTES.bindings, { headers: { accept: "application/json" } })
					const payload = await response.json().catch(() => ({}))
					setBindings({
						sessions: Array.isArray(payload.sessions) ? payload.sessions : [],
						duplicates: payload.duplicates !== null && typeof payload.duplicates === "object" ? payload.duplicates : {},
					})
				} catch {
					setBindings({ sessions: [], duplicates: {} })
				} finally {
					setBindLoading(false)
				}
			}

			const setBinding = async function (sessionId, customer) {
				try {
					const response = await fetch(ROUTES.bindingSet, {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ sessionId, customer }),
					})
					const payload = await response.json().catch(() => ({}))
					if (payload && Array.isArray(payload.sessions)) {
						setBindings({
							sessions: payload.sessions,
							duplicates: payload.duplicates !== null && typeof payload.duplicates === "object" ? payload.duplicates : {},
						})
					} else {
						await loadBindings()
					}
				} catch {
					await loadBindings()
				}
			}
			const [diagLines, setDiagLines] = React.useState([])
			const [onlyPending, setOnlyPending] = React.useState(false)
			const [workspaceDir, setWorkspaceDir] = React.useState(function () {
				try { return window.localStorage.getItem("dsh-deepseek-pro.workspace") || "" } catch { return "" }
			})
			// Local cancel latch: the host cancels only jobs that exist at the
			// moment of the call, so the client must stop starting new ones.
			const cancelRef = React.useRef(false)

			const text = copy()

			React.useEffect(function () {
				const listener = function () { setReady(guestReady()) }
				guestListeners.add(listener)
				listener()
				reportClientState("panel-mount", { ready: guestReady() })
				return function () { guestListeners.delete(listener) }
			}, [])

			React.useEffect(function () {
				let alive = true
				fetch(ROUTES.workspaces, { headers: { accept: "application/json" } })
					.then((response) => response.json())
					.then((payload) => {
						if (!alive) return
						if (payload !== null && Array.isArray(payload.workspaces)) {
							setWorkspaces(payload.workspaces.filter((w) => w !== null && typeof w === "object" && typeof w.path === "string"))
						}
					})
					.catch(function () { /* automatic target stays */ })
				return function () { alive = false }
			}, [])

			const chooseWorkspace = function (dir) {
				setWorkspaceDir(dir)
				try { window.localStorage.setItem("dsh-deepseek-pro.workspace", dir) } catch { /* private mode */ }
			}

			const loadList = React.useCallback(async function () {
				if (!guestReady()) {
					setListError(text.syncNeedGuest)
					return
				}
				setLoading(true)
				setListError("")
				try {
					const result = await fetchConversationList()
					setList(result.sessions)
					setComplete(result.complete)
					// Merge durable sync state from the host.
					const statusResponse = await fetch(ROUTES.syncStatus, { headers: { accept: "application/json" } })
					const statusPayload = await statusResponse.json().catch(() => ({}))
					const map = {}
					if (Array.isArray(statusPayload.entries)) {
						for (const entry of statusPayload.entries) map[entry.conversationId] = entry
					}
					setSynced(map)
					// Title index for the "already synced under another id" check.
					// Primary source is the CLIENT session store (it already knows every
					// sidebar title); the host list is merged in when provided.
					const titles = {}
					try {
						const store = clientCtx === null ? null : clientCtx.get("sessions")
						const byId = store !== null && store !== undefined && store.list !== undefined && typeof store.list.getSnapshot === "function"
							? (store.list.getSnapshot().byId ?? {})
							: {}
						for (const [sessionId, value] of Object.entries(byId)) {
							const title = typeof value?.title === "string" ? value.title
								: typeof value?.header?.title === "string" ? value.header.title
									: ""
							const key = titleKeyOf(title)
							if (key === "" || titles[key] !== undefined) continue
							titles[key] = sessionId
						}
					} catch {
						// The panel still works without the title index.
					}
					if (Array.isArray(statusPayload.sessionTitles)) {
						for (const item of statusPayload.sessionTitles) {
							const key = titleKeyOf(item.title)
							if (key === "" || item.sessionId === undefined) continue
							if (titles[key] === undefined) titles[key] = item.sessionId
						}
					}
					setTitleIndex(titles)
				} catch (error) {
					setListError(text.syncListFail + "：" + messageOf(error))
				} finally {
					setLoading(false)
				}
			}, [text.syncNeedGuest, text.syncListFail])

			React.useEffect(function () {
				void loadList()
			}, [loadList, ready])

			const toggle = function (id) {
				setSelected(function (previous) {
					const next = { ...previous }
					if (next[id]) delete next[id]
					else next[id] = true
					return next
				})
			}

			const doSync = async function (conversation) {
				reportClientState("sync-click", { conversationId: conversation.id })
				setRunning((previous) => ({ ...previous, [conversation.id]: true }))
				setResults((previous) => {
					const next = { ...previous }
					delete next[conversation.id]
					return next
				})
				// Two automatic retries: a transient fetch or write failure should not
				// need a manual click, but auth failures and cancels are final.
				let lastError = null
				for (let attempt = 0; attempt < 3; attempt++) {
					if (cancelRef.current) break
					try {
						const payload = await postSync(conversation, workspaceDir)
						setResults((previous) => ({ ...previous, [conversation.id]: payload }))
						setSynced((previous) => ({
							...previous,
							[conversation.id]: {
								conversationId: conversation.id,
								sessionId: payload.sessionId,
								syncedCount: (previous[conversation.id]?.syncedCount ?? 0) + payload.imported,
								total: typeof payload.total === "number" ? payload.total : previous[conversation.id]?.total,
								status: payload.status,
								error: "",
							},
						}))
						setProgress((previous) => ({ ...previous, imported: previous.imported + (payload.imported ?? 0) }))
						refreshClientSessions()
						lastError = null
						break
					} catch (error) {
						if (error !== null && typeof error === "object" && error.name === "AbortError" && cancelRef.current) {
							setResults((previous) => ({ ...previous, [conversation.id]: { ok: false, error: "已取消" } }))
							lastError = null
							break
						}
						const message = messageOf(error)
						lastError = friendlyError(message)
						const final = /登录已失效/.test(lastError) || attempt === 2
						reportClientState("sync-error", { conversationId: conversation.id, attempt: attempt + 1, message: lastError })
						if (final) {
							setResults((previous) => ({ ...previous, [conversation.id]: { ok: false, error: lastError } }))
							break
						}
						await new Promise((resolve) => setTimeout(resolve, attempt === 0 ? 1000 : 3000))
					}
				}
				if (lastError !== null) reportClientState("sync-give-up", { conversationId: conversation.id, message: lastError })
				setProgress((previous) => ({ ...previous, done: previous.done + 1 }))
				setRunning((previous) => {
					const next = { ...previous }
					delete next[conversation.id]
					return next
				})
			}

			const syncSelected = async function () {
				const chosen = (onlyPending ? list.filter((s) => selected[s.id] === true && synced[s.id]?.status !== "synced") : list.filter((s) => selected[s.id] === true))
				if (chosen.length === 0) {
					setListError(onlyPending ? "勾选的会话都已经同步过（可关闭「只同步未同步」再试）" : text.syncNoSelection)
					return
				}
				setListError("")
				cancelRef.current = false
				setProgress({ done: 0, total: chosen.length, imported: 0 })
				// Serial on purpose: one conversation at a time, never parallel
				// navigation inside the guest page; the latch stops the loop
				// right after a cancel.
				for (const conversation of chosen) {
					if (cancelRef.current) break
					await doSync(conversation)
				}
				setProgress((previous) => ({ ...previous, done: previous.total, total: previous.total }))
			}

			/** Favorite/tag/note backup: download the JSON, or merge one back in. */
			const exportMeta = async function () {
				try {
					const response = await fetch(ROUTES.metaExport, { headers: { accept: "application/json" } })
					const payload = await response.json()
					const blob = new Blob([JSON.stringify(payload.meta ?? {}, null, 2)], { type: "application/json" })
					const url = URL.createObjectURL(blob)
					const link = document.createElement("a")
					link.href = url
					link.download = "deepseek-pro-session-meta.json"
					link.click()
					setTimeout(() => URL.revokeObjectURL(url), 2000)
					setListError("已导出标签/备注 JSON")
				} catch (error) {
					setListError("导出失败：" + messageOf(error))
				}
			}

			const importMeta = async function (file) {
				try {
					const text = await file.text()
					const parsed = JSON.parse(text)
					const entries = parsed !== null && typeof parsed === "object" && parsed.entries !== null && typeof parsed.entries === "object" ? parsed.entries : parsed
					const result = await postSessionAction(ROUTES.metaImport, { entries })
					await loadSessionMeta()
					setListError(result?.ok === true ? `已导入 ${result.merged ?? 0} 条标签/备注` : "导入失败：" + (result?.error ?? "格式不正确"))
				} catch (error) {
					setListError("导入失败：" + messageOf(error))
				}
			}

			const loadDiag = async function () {
				const header = []
				try {
					const stateResponse = await fetch(ROUTES.state, { headers: { accept: "application/json" } })
					const state = await stateResponse.json().catch(() => ({}))
					const saved = state?.session?.saved
					header.push("登录态快照: " + (saved === null || saved === undefined
						? "尚未保存"
						: saved.cookies + " 个 cookie / " + saved.storage + " 项 storage（" + String(saved.savedAt ?? "") + "）"))
					header.push("Electron 会话 API: " + String(state?.electron ?? "unknown"))
				} catch {
					header.push("登录态快照: 读取失败")
				}
				try {
					const response = await fetch(ROUTES.reportRecent + "?lines=25", { headers: { accept: "application/json" } })
					const payload = await response.json()
					setDiagLines(header.concat(Array.isArray(payload.lines) ? payload.lines : []))
				} catch {
					setDiagLines(header)
				}
			}

			const cancelTasks = async function () {
				cancelRef.current = true
				setCancelling(true)
				// Abort the in-flight POST immediately: the host aborts its own
				// download/append, and this request must not wait for it.
				try { currentSyncController?.abort() } catch { /* already gone */ }
				try {
					await fetch(ROUTES.syncCancel, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}) })
					reportClientState("sync-cancel", { ok: true })
				} catch (error) {
					reportClientState("sync-cancel", { ok: false, error: messageOf(error) })
				} finally {
					setCancelling(false)
				}
			}

			/* Session management strip: favorite / tag / note / move / delete,
			 * applied to the DSH sessions of the selected conversations and to any
			 * selected external session (`dsh:<sessionId>` rows from the workspace
			 * view, whatever created them). */
			const selectedSessionList = []
			for (const s of list) {
				if (selected[s.id] !== true) continue
				selectedSessionList.push({ conversationId: s.id, sessionId: synced[s.id]?.sessionId ?? null })
			}
			for (const sess of workspaceSessions) {
				if (selected["dsh:" + sess.sessionId] !== true) continue
				selectedSessionList.push({ conversationId: null, sessionId: sess.sessionId })
			}
			const selectedSessionIds = selectedSessionList
				.map((item) => item.sessionId)
				.filter((id) => typeof id === "string" && id !== "")

			const loadSessionMeta = async function () {
				try {
					const response = await fetch(ROUTES.sessionMeta, { headers: { accept: "application/json" } })
					const payload = await response.json().catch(() => ({}))
					if (payload !== null && typeof payload === "object" && payload.entries !== null && typeof payload.entries === "object") {
						setSessionMeta(payload.entries)
					}
				} catch {
					// Metadata is optional; the panel works without it.
				}
			}

			React.useEffect(function () {
				void loadSessionMeta()
			}, [])

			/** Sessions of the selected workspace, whatever created them. */
			const loadWorkspaceSessions = async function (path) {
				// '' = all workspaces (only the DeepSeek list), '__web__' = web only.
				if (typeof path !== "string" || path === "" || path === "__web__") {
					setWorkspaceSessions([])
					return
				}
				try {
					const response = await fetch(ROUTES.sessions + "?workspacePath=" + encodeURIComponent(path), { headers: { accept: "application/json" } })
					const payload = await response.json().catch(() => ({}))
					const sessions = Array.isArray(payload.sessions) ? payload.sessions : []
					// Titles live in the session log, not always in the stored header:
					// the client session store already knows them (it renders the sidebar).
					let byId = {}
					try {
						const store = clientCtx === null ? null : clientCtx.get("sessions")
						if (store !== null && store !== undefined && store.list !== undefined && typeof store.list.getSnapshot === "function") {
							byId = store.list.getSnapshot().byId ?? {}
						}
					} catch {
						byId = {}
					}
					const enriched = sessions.map(function (sess) {
						if (typeof sess.title === "string" && sess.title !== "") return sess
						const known = byId[sess.sessionId]
						const title = typeof known?.title === "string" ? known.title
							: typeof known?.header?.title === "string" ? known.header.title
								: ""
						return title === "" ? sess : { ...sess, title }
					})
					// Newest conversation first, like the sidebar.
					enriched.sort(function (a, b) {
						return (typeof b.updatedAt === "number" ? b.updatedAt : 0) - (typeof a.updatedAt === "number" ? a.updatedAt : 0)
					})
					setWorkspaceSessions(enriched)
				} catch {
					setWorkspaceSessions([])
				}
			}

			React.useEffect(function () {
				void loadWorkspaceSessions(filterWorkspace)
			}, [filterWorkspace])

			const postSessionAction = async function (route, body) {
				const response = await fetch(route, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
				return response.json().catch(() => ({}))
			}

			const metaAction = async function (kind) {
				if (selectedSessionIds.length === 0) {
					setListError("选中的会话还没有同步过，没有 DSH 会话可操作")
					return
				}
				let value = ""
				if (kind === "tag") {
					const input = window.prompt("标签（留空清除）：", "")
					if (input === null) return
					value = input
				}
				if (kind === "note") {
					const input = window.prompt("备注（留空清除）：", "")
					if (input === null) return
					value = input
				}
				let done = 0
				for (const sessionId of selectedSessionIds) {
					const body = { sessionId }
					if (kind === "favorite") body.favorite = sessionMeta[sessionId]?.favorite !== true
					else if (kind === "tag") body.tag = value
					else body.note = value
					const result = await postSessionAction(ROUTES.sessionMeta, body).catch(() => null)
					if (result?.ok === true) done += 1
				}
				await loadSessionMeta()
				setListError(kind === "favorite" ? `已更新收藏状态（${done}/${selectedSessionIds.length}）` : `已更新${kind === "tag" ? "标签" : "备注"}（${done}/${selectedSessionIds.length}）`)
			}

			const deleteSelected = async function () {
				if (selectedSessionIds.length === 0) {
					setListError("选中的会话还没有同步过，没有 DSH 会话可删除")
					return
				}
				if (!window.confirm(`确认删除 ${selectedSessionIds.length} 个 DSH 会话？\n（立即永久删除；不影响 DeepSeek 网页）`)) return
				const result = await postSessionAction(ROUTES.sessionDelete, { sessionIds: selectedSessionIds }).catch(() => null)
				// Drop the deleted rows from the selection and refresh the workspace view.
				setSelected((previous) => {
					const next = { ...previous }
					for (const id of selectedSessionIds) {
						delete next[id]
						delete next["dsh:" + id]
					}
					return next
				})
				await loadWorkspaceSessions(filterWorkspace)
				await loadSessionMeta()
				refreshClientSessions()
				const failedItem = Array.isArray(result?.results) ? result.results.find((item) => item !== null && item.ok === false) : null
				setListError(result?.ok === true ? `已删除 ${selectedSessionIds.length} 个会话` : "删除失败：" + (failedItem?.error ?? result?.error ?? "未知原因"))
			}

			/** Re-attach sessions that sit in a workspace folder but lost their membership. */
			const repairAttach = async function () {
				const result = await postSessionAction(ROUTES.sessionRepair, {}).catch(() => null)
				await loadWorkspaceSessions(filterWorkspace)
				refreshClientSessions()
				if (result === null) { setListError("修复请求失败"); return }
				const repaired = Array.isArray(result.repaired) ? result.repaired.length : 0
				const failed = Array.isArray(result.failed) ? result.failed.length : 0
				setListError(`已重新挂载 ${repaired} 个会话` + (failed > 0 ? `，${failed} 个失败` : "") + "（重启 DSH 后侧边栏显示正确）")
			}

			const moveSelected = async function () {
				if (selectedSessionIds.length === 0) {
					setListError("选中的会话还没有同步过，没有 DSH 会话可移动")
					return
				}
				if (moveTarget === "") {
					setListError("请先在「移动到…」下拉里选择目标工作区")
					return
				}
				const result = await postSessionAction(ROUTES.sessionMove, { sessionIds: selectedSessionIds, workspaceDir: moveTarget }).catch(() => null)
				await loadWorkspaceSessions(filterWorkspace)
				const results = Array.isArray(result?.results) ? result.results : []
				const needsRestart = results.find((item) => item !== null && item.needsRestart === true)
				const firstFailure = results.find((item) => item !== null && item.ok === false)
				if (result?.ok === true) {
					setListError(`已移动 ${selectedSessionIds.length} 个会话（重启 DSH 后侧边栏生效）`)
				} else if (needsRestart !== undefined) {
					setListError("已把会话文件迁移到目标工作区；请重启 DSH 后点「修复归属」完成归属（DSH 缓存了会话原来的工作区路径）")
				} else {
					setListError("移动失败：" + (result?.error ?? firstFailure?.error ?? "未知原因") + (firstFailure?.rolledBack === true ? "（已自动回滚，会话未受影响）" : ""))
				}
			}

			const filtered = filter.trim() === ""
				? list
				: list.filter((s) => String(s.title ?? "").toLowerCase().indexOf(filter.trim().toLowerCase()) !== -1)
			// Workspace view: every registered workspace is selectable, including
			// ones created after the panel opened. '' = all, '__web__' = the DeepSeek
			// web list only (no DSH workspace sessions beside it).
			const visible = filterWorkspace === "" || filterWorkspace === "__web__"
				? filtered
				: filtered.filter((s) => {
					const entry = synced[s.id]
					const path = typeof entry?.workspacePath === "string" ? entry.workspacePath : ""
					return path === filterWorkspace
				})

			const anySelected = Object.values(selected).some(Boolean)
			const anyRunning = Object.values(running).some(Boolean)

			if (!ready) {
				let detail = "guest=null"
				if (guest !== null) {
					let url = ""
					try { url = guest.element.getURL() } catch { /* detached */ }
					detail = "ready=" + String(guest.ready) + " state=" + String(guest.storageState ?? "?")
						+ " restoreOk=" + String(guest.restoreOk) + " url=" + url
				}
				return h("div", { className: "dsp-sync" },
					h("div", { className: "dsp-sync-note" }, text.syncNeedGuest),
					h("div", { className: "dsp-sync-note" }, detail),
					h("div", { className: "dsp-sync-bar" },
						h("button", {
							type: "button",
							className: "dsp-action inline",
							onClick: async function () {
								await ensureGuest()
								setReady(guestReady())
								void loadList()
							},
						}, text.syncRefresh),
						h("button", {
							type: "button",
							className: "dsp-action inline",
							disabled: guest === null,
							onClick: function () {
								// Escape hatch: the page is already usable (the URL is
								// shown above), so a stuck readiness state must not
								// block the sync feature.
								if (guest === null) return
								guest.restoreOk = false
								guest.storageState = "forced"
								guest.ready = true
								reportClientState("force-enabled", {})
								setReady(true)
								void loadList()
							},
						}, text.forceEnable)))
			}

			return h("div", { className: "dsp-sync" },
				h("div", { className: "dsp-sync-bar dsp-sessionbar" },
					h("span", { className: "dsp-sync-note", style: { flex: "0 0 auto" } }, "已选 " + selectedSessionList.length + " 个会话"),
					h("select", {
						className: "dsp-sync-input",
						style: { flex: "0 0 auto", maxWidth: "220px" },
						value: filterWorkspace,
						title: "按工作区查看",
						onChange: (event) => setFilterWorkspace(event.target.value),
					},
						h("option", { value: "__web__" }, "网页端（chat.deepseek）"),
						h("option", { value: "" }, "全部工作区"),
						h("option", { value: "__archived__" }, "已归档"),
						workspaces.map((workspace) => {
							// `default-workspace` is DSH's automatic first-use title; the
							// sidebar labels it with the localized default name.
							const raw = workspace.title !== "" ? workspace.title : workspace.path
							const label = raw === "default-workspace" ? "默认工作区" : raw
							return h("option", { key: workspace.path, value: workspace.path }, label)
						}),
					),
					h("button", {
						type: "button", className: "dsp-action inline", disabled: selectedSessionList.length === 0,
						onClick: function () { void metaAction("favorite") },
					}, "★ 收藏/取消"),
					h("button", {
						type: "button", className: "dsp-action inline", disabled: selectedSessionList.length === 0,
						onClick: function () { void metaAction("tag") },
					}, "标签"),
					h("button", {
						type: "button", className: "dsp-action inline", disabled: selectedSessionList.length === 0,
						onClick: function () { void metaAction("note") },
					}, "备注"),
					h("select", {
						className: "dsp-sync-input",
						style: { flex: "0 0 auto", maxWidth: "200px" },
						value: moveTarget,
						title: "移动到的目标工作区",
						onChange: (event) => setMoveTarget(event.target.value),
					},
						h("option", { value: "" }, "移动到…"),
						workspaces.map((workspace) => {
							const raw = workspace.title !== "" ? workspace.title : workspace.path
							const label = raw === "default-workspace" ? "默认工作区" : raw
							return h("option", { key: workspace.path, value: workspace.path }, label)
						})),
					h("button", {
						type: "button", className: "dsp-action inline", disabled: selectedSessionList.length === 0 || moveTarget === "",
						onClick: function () { void moveSelected() },
					}, "移动"),					h("button", {
						type: "button", className: "dsp-action inline", disabled: selectedSessionList.length === 0,
						onClick: function () { void deleteSelected() },
					}, "删除会话"),
					h("button", {
						type: "button", className: "dsp-action inline",
						onClick: function () { void repairAttach() },
					}, "修复归属")),
				h("div", { className: "dsp-sync-bar" },
					h("input", {
						type: "search",
						className: "dsp-sync-input",
						placeholder: text.syncSearch,
						value: filter,
						onChange: (event) => setFilter(event.target.value),
					}),
					workspaces.length > 0
						? h("select", {
							className: "dsp-sync-input",
							style: { flex: "0 0 auto", maxWidth: "240px" },
							value: workspaceDir,
							title: text.syncWorkspace,
							onChange: (event) => chooseWorkspace(event.target.value),
						},
							h("option", { value: "" }, text.syncWorkspaceAuto),
							workspaces.map((workspace) => {
								const raw = workspace.title !== "" ? workspace.title : workspace.path
								const label = raw === "default-workspace" ? "默认工作区" : raw
								return h("option", { key: workspace.path, value: workspace.path }, label + " · " + workspace.path)
							}))
						: null,
					h("button", {
						type: "button",
						className: "dsp-action inline",
						disabled: loading || list.length === 0,
						onClick: () => {
							const all = {}
							for (const s of visible) all[s.id] = true
							for (const sess of workspaceSessions) all["dsh:" + sess.sessionId] = true
							setSelected((previous) => ({ ...previous, ...all }))
						},
					}, text.syncSelectAll),
					h("button", {
						type: "button",
						className: "dsp-action inline",
						disabled: !anySelected,
						onClick: () => setSelected({}),
					}, text.syncClearSel),
					h("button", { type: "button", className: "dsp-action inline", disabled: loading, onClick: loadList }, text.syncRefresh),
					h("button", {
						type: "button",
						className: "dsp-action inline",
						disabled: !anySelected || anyRunning,
						onClick: syncSelected,
					}, text.syncSync),
					h("button", {
						type: "button",
						className: "dsp-action inline",
						title: "只同步还没同步过的会话",
						onClick: () => setOnlyPending((previous) => !previous),
					}, onlyPending ? "只同步未同步 ✓" : "只同步未同步"),
					h("button", {
						type: "button", className: "dsp-action inline", disabled: anyRunning,
						onClick: function () { void exportMeta() },
					}, "导出标签"),
					h("label", { className: "dsp-action inline", style: { cursor: "pointer" }, title: "从导出的 JSON 合并标签/备注" },
						"导入标签",
						h("input", {
							type: "file", accept: "application/json", style: { display: "none" },
							onChange: function (event) {
								const file = event.target.files !== null && event.target.files.length > 0 ? event.target.files[0] : null
								if (file !== null) void importMeta(file)
								event.target.value = ""
							},
						})),
					h("button", {
						type: "button", className: "dsp-action inline",
						onClick: function () { setDiagOpen((previous) => !previous); void loadDiag() },
					}, "诊断日志"),
					h("button", {
						type: "button", className: "dsp-action inline",
						title: "每个会话绑定一位客户；同一客户绑了两个会话会标红",
						onClick: function () {
							setBindOpen((previous) => {
								const next = !previous
								if (next) void loadBindings()
								return next
							})
						},
					}, "客户绑定"),
					h("button", { type: "button", className: "dsp-action inline", disabled: !anyRunning || cancelling, onClick: cancelTasks }, cancelling ? "正在取消…" : text.syncCancel),
				),
				diagOpen
					? h("div", { className: "dsp-sync-note", style: { maxHeight: "160px", overflow: "auto", whiteSpace: "pre-wrap", fontFamily: "monospace", fontSize: "11px" } },
						diagLines.length === 0 ? "（暂无日志）" : diagLines.join("\n"))
					: null,
				bindOpen
					? h("div", { className: "dsp-sync-note", style: { maxHeight: "300px", overflow: "auto" } },
						bindLoading ? "加载中…" : null,
						!bindLoading && Object.keys(bindings.duplicates).length > 0
							? h("div", { style: { color: "#b45309", marginBottom: "6px", fontWeight: 600 } },
								"⚠ 串台风险：同一客户绑定了多个会话 — " +
								Object.entries(bindings.duplicates).map(function ([customer, ids]) { return customer + "（" + ids.length + " 个）" }).join("、"))
							: null,
						!bindLoading && bindings.sessions.length === 0 ? "（没有扫描到会话）" : null,
						!bindLoading
							? bindings.sessions.map(function (entry) {
								const dup = entry.customer !== "" && Array.isArray(bindings.duplicates[entry.customer])
								const source = entry.source === "manual" ? "手动" : entry.source === "message" ? "会话开头" : "未绑定"
								return h("div", {
									key: entry.sessionId,
									style: { display: "flex", gap: "8px", alignItems: "center", padding: "3px 0", borderBottom: "1px solid rgba(127,127,127,.12)" },
								},
									h("span", { style: { flex: "0 0 96px", color: dup ? "#b45309" : "inherit", fontWeight: dup ? 600 : 400 } },
										(dup ? "⚠ " : "") + (entry.customer === "" ? "未绑定" : entry.customer)),
									h("span", { style: { flex: "1 1 auto", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }, title: entry.workspaceDir ?? "" },
										entry.title === "" ? entry.sessionId : entry.title),
									h("span", { style: { flex: "0 0 64px", fontSize: "11px", opacity: 0.7 } }, source),
									h("button", {
										type: "button", className: "dsp-action inline",
										onClick: function () {
											const next = window.prompt("绑定客户名（留空表示取消绑定）", entry.customer)
											if (next === null) return
											void setBinding(entry.sessionId, next)
										},
									}, "设置"),
								)
							})
							: null,
						!bindLoading
							? h("div", { style: { marginTop: "6px", display: "flex", gap: "8px" } },
								h("button", { type: "button", className: "dsp-action inline", onClick: function () { void loadBindings() } }, "重新扫描"))
							: null)
					: null,
				anyRunning
					? h("div", { className: "dsp-sync-note" },
						`同步中 ${progress.done}/${progress.total || "?"} · 本次已导入 ${progress.imported} 条`)
					: null,
				listError !== ""
					? h("div", { className: "dsp-sync-note" }, listError)
					: h("div", { className: "dsp-sync-note" },
						loading ? text.syncLoading
							: text.syncListLoaded + " " + (filterWorkspace === "" || filterWorkspace === "__web__" ? String(list.length) : (visible.length + " / " + list.length)) + (complete ? "" : text.syncListIncomplete)),
				workspaceSessions.length > 0
					? h("div", {
						className: "dsp-sync-list",
					},
						h("div", { className: "dsp-sync-note" }, "该工作区的 DSH 会话（含非本插件创建）：" + String(workspaceSessions.length) + " 个"),
						workspaceSessions.map(function (sess) {
							const meta = sessionMeta[sess.sessionId]
							const rowId = "dsh:" + sess.sessionId
							return h("div", { key: rowId, className: "dsp-sync-row" },
								h("input", {
									type: "checkbox",
									checked: selected[rowId] === true,
									onChange: () => toggle(rowId),
								}),
								h("div", { style: { flex: 1, minWidth: 0 } },
									h("div", { className: "dsp-sync-title", title: sess.sessionId },
										(meta?.favorite === true ? "★ " : "")
										+ (typeof sess.title === "string" && sess.title !== "" ? sess.title : "(未命名会话)")
										+ (typeof meta?.tag === "string" && meta.tag !== "" ? "  #" + meta.tag : "")),
									h("div", { className: "dsp-sync-meta" }, sess.sessionId + (sess.workspace !== "" ? " · " + sess.workspace : "")
										+ (typeof sess.updatedAt === "number" && sess.updatedAt > 0 ? " · 最近 " + new Date(sess.updatedAt).toLocaleString() : "")
										+ (typeof meta?.note === "string" && meta.note !== "" ? " · 备注：" + meta.note : ""))),
								h("button", {
									type: "button", className: "dsp-action inline",
									onClick: async function () {
										await postSessionAction(ROUTES.sessionMeta, { sessionId: sess.sessionId, favorite: sessionMeta[sess.sessionId]?.favorite !== true })
										await loadSessionMeta()
									},
								}, "★"),
								h("button", {
									type: "button", className: "dsp-action inline",
									onClick: async function () {
										if (!window.confirm("删除该会话？\n（不影响 DeepSeek 网页）")) return
										const result = await postSessionAction(ROUTES.sessionDelete, { sessionIds: [sess.sessionId] }).catch(() => null)
										setListError(result?.ok === true ? "已删除会话 " + sess.sessionId : "删除失败，详见 client-report.jsonl")
										await loadWorkspaceSessions(filterWorkspace)
										await loadSessionMeta()
										refreshClientSessions()
									},
								}, "删除"))
						}))
					: null,
				h("div", { className: "dsp-sync-list" },
					visible.length === 0 && !loading
						? h("div", { className: "dsp-sync-note" }, text.syncEmpty)
						: visible.map(function (s) {
							const entry = synced[s.id]
							const result = results[s.id]
							const isRunning = running[s.id] === true
							let badge
							let badgeClass = "none"
							if (isRunning) { badge = text.syncSyncing; badgeClass = "running" }
							else if (result && result.ok === false && String(result.error ?? "").indexOf("已取消") !== -1) { badge = "已取消"; badgeClass = "none" }
							else if (result && result.ok === false) { badge = text.syncError; badgeClass = "error" }
							else if (entry && entry.status === "error") { badge = text.syncError + "：" + entry.error; badgeClass = "error" }
							else if (entry && entry.status === "synced") {
								const totalCount = typeof entry.total === "number" && entry.total > 0 ? entry.total : null
								badge = totalCount === null
									? text.syncDone + " · " + entry.syncedCount
									: text.syncDone + " · " + entry.syncedCount + " / 共 " + totalCount + " 条"
								badgeClass = "done"
							}
							else {
								// No mapping for this id, but a session with the same title exists
								// (the id changed / the mapping was reset): still report synced.
								const matched = titleIndex[titleKeyOf(s.title)]
								if (typeof matched === "string" && matched !== "") {
									badge = text.syncDone + " · 同名会话"
									badgeClass = "done"
								} else {
									badge = text.syncNone
								}
							}
							return h("div", { key: s.id, className: "dsp-sync-row" },
								h("input", {
									type: "checkbox",
									checked: selected[s.id] === true,
									onChange: () => toggle(s.id),
								}),
								h("div", { style: { flex: 1, minWidth: 0 } },
									h("div", { className: "dsp-sync-title", title: String(s.title ?? "") },
										(sessionMeta[entry?.sessionId]?.favorite === true ? "★ " : "")
										+ String(s.title ?? "(untitled)")
										+ (typeof sessionMeta[entry?.sessionId]?.tag === "string" && sessionMeta[entry?.sessionId].tag !== "" ? "  #" + sessionMeta[entry?.sessionId].tag : "")),
									h("div", { className: "dsp-sync-meta" },
										(s.updated_at ?? s.inserted_at ?? "")
										+ (entry && entry.sessionId ? " · " + text.syncSession + "：" + entry.sessionId : "")
										+ (typeof sessionMeta[entry?.sessionId]?.note === "string" && sessionMeta[entry?.sessionId].note !== "" ? " · 备注：" + sessionMeta[entry?.sessionId].note : "")
										+ (result && result.ok === true
											? " · 本次导入 " + String(result.imported) + " 条（跳过 " + String(result.skipped) + "）"
											: "")
										+ (result && result.ok === true && typeof result.workspaceAttach === "string" && result.workspaceAttach !== "attached" ? " · ⚠ 未挂进工作区：" + result.workspaceAttach : "")
										+ (result && result.ok === false ? " · " + text.syncError + "：" + String(result.error ?? "") : ""))),
								h("span", { className: "dsp-sync-status " + badgeClass }, badge),
								h("button", {
									type: "button",
									className: "dsp-action inline",
									disabled: isRunning,
									onClick: () => doSync(s),
								}, isRunning ? text.syncSyncing : text.syncSync),
							)
						})))
		}

		/** The center-column panel the layout mounts while this id is selected. */
		function ProPanel() {
			const hostRef = React.useRef(null)

			React.useEffect(function () {
				const host = hostRef.current
				if (host === null || host === undefined) return undefined
				let alive = true
				let observer
				let reposition = null
				let disposeRefresh = () => {}

				const showFallback = function (text) {
					host.replaceChildren()
					host.appendChild(messageBox(text, {
						label: copy().fallbackAction,
						run: (button) => openInWindow(button),
					}))
				}

				if (bridge === undefined) {
					showFallback(copy().fallbackNote)
					return undefined
				}

				void ensureGuest().then(function () {
					if (!alive) return
					if (guest === null) {
						showFallback(copy().failed + "：" + (failure || "unknown"))
						return
					}
					host.replaceChildren()
					syncBounds(host)
					guest.container.style.display = "block"
					disposeRefresh = installRefreshShortcuts()
					reposition = function () {
						if (alive) syncBounds(host)
					}
					if (typeof ResizeObserver === "function") {
						observer = new ResizeObserver(reposition)
						observer.observe(host)
					}
					window.addEventListener("resize", reposition)
				})

				return function () {
					alive = false
					disposeRefresh()
					if (observer !== undefined) observer.disconnect()
					if (reposition !== null) window.removeEventListener("resize", reposition)
					// Hidden, never detached: the guest keeps its page and its login.
					if (guest !== null) guest.container.style.display = "none"
				}
			}, [])

			return h("div", { ref: hostRef, className: "dsp-host" })
		}

		/** The sidebar row's icon. The sidebar owns the button around it. */
		function ProIcon(props) {
			const size = props !== null && props !== undefined && typeof props.size === "number" ? props.size : 16
			return h("svg", {
				viewBox: "0 0 36 36",
				width: size,
				height: size,
				fill: "none",
				"aria-hidden": true,
			},
				h("rect", { x: 8.5, y: 7.5, width: 19, height: 17, rx: 5, fill: "#3F63F5" }),
				h("path", { d: "M12 24.5 L8.8 28.9 L15.8 24.5 Z", fill: "#3F63F5" }),
				h("g", {
					stroke: "#FFFFFF",
					strokeWidth: 1.6,
					strokeLinecap: "round",
					strokeLinejoin: "round",
					fill: "none",
				},
					h("path", { d: "M14.8 13.8 A4.2 4.2 0 0 1 20.8 13.8" }),
					h("path", { d: "M20.8 13.8 L19.1 11.9 M20.8 13.8 L19.1 15.7" }),
					h("path", { d: "M21.2 18.6 A4.2 4.2 0 0 1 15.2 18.6" }),
					h("path", { d: "M15.2 18.6 L16.9 16.7 M15.2 18.6 L16.9 20.5" }),
				))
		}

		/** Register the nav rows and the pages, then own the guest's lifetime. */
		function apply(ctx) {
			clientCtx = ctx
			shortcuts = ctx.shortcuts
			ensureStyle()
			ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({
				name: "sidebar.panellist",
				id: PANEL_ID,
				order: -1,
				label: () => copy().label,
			}, ProIcon))
			ctx.slots.inject("main", () => ctx.slots.register({
				name: "main",
				key: PANEL_ID,
			}, ProPanel))
			ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({
				name: "sidebar.panellist",
				id: SYNC_PANEL_ID,
				order: -1,
				label: () => copy().syncLabel,
			}, ProIcon))
			ctx.slots.inject("main", () => ctx.slots.register({
				name: "main",
				key: SYNC_PANEL_ID,
			}, SyncPanel))
			ctx.effect(() => () => {
				disposeGuest()
			}, "dsh-deepseek-pro: native guest")
		}

		return { inject: ["slots", "shortcuts"], apply }
	},
})
