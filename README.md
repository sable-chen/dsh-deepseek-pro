# dsh-deepseek-pro

在 **DeepSeek Harness（DSH）** 侧边栏里内嵌 chat.deepseek.com，把网页端的历史对话**增量同步**成独立的 DSH Session——保留思考过程与图片附件，并附带一套会话管理工具条。

> 仓库：https://github.com/sable-chen/dsh-deepseek-pro
> 下载：https://github.com/sable-chen/dsh-deepseek-pro/releases

---

## 这个插件解决什么问题

- 网页版 DeepSeek 用得顺手，但会话散落在浏览器里，不能在 DSH 里检索、归档、跨工作区管理；
- 直接把网页塞进 DSH 又拿不到历史数据，长对话复制粘贴会丢格式和图片。

装上之后：**左边用 DeepSeek 网页聊天，右边一键把会话（可多选）同步成 DSH 会话**，之后就能用 DSH 的全部能力来用这些对话。

## 主要功能

| 模块 | 能力 |
|---|---|
| 内嵌网页 | 侧边栏「DeepSeek Pro」，原生 webview 打开 chat.deepseek.com |
| 登录持久化 | 登录态写入插件快照，**重启/升级不用重新登录** |
| 历史列表 | 游标翻页拉全量（不限 100 条），搜索 / 多选 / 全选 / 刷新 |
| 增量同步 | 按消息指纹去重，只导新增；显示 `已同步 N / 共 M 条` |
| 思考过程 | `THINK` 片段以「【思考过程】… —— 回答」保留，顺序与网页一致 |
| 图片附件 | 宿主侧从 `files.deepseeksvc.com` 取原图（`file_id` + `state` + `ty=p`），写入 DSH 附件服务 |
| 工作区视图 | 列出工作区内**全部** DSH 会话（含其他插件创建的），按最近对话时间倒序 |
| 会话管理 | 批量：收藏 / 标签 / 备注 / 移动到指定工作区 / 删除 / 修复归属 |
| 健壮性 | 失败自动重试 2 次、登录失效提示、取消即时中断、移动两阶段可回滚 |
| 诊断 | 面板内「诊断日志」；管理器脚本 check / backup / rollback / verify |

---

## 安装

### 方式 A：DSH 内一键安装（推荐）

打开 DSH → 插件 → **添加插件**，在输入框粘贴下面**任意一个**，点「安装」：

```
https://github.com/sable-chen/dsh-deepseek-pro
```

```
github:sable-chen/dsh-deepseek-pro
```

安装完成后**重启 DSH Desktop**，侧边栏出现「DeepSeek Pro」「DeepSeek 同步」。

> 该包在 `package.json` 里声明了 `dsh.bundle.patch`，DSH 的插件安装器会自动把 `dsh-deepseek-pro` 写进 profile 的 `dsh.profile.bundles`，无需手工改配置。

### 方式 B：本地目录安装（离线/二次开发）

在「添加插件」输入框填本仓库的绝对路径，例如：

```
C:\path\to\dsh-deepseek-pro
```

或先把目录拷到任意位置，再用同样的方式添加。

### 方式 C：Release 包 + 安装脚本（无 git/网络受限环境）

1. 从 [Releases](https://github.com/sable-chen/dsh-deepseek-pro/releases) 下载 `dsh-deepseek-pro-<version>.tgz` 与 `install-package.ps1` 到同一目录；
2. 在该目录执行：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-package.ps1 -Tgz .\dsh-deepseek-pro-<version>.tgz
```

3. 重启 DSH Desktop。
   加 `-DryRun` 可先预览脚本动作（不改动任何文件）。

安装脚本会：校验包 → 定位 `%USERPROFILE%\.dsh\profiles\desktop` → 用 DSH 自带 pnpm 安装 → 注册 `bundles`。

### 环境要求

- DSH Desktop ≥ **0.2.2-rc.5**，且至少启动过一次（生成 profile 目录）
- 首次使用能访问 `chat.deepseek.com` 与 `files.deepseeksvc.com`
- 主要在 Windows 上验证（脚本为 PowerShell）；宿主/浏览器两半代码本身跨平台

---

## 首次使用

1. 打开「DeepSeek Pro」→ 用 DeepSeek 账号登录（只需一次）；
2. 打开「DeepSeek 同步」→ 顶部选择目标工作区；
3. 勾选要导入的会话 →「同步所选」，面板显示进度与 `已同步 N / 共 M 条`；
4. 同步后的会话出现在所选工作区，可在 DSH 中检索、归档、继续对话。

## 升级 / 卸载

- **升级**：方式 A 重新安装一次（或换新版 tgz）→ 重启。登录态与已同步会话不受影响。
- **卸载**：插件页停用，或在 profile 目录 `pnpm remove dsh-deepseek-pro` 并从 `dsh.profile.bundles` 删除该条目；**已同步的 DSH 会话与附件不会删除**。

## 校验安装包

```powershell
Get-FileHash .\dsh-deepseek-pro-<version>.tgz -Algorithm SHA256
```

每个 Release 的正文里都列出了对应版本的 SHA256，可与本机结果对照。

---

## 边界与已知限制（实测结论）

- **图片**：仅能同步"网页里以图片形式上传"的附件（fragment 带 `signed_path`）。以文件形式上传的 `.png`（`is_image:true` 但无 `signed_path`、`fetch_files` 返回空）在网页端也只显示文件卡片，**全平台无字节可取**，插件按信息行保留。
- **docx/pdf 等文件**：DeepSeek 只提供 `fetch_files` / `upload_file` / `fork_file_task`，**没有下载原文件接口**，因此只保留名称与大小。
- **归档会话**：`workspaceRegistry.archivedSessionIds` 中的会话可在「已归档」筛选里查看/操作；归档集合里已无目录的孤儿 id 会被自动清理。
- **草稿会话**：DSH 客户端"新建但未发消息"的草稿只在内存中、磁盘无目录，插件无法删除；用侧边栏行尾 🗑 清除。
- **跨工作区移动**：`attachSession` 校验会话头 `cwd`，而 DSH 启动时缓存旧 cwd。移动流程为「复制 → 改写副本 cwd → 挂载 → 留原件备份」，遇缓存拒绝时提示**重启后点「修复归属」**完成归属。
- **删除**：一键 `rm -rf`，立即永久删除、不留快照；DeepSeek 网页内容不受影响，可重新同步恢复。

## 1.1.0 起的体验优化

- 同步失败自动重试 2 次（1s / 3s），鉴权失败与取消不重试；
- 登录失效时提示「请先重新登录 DeepSeek」；
- 同步进度 `同步中 3/12 · 本次已导入 58 条`；
- 「只同步未同步」开关、「诊断日志」面板；
- 标签/备注「导出 / 导入」JSON；
- `scripts/package.ps1` 一键打包 tgz；单测 10 条（CI 每次 push 自动跑）。

---

## 开发

```
lib/index.js            宿主半：路由、登录快照、会话管理、附件下载
lib/client.js          浏览器半：webview、同步面板、页面适配器
lib/sync/engine.js     同步引擎：队列 / 去重 / 会话写入 / 工作区归属
lib/sync/normalize.js  DeepSeek 消息 → 事件（含思考过程与附件块）
lib/sync/mapping-store.js  conversationId ⇄ sessionId 映射（含 BOM 容错）
scripts/package.ps1    打包 tgz     scripts/install-package.ps1  一键安装
test/sync-core.test.mjs  单元测试（node --test）
```

```bash
node --test test/sync-core.test.mjs   # 10 条单测
```

## License

MIT，见 [LICENSE](LICENSE)。