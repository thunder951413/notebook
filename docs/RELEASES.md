# 桌面版发行与更新规范（Release Runbook）

本文档定义 **Notebook Next** 桌面端（Tauri v2 · macOS / Windows / Linux）的版本号一致性约束、GitHub Actions 演练与正式发版流程、安装包资产契约以及 SHA-256 / Ed25519 完整性校验机制。

## 1. 版本号四处同源契约

每次升级桌面端版本号（严格遵循 `MAJOR.MINOR.PATCH`，不带预发布后缀），以下 4 处文件必须完全一致，并由 `cross-platform/apps/tauri/src/version.test.ts` 在测试阶段自动强校验：

1. `cross-platform/apps/tauri/package.json` → `"version"`
2. `cross-platform/apps/tauri/src-tauri/tauri.conf.json` → `"version"`
3. `cross-platform/apps/tauri/src-tauri/Cargo.toml` → `[package] version`
4. `cross-platform/apps/tauri/src-tauri/Cargo.lock` → `name = "notebook"` 对应的 `version`

当前就绪版本：**`3.7.2`**（对应 Git 标签 **`desktop-v3.7.2`**）。

## 2. Release 资产契约

应用内自动更新器（`cross-platform/apps/tauri/src-tauri/src/updater.rs`）与发行工作流（`.github/workflows/desktop-tauri.yml`）共同遵循以下公开资产命名契约。只有当全部 8 个必需文件上传完毕后，`publish` 任务才会将草稿 Release 原子切换为公开状态：

| 平台与架构 | 安装包资产 | 必需校验资产 | 可选离线签名资产 | 应用内更新行为 |
| --- | --- | --- | --- | --- |
| macOS (Apple Silicon `arm64`) | `Notebook-macos-arm64.zip` | `Notebook-macos-arm64.zip.sha256` | `Notebook-macos-arm64.zip.sig` | 自动下载、校验 SHA-256（及 `.sig`）、清理隔离属性并退出后原子替换 `/Applications/Notebook.app` |
| Windows (`x64`) | `Notebook-windows-x64-setup.exe` | `Notebook-windows-x64-setup.exe.sha256` | `Notebook-windows-x64-setup.exe.sig` | 自动下载、校验 SHA-256（及 `.sig`），退出后以静默模式（`/S /R`）完成当前用户升级并重启 |
| Linux (`x64` AppImage) | `Notebook-linux-x64.AppImage` | `Notebook-linux-x64.AppImage.sha256` | `Notebook-linux-x64.AppImage.sig` | 自动检测新版本并校验版本与资产可用性，引导打开 Release 下载替换 |
| Linux (`x64` Debian/Ubuntu) | `Notebook-linux-x64.deb` | `Notebook-linux-x64.deb.sha256` | `Notebook-linux-x64.deb.sig` | 供 Debian / Ubuntu 系统通过 `sudo apt install ./Notebook-linux-x64.deb` 安装或升级 |

此外，macOS 构建作业会额外归档一份 `Notebook-sourcemaps.zip` 用于线上堆栈还原与故障定位。

## 3. 可选离线 Ed25519 更新签名配置

默认情况下，更新器强制通过 HTTPS 获取 GitHub Release 元数据，并在落盘重命名前严格比对 `.sha256` 校验摘要。若希望进一步启用端到端离线公钥数字签名验证（防御托管分发层篡改）：

1. 在本地生成一对 32 字节 Ed25519 密钥（64 位十六进制）：
   ```bash
   python3 - <<'PY'
   from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
   from cryptography.hazmat.primitives.serialization import Encoding, PrivateFormat, PublicFormat, NoEncryption
   priv = Ed25519PrivateKey.generate()
   seed = priv.private_bytes(Encoding.Raw, PrivateFormat.Raw, NoEncryption()).hex()
   pub = priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex()
   print("NOTEBOOK_UPDATE_SIGNING_KEY (GitHub Secret):", seed)
   print("NOTEBOOK_UPDATE_PUBLIC_KEY  (GitHub Variable):", pub)
   PY
   ```
2. 在 GitHub 仓库 `Settings → Secrets and variables → Actions` 中配置：
   - **Repository Variable**：`NOTEBOOK_UPDATE_PUBLIC_KEY` = 上述公钥十六进制字符串（构建时编译进三端二进制）。
   - **Repository Secret**：`NOTEBOOK_UPDATE_SIGNING_KEY` = 上述私钥种子十六进制字符串（构建时为所有安装包自动生成 `.sig` 并校对公私钥配对）。
3. 未配置上述变量时，流水线与客户端均保持零侵入兼容，仅执行 `.sha256` 强校验。

## 4. 发版前本地门禁清单

在仓库根目录按 [README 的开发检查](../README.md#开发与常用命令) 运行前端和 Rust 测试。服务端在 Python 3.12 虚拟环境中检查。

```bash
cd cross-platform/services/ai
python -m pip install -e '.[test]'
pytest -q
```

确认以下五项全部通过：
- `oxlint` 零警告、零错误；
- 全工作区 TypeScript `typecheck` 通过；
- `packages/*`、`apps/renderer`、`apps/tauri`（含 `version.test.ts`）Vitest 单测全部通过；
- `crates/notebook-sync`（含 `webdav-v4` 与 `webdav-v5` 跨端契约测试）、`crates/notebook-automation` 与 `src-tauri` Rust 单测全部通过；
- `git status -sb` 工作区干净。

## 5. CI 演练与正式发版步骤

### 方式 A：先在 GitHub Actions 演练构建（不公开 Release）

1. 打开 GitHub 仓库 `Actions → Desktop (Tauri) → Run workflow`。
2. 填写 `version: 3.7.2`，取消勾选 `publish`（设为 `false`）。
3. 三端构建完成后，直接在 Workflow Run 页面下载保留 3 天的演练产物（`Notebook-macos-arm64`、`Notebook-windows-x64-setup`、`Notebook-linux-x64`）做安装冒烟验证。

### 方式 B：推送标签正式原子发版

确认本地 `main` 分支提交无误后，创建并推送 `desktop-v3.7.2` 标签：

```bash
git push origin main
git tag -a desktop-v3.7.2 -m "Notebook Desktop 3.7.2"
git push origin desktop-v3.7.2
```

推送后，`.github/workflows/desktop-tauri.yml` 会自动并行构建 macOS、Windows、Linux 安装包，写入草稿 Release，并在 `publish` 阶段重新下载四个安装包和校验文件，逐一比对构建任务输出、实际 SHA-256、文件名和校验文件。配置更新公钥时还会验证每个摘要的 Ed25519 签名。验证全部通过后公开 [GitHub Releases](https://github.com/thunder951413/notebook/releases)。
