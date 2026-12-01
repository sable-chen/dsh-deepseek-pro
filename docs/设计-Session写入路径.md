# Session 写入路径设计（Spike A 结论，2026-11-29）

> 依据：运行中 DSH 0.2.2-rc.5 的包源码逐行核实。所有引用均为 `<DSH_INSTALL>\resources\app.asar\dsh\node_modules\@deepseek-ai\` 下文件行号。

## 结论

**插件可以完全自行创建持久化 DSH Session 并写入消息，不依赖 agent 生命周期。** 立项时标记的"最大技术未知数"已通过源码证据消解，剩余风险仅是首次实机验证。

## 写入配方（每个 conversationId 的首次同步）

```js
// 1. 内存会话（未发布，校验 id/cwd）
const session = ctx.sessions.prepare(dshSessionId, { meta: { cwd: ABSOLUTE_DIR } })
// 2. 持久化创建 → 写句柄（此时原子取得单写者所有权）
const handle = await ctx.get('sessionPersistence').create(session.header, { inheritedEventCount: 0 })
// 3. 发布到内存 store（此后本 session 的 live 事件由后端按 id 路由进 handle）
sessions.enter(session); sessions.announce(session)
// 4. 逐条追加（走官方校验 + 路由持久化）
session.append('turn/start', { turn: n })
session.append('step/start', { turn: n, step: 1 })
session.append('user/message', userMsg, { surfaceOp: 'append' })
session.append('assistant/message', assistantEvent, { surfaceOp: 'append' })
session.append('step/end', { turn: n, step: 1 })
session.append('turn/end', { turn: n, reason: { kind: 'completed' } })
// 5. 全部写完 → 关闭句柄（drain 排队事件）
await handle.close()
// 6. 从内存 store 摘除（磁盘 JSONL 保留）
detachSession()
```

依据：
- `persistence.create(header, {inheritedEventCount})` 是持久化创建入口 — dsh-agent-loop/src/index.ts:690-698（createStoredSession）
- 单写者所有权在 create/open(write) 原子取得 — dsh-session-persistence/src/index.ts:165-166
- "backend routes announced live events into the active write handle by session id" — dsh-agent-loop/src/index.ts:635-636
- `sessions.prepare/enter/announce` 三件套 — dsh-session/src/index.ts:1186-1237

## 增量同步（后续同步只写新增消息）

```js
const handle = await ctx.get('sessionPersistence').open(dshSessionId, 'write') // 原子取得所有权
await handle.append(newEvents)   // 直接写入，不依赖内存会话
await handle.close()
```
依据：`open(id,'write')` — dsh-session-persistence/src/index.ts:162-172。

## 事件形状（必须严格遵守）

### user/message（data 直接就是消息）
```js
{ id: MESSAGE_ID, role: 'user',
  content: [{ type: 'text', text: '...' }],   // ACP ContentBlock[]，图片块后续加
  source: { kind: 'user' } }
```
### assistant/message（data 是包裹结构）
```js
{ turn: n, step: 1,
  message: { id: MESSAGE_ID, role: 'assistant',
             content: [{ type: 'text', text: '...' }],
             source: { kind: 'model', provider: 'deepseek-web-import', model: '从会话数据取，缺省 deepseek-chat' } },
  stream: [],          // 空数组合法：校验只要求是数组，不重放内容
  interrupted: undefined }
```
### 硬性规则
- 所有 surface 事件（user/message、assistant/message）必须带 `{ surfaceOp: 'append' }`，否则 append 抛错 — dsh-session/src/surface.ts:315-318
- assistant/message 禁止带 sourceEventSeqs — surface.ts:335-337
- assistant/message 的 turn/step 必须为非负安全整数、stream 必须为数组 — dsh-session/src/index.ts:287-298
- user/message 的 source 必须存在（MessageBase.source 必填）— dsh-llm/src/message.ts:138-148
- assistant 的 source 必须含 provider + model — dsh-llm/src/message.ts:23-26

### 设计决定
- **消息 id 用确定性生成**（如 `hash(conversationId + 序号)` 转 UUID 格式）→ 天然与去重指纹一致，重放/重同步不产生新 id。
- 每对 (用户消息, AI 回复) 包一个 turn（step=1），与真实日志结构一致，UI 分组正常。
- meta.cwd 默认取 DSH 当前工作区绝对路径（实现时从宿主运行时获取，做成 Config 可改）。

## 约束与坑（实现时必须遵守）

1. **不要双写**：live 路由（session.append 经 announce 后端 drain）与 handle.append 直接写只选一种，否则事件翻倍。首同步用 live 路由；增量用 handle.append。
2. **writer 所有权**：同一 sessionId 同时只有一个写句柄；close 前不能重复 create/open(write)。同步任务串行队列天然满足。
3. **close = drain**：句柄关闭前不返回成功；失败要留错误状态供重试。
4. **sessions.prepare 的 meta.cwd 必须绝对路径**，否则抛错 — dsh-session/src/index.ts:1203-1204。
5. **fiber 所有权**：`sessions.create()` 会把会话绑到调用 fiber（dispose 即从 store 移除）；我们用 prepare/enter/announce 并把 detach 收进自己的 effect，避免泄漏。
6. **不手写 JSONL**：格式随 DSH 迁移（V0→V4），只走官方 API。
7. 未知事件类型/旧版本读取方兼容性：只用官方 known event types，不带自定义 type。

## 验证计划（阶段 6 实机）

1. 用全新空测试 conversationId（新建测试会话）走一遍配方 → 检查 persistence.list() 出现新 session、open(read) 读到消息数正确。
2. 重复执行首同步 → 去重后 0 新增。
3. 增量同步 → 只追加新消息。
4. 重启 DSH → 映射恢复、sessions 列表完好。
