# Notebook Next

Notebook Next 是本地优先的跨平台 Markdown 桌面笔记应用。`main` 分支维护 **Tauri 3.x 桌面外壳**、React 19 渲染层、共享领域与存储模型、坚果云 WebDAV 同步协议（v4.1 运行态 + v5 分段因果契约）以及旧数据迁移工具；旧 Swift/macOS 应用与过渡期 Electron 外壳均已完成历史使命并移除。

坚果云 WebDAV 是当前正式、推荐的跨设备同步方式。SSH/SFTP 只保留为旧仓库迁移与故障恢复兼容文档/脚本，不作为日常同步后端。

## 核心能力

- Markdown/GFM 是唯一持久正文格式，支持标题、粗体、斜体、链接、代码、表格、任务列表和引用。
- 双向链接：输入 `[[` 按标题补全，正文保存为普通 GFM 文本 `[[笔记标题]]`；点击跳转，链接到不存在的笔记时一键创建；
  反向链接面板同时列出“未链接的提及”；笔记改名后指向它的链接自动更新。段落、块组和嵌入使用 `[[page:<id>…]]`。
- 全文检索（⌘⇧F）：标题与正文的本地倒排索引，中文按词典分词并辅以双字切分，结果高亮命中，打开后在正文中标出所有命中。
- 统一 AI 助手：集问答、生成、语义检索、合并、整理、改写、间隔重复测验（Anki 式本地题库）与外部 AI 修改提案逐项校订（`校订` 页签）于一体；同时支持“待处理”笔记的 AI 自动归类。
- 图片、附件和录音作为内容寻址资源保存，不写入正文或历史快照。
- 本地优先编辑、版本历史、回收站、提醒、任务、Markdown 目录树导入导出和隐私笔记本访问锁。
- 即时崩溃草稿、退出前保存握手与 Markdown-only 历史压缩。
- 通过坚果云 WebDAV 与 Android 共享笔记、附件、版本和精确阅读位置。
- 桌面三端发行：Tauri 版统一支持 **macOS Apple Silicon**、**Windows x64** 与 **Linux x64（AppImage + DEB）**，推送 `desktop-v*` 标签后经三端构建与 SHA-256 校验齐全后原子发布。

## 目录

```text
cross-platform/
  apps/tauri/                Tauri 桌面壳（Rust 命令 + window.notebookDesktop 桥）
  apps/renderer/             React 19 + TipTap 3 桌面界面
  crates/                    平台无关 Rust 核心库（notebook-sync WebDAV v4/v5、notebook-automation 本地自动化接口）
  packages/                  领域模型（domain）、渲染层 IndexedDB 存储（storage-renderer）和同步协议契约（sync-contract）
  services/ai/               可选 AI 服务
  services/collaboration/    可选在线协作服务
  scripts/                   旧数据导入和仓库迁移工具
SyncContractFixtures/        跨端同步兼容测试向量（webdav-v4/ 与 webdav-v5/ 由 Rust、TS 与 Kotlin 共用）
docs/                        架构设计、同步协议（WebDAV v5）与诊断说明
```

Android 客户端在独立仓库中维护，通过 `SyncContractFixtures` 与桌面端保持字节级协议一致。

## 开发与常用命令

需要 Node.js 24、pnpm 11.9 和 Rust stable：

```bash
cd cross-platform
pnpm install --frozen-lockfile
cd apps/tauri && pnpm tauri:dev      # 启动 Tauri 桌面开发窗口
```

也可以使用根目录 `./ctl` 一键执行开发、全栈质量门禁、日志查看或缓存清理：

```bash
./ctl check        # 运行 oxlint + tsc + Vitest + Rust crate 测试 + Tauri 测试
./ctl dev          # 启动 Tauri 开发环境
./ctl build        # 构建当前平台发行包
./ctl logs         # 查看本地诊断日志
./ctl clean-cache  # 清理 Rust target 与构建缓存
```

## 数据与隐私同步

隐私笔记本提供应用内访问控制。配置两端相同的隐私同步密钥后，WebDAV 将私密笔记本、正文、附件字节、历史和关系使用 PBKDF2-SHA256（310,000 次迭代）+ AES-256-GCM 端到端加密同步。密钥由系统凭据存储保存，网盘只接收密文；未配置密钥时私密内容严格保留在本机。错误密钥或损坏密文进入本地隔离区（`quarantine`），不会覆盖本机内容或推进同步游标。

可选在线协作服务通过 WebSocket 协议接收客户端令牌，并校验工作区与页面范围；绑定非本机地址时必须配置 `NOTEBOOK_JWT_SECRET`。

## 桌面发行

- 每次推送到 `main` 都在 CI 中执行全量质量检查并构建 macOS `Notebook.app` 产物。
- 推送 `desktop-v<版本>` 标签会在 GitHub Actions 中并行构建 macOS（`Notebook-macos-arm64.zip`）、Windows（`Notebook-windows-x64-setup.exe`）与 Linux（`Notebook-linux-x64.AppImage` + `Notebook-linux-x64.deb`），在验证全部安装包及 `.sha256` 校验文件（及可选 `.sig` 离线 Ed25519 签名）齐全后原子公开 Release；应用内自动更新器强制校验 SHA-256 后安装。
- 完整发版手册与演练步骤见 [桌面版发行与更新规范](docs/RELEASES.md)，历史版本记录见 [CHANGELOG.md](CHANGELOG.md)。

项目未配置 Apple Developer 签名，macOS 手动下载解压拖入 `/Applications` 后如遇系统隔离提示，可执行：

```bash
xattr -cr /Applications/Notebook.app
```

该命令只应对从本项目 Release 下载并核对过 SHA-256 的应用执行。

## 许可

[MIT](LICENSE)

## 问题诊断

各端都提供容量受限的本地脱敏诊断日志。发生问题时提供时间和操作，按 [日志提取说明](docs/DIAGNOSTICS.md) 导出；Android Debug 可通过 adb 提取。
