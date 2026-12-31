# Notebook Next

Notebook Next 是本地优先的跨平台 Markdown 桌面笔记应用。`main` 分支维护 **Tauri 2 桌面外壳（应用版本 3.7.1）**、React 19 渲染层、共享领域与存储模型、坚果云 WebDAV 同步协议（v4.1 运行态 + v5 分段因果契约）以及旧数据迁移工具；旧 Swift/macOS 应用与过渡期 Electron 外壳均已完成历史使命并移除。

坚果云 WebDAV 是当前正式、推荐的跨设备同步方式。SSH/SFTP 只保留为旧仓库迁移与故障恢复兼容文档/脚本，不作为日常同步后端。

## 核心能力

- Markdown/GFM 是唯一持久正文格式，支持标题、粗体、斜体、链接、代码、表格、任务列表和引用。
- 双向链接：输入 `[[` 按标题补全，正文保存为普通 GFM 文本 `[[笔记标题]]`；点击跳转，链接到不存在的笔记时一键创建；
  反向链接面板同时列出“未链接的提及”；笔记改名后指向它的链接自动更新。段落、块组和嵌入使用 `[[page:<id>…]]`。
- 按 ⌘⇧F 在本机搜索标题和正文。优先显示完整匹配，用中文分词、双字切分和模糊匹配补充结果。打开笔记后定位并高亮命中内容。
- 统一 AI 助手：集问答、生成、语义检索、合并、整理、改写、间隔重复测验（Anki 式本地题库）与外部 AI 修改提案逐项校订（`校订` 页签）于一体；同时支持“待处理”笔记的 AI 自动归类。
- 图片、附件和录音作为内容寻址资源保存，不写入正文或历史快照。
- 本地优先编辑、版本历史、回收站、提醒、任务、Markdown 目录树导入导出和隐私笔记本访问锁。
- 即时崩溃草稿、退出前保存握手与 Markdown-only 历史压缩。
- 通过坚果云 WebDAV 与 Android 共享笔记、附件、版本和精确阅读位置。
- 桌面三端发行：Tauri 版统一支持 **macOS Apple Silicon**、**Windows x64** 与 **Linux x64（AppImage + DEB）**，推送 `desktop-v*` 标签后经三端构建与 SHA-256 校验齐全后原子发布。

## 以电脑为准重新同步 Android

适用于稳定版 WebDAV v4.1。普通“生成配置二维码”会合并两端数据。换手机或需要重新下载时，使用单独的“生成手机重同步码”。

1. 先独立备份电脑库。若旧手机库中有不想上传的更改，先让旧手机离线，避免自动同步。电脑在“设置 → 同步与连接”完成同步并处理异常。不要在未确认来源的情况下覆盖云端。
2. 点“生成手机重同步码”。手机在“同步设置 → 从电脑重新同步”扫码，核对服务器、目录、笔记、待办和附件数量，再点“下载并核对”。请暂停编辑直至完成。重同步码包含连接凭据，请勿截图或转发。30 分钟后需要重新生成，已包含的密码不会随之失效。
3. 手机从同一 WebDAV 目录只读下载到独立库。内容不一致时保留原库，回电脑核对后再试。成功后新库恢复双向同步。旧手机库可在原应用的同步设置内查看，保持离线。

核对范围含正文、标题、分区及父页关联、回收站标识、完成状态、隐私标识、任务步骤、标签关联和附件内容摘要。历史版本、阅读位置和所有元数据没有逐项比对。该功能不会清空远端，也不会撤销已经合并的改动。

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

在 `cross-platform` 目录中运行本地检查与当前平台构建。

```bash
pnpm lint && pnpm typecheck && pnpm test
cargo test --locked --manifest-path crates/notebook-sync/Cargo.toml
cargo test --locked --manifest-path crates/notebook-automation/Cargo.toml
cargo test --locked --manifest-path apps/tauri/src-tauri/Cargo.toml
pnpm --filter @notebook/tauri tauri:build
```

## 日常使用

- 桌面侧栏的“随手记”直接存入“待处理”。Android 首页点“随手记”，首次保存后在同一待处理笔记本下创建手机分区。两端需配置同一 WebDAV 仓库并完成同步。同名自建笔记库保留原位置。
- 从“最近打开”或手机“继续阅读”回到笔记。桌面可直接全文搜索、写今日日记、快速加待办。正文上方可以移动笔记、插入双链或进入专注写作。
- 独立测试目录才建议开启 v5 双写。扫码导入前确认服务器、远端目录和协议档位。设备提示同步异常时，先查看同步状态与修复，保留本地副本。

## 数据与隐私同步

隐私笔记本提供应用内访问控制。配置两端相同的隐私同步密钥后，WebDAV 将私密笔记本、正文、附件字节、历史和关系使用 PBKDF2-SHA256（310,000 次迭代）+ AES-256-GCM 端到端加密同步。密钥由系统凭据存储保存，网盘只接收密文；未配置密钥时私密内容严格保留在本机。密钥缺失或密文异常时，接收端可将记录持久保存到本地隔离区（`quarantine`）并推进设备游标。已接收的记录可能尚未解密应用。请在同步状态中查看隔离项，补齐正确密钥后重新同步并核对内容。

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
