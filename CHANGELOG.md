# 更新日志（Changelog）

本项目采用语义化版本（`MAJOR.MINOR.PATCH`），桌面端正式发行标签格式为 `desktop-v<版本>`。

## [3.7.3] - 2026-12-31

- 修复锁定笔记占满搜索名额，导致命令面板漏掉普通笔记的问题。命令面板和全文搜索都先按当前解锁状态筛选，再排序。
- 用双引号搜索时只返回含有完整短语的笔记。支持中英文双引号、全角双引号和多组短语，未加引号的词仍支持模糊匹配。
- 全文搜索每次显示 40 条结果。点击「加载更多」或在最后一条按向下键可继续查看，选中的笔记会自动滚入视野。
- 加快大笔记库打开 ⌘P / Ctrl+P 的速度。命令和最近页面先显示，输入后按需在后台检索页面摘要和标签。中文输入法选词时不会误执行命令。

## [3.7.2] - 2026-12-31

- 从 3.6.2 升级可获得下列 3.7.0 和 3.7.1 的全部桌面端更新，包括启动后首次全文搜索的性能修复。这两个版本未公开发布。
- 修复工作区刷新与新建、移入回收站或撤销删除同时发生时，列表可能重复显示同一篇笔记的问题。
- 修复重复条目会导致命令面板报错的问题。搜索、展示和打开笔记都使用同一份去重后的列表。

## [3.7.1] - 2026-12-31

### 全文搜索与启动

- 修复刚打开应用输入第一个关键词时的长时间等待。侧栏「全文搜索」和 ⌘⇧F 可在工作区载入时接收输入，等隐私范围就绪后再查询。
- 连续改词、清空输入或关闭搜索会取消旧查询。使用中文输入法选字时，回车不会误开上一条结果。
- 长文只在命中附近生成摘要，仍检索全文。锁定的笔记不占用公开搜索结果的名额。部分模糊匹配的相对顺序会变化。
- 大目录随滚动加载子笔记，按需计算收纳位置。恢复「引用」面板时也不再等待整库分词。

### 导航、同步与发布

- 侧栏可快速打开最近访问的笔记、随手记和今日日记。
- 稳定版 WebDAV 同步支持生成手机重同步码。改进桌面与手机的同步兼容性，并加强并发写入的检查。
- 发布前重新下载并校验 macOS、Windows 和 Linux 各安装包。3.7.0 的发布流程未完成，3.7.1 包含该版本的桌面端改动。

## [3.7.0] - 2026-12-06

`desktop-v3.7.0` 是 Notebook Next 完成 Tauri v2 全平台统一、退役历史 Electron 外壳并落地 WebDAV v5 分段因果同步契约的首个跨三端（macOS / Windows / Linux）正式里程碑版本。

### 新增能力（Added）

- **跨三端 Tauri 桌面原子发行**：在 macOS Apple Silicon（`Notebook-macos-arm64.zip`）与 Windows x64（`Notebook-windows-x64-setup.exe`）基础上，新增 Linux x64（`Notebook-linux-x64.AppImage` + `Notebook-linux-x64.deb`）自动化构建与 SHA-256 完整性校验；支持可选编译期 `NOTEBOOK_UPDATE_PUBLIC_KEY` 与 `.sig` 离线 Ed25519 数字签名校验。
- **WebDAV v5 分段因果同步协议（阶段 B & C）**：
  - 建立 Rust（`crates/notebook-sync`）、TypeScript（`@notebook/sync-contract`）与 Android Kotlin（`WebdavV5Protocol.kt`）三端逐字节对齐的 v5 共享测试向量套件（`SyncContractFixtures/webdav-v5/`）。
  - 实现不可变分段日志（`devices/<id>/segments/*.jsonl`）、有界 gzip 快照编解码（`devices/<id>/snapshots/*.jsonl.gz`）、设备头单点提交（`devices/<id>/head.json`）、`writeProtocol=5` 防分叉写门禁以及无损 `v4 -> v5` 迁移基线核对器。
  - 在「设置 → 同步与连接」新增阶段 C 实验特性开关（`稳定默认 v4.1` / `阶段 C 只读校验` / `阶段 C 分段双写`）及远端协议状态一键探针。
- **统一 AI 助手与待处理归类流**：
  - 右侧 AI 助手统一承载问答、生成、语义检索、合并、整理、改写、间隔重复测验以及外部 AI 修改提案逐项审阅（`校订` 页签）。
  - 新增「待处理」快捷笔记通过 AI 自动推荐目标笔记本/分区或一键移动归档流程，并在侧栏顶层固化「日记」常驻入口。
- **通用 Markdown 目录树导出**：支持单页（含子页与附件）、单笔记本及全库按目录层级导出标准 `.md` + `assets/` 压缩包，直接兼容 Obsidian、Typora、VS Code 与 Git 仓库。

### 架构与性能改进（Changed）

- **渲染层主壳模块化重构**：将原 1,767 行 `App.tsx` 拆解为高内聚领域组件与自定义 Hooks（`WorkspaceSidebar.tsx`、`NoteListPane.tsx`、`EditorPane.tsx`、`ProposalReviewPanel.tsx`、`AppDialogs.tsx`、`useKeyboardNavigation.ts`、`useAutomationBridge.ts`），`App.tsx` 精简至 850 行，消除无关状态变更引起的级联重渲染。
- **WebDAV v4.1 同步可靠性加固**：引入按 `(baseUrl, remotePath, deviceId)` 隔离的进程内异步推送互斥锁，强制远端 `revision` 历史环受 `256 条 / 2 MiB` 双重上限约束（保留全部活跃状态实体与墓碑），并对 `429/503` 响应支持 `1..=60s` 的 `Retry-After` 退避抖动。
- **全文检索 Worker 健壮性**：为本地中文分词倒排索引 Worker 增加 15 秒请求超时清理、异常自动重建与代际防竞态保护。
- **无障碍弹窗焦点管理**：抽离通用 `ModalDialog` 焦点陷阱与 `Escape` 键盘契约。

### 移除与清理（Removed）

- **正式退役 Electron 桌面壳**：移除已归档的 `cross-platform/apps/desktop` 及 `.github/workflows/electron-deprecated.yml`，统一根目录 `./ctl` 脚本至 Tauri 工作流，清理历史构建冗余产物。
