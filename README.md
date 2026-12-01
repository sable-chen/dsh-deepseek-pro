# dsh-deepseek-pro

在 DeepSeek Harness（DSH）里内嵌 chat.deepseek.com，并把网页端的历史对话**增量同步**成独立的 DSH Session（含思考过程与图片附件），附带会话管理工具条。

- 插件 ID：`deepseek-pro`；两半结构（宿主 Node 半 + 浏览器半），不依赖、也不修改 DSH 自有代码
- 登录态持久化（升级不重登）、工作区归属、免重启刷新、去重增量、批量同步/取消/重试

> 仓库：https://github.com/sable-chen/dsh-deepseek-pro ｜ 下载安装包：[Releases](https://github.com/sable-chen/dsh-deepseek-pro/releases)
## 安装

```powershell
# 1) 拿到 dist/dsh-deepseek-pro-<version>.tgz 与 dist/install-package.ps1
# 2) 在两者所在目录运行：
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-package.ps1 -Tgz .\dsh-deepseek-pro-<version>.tgz
# 3) 重启 DSH Desktop
```

要求：DSH Desktop ≥ 0.2.2-rc.5，且启动过一次（生成 `%USERPROFILE%\.dsh\profiles\desktop`）。
升级用同一个脚本覆盖安装；安装脚本支持 `-DryRun` 预览。

## 版本与变更
见 [CHANGELOG.md](CHANGELOG.md)。已知限制见文末「边界与已知限制」。

---

在 DSH 内打开 DeepSeek 官方网页（chat.deepseek.com），登录状态跨重启保留，并可把选中的历史会话同步到独立的 DSH Session。与旧 Chat DeepSeek（@jaychang1989/dsh-webchat）完全独立。

## 当前状态

- 0.3.0：网页嵌入 + 登录持久化（待实机验收）+「DeepSeek 同步」面板（历史列表/多选/串行同步/取消/状态）与宿主同步引擎 + 一键安装管理器。重启 DSH 后按侧边栏两个入口验收。
- 数据目录（登录快照/映射/媒体）：`~/.dsh/dsh-deepseek-pro/`（各阶段按需创建）
- 旧插件源码参考副本：`reference/dsh-webchat-0.8.0/`

> 仓库：https://github.com/sable-chen/dsh-deepseek-pro ｜ 下载安装包：[Releases](https://github.com/sable-chen/dsh-deepseek-pro/releases)
## 安装（本地目录）

在 DSH 的「插件」页面选择「添加插件」并指向本项目目录，或：

```powershell
dsh plugin --profile desktop add <PROJECT_DIR>
```

## 环境自检

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "<PROJECT_DIR>\scripts\check-env.ps1"
```

## 开发进度与验收标准

见 `docs/立项.md` 与项目需求清单。

## 边界与已知限制（实测结论，2026-12）

- **图片**：仅能同步"网页里以图片形式上传"的附件（fragment 带 `signed_path`）。以文件形式上传的 `.png`（`is_image:true` 但无 `signed_path`、`fetch_files` 返回空）在网页端也只显示文件卡片，**全平台无字节可取**，插件按信息行保留。
- **docx/pdf 等文件**：DeepSeek 只提供 `fetch_files`/`upload_file`/`fork_file_task`，**没有下载原文件接口**，因此只保留名称与大小。
- **归档会话**：`workspaceRegistry.archivedSessionIds` 里的会话可在「已归档」筛选里查看/操作；归档集合中已无目录的孤儿 id 会被自动清理。
- **草稿会话**：DSH 客户端里"新建但未发消息"的草稿只在内存中、磁盘无目录，插件无法删除；用侧边栏行尾 🗑 清除。
- **跨工作区移动**：`attachSession` 校验会话头 `cwd`，而 DSH 启动时缓存了旧 cwd。移动流程为「复制 → 改写副本 cwd → 挂载 → 留原件备份」，遇缓存拒绝时会提示**重启后点「修复归属」**完成归属。
- **删除**：一键 `rm -rf`，立即永久删除、不留快照（按需求）；DeepSeek 网页内容不受影响，可重新同步恢复。

## 优化项（1.1.0）

- 同步失败自动重试 2 次（1s / 3s），鉴权失败与取消不重试；
- 登录失效时提示「请先在右侧「打开网页」里重新登录」；
- 同步进度：`同步中 3/12 · 本次已导入 58 条`；
- 「只同步未同步」开关（跳过已同步会话）；
- 面板内「诊断日志」按钮：查看最近 25 条 `client-report.jsonl`；
- 标签/备注「导出 / 导入」JSON（备份与迁移）；
- `scripts/package.ps1` 一键打包 tgz（`dist/dsh-deepseek-pro-<版本>.tgz`）；
- 单测 6 → 10 条（normalize 边界、映射 BOM 容错、指纹稳定性）。
