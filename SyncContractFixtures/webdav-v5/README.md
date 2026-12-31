# WebDAV v5 分段因果同步协议一致性 Fixtures

对应设计规范：[`docs/JIANGUOYUN_SYNC_V5.md`](../../docs/JIANGUOYUN_SYNC_V5.md) 第 4–12 节（阶段 B/C：v5 纯协议与三端契约测试）。

所有客户端实现共用本目录下的冻结测试向量，保证跨语言逐字节一致：

| 实现 | 位置 | 测试运行器 |
| :--- | :--- | :--- |
| Rust（Tauri 桌面同步核心） | `cross-platform/crates/notebook-sync/src/v5.rs` | `cross-platform/crates/notebook-sync/tests/sync_contract_v5_fixtures.rs` |
| TypeScript（共享契约包） | `cross-platform/packages/sync-contract/src/webdavV5.ts` | `cross-platform/packages/sync-contract/src/webdavV5.fixtures.test.ts` |
| Android（Kotlin 原生端） | `notebook_android/app/src/main/java/io/github/notebook/android/sync/WebdavV5Protocol.kt` | `notebook_android/app/src/test/java/io/github/notebook/android/sync/WebdavV5ContractFixtureTest.kt` |

## 覆盖矩阵

| 文件 | 契约范围 |
| :--- | :--- |
| `layout-v5.json` | `protocol.json`、`devices/<id>/head.json`、不可变 `segments/`、`snapshots/*.jsonl.gz`、`objects/` 与 `quarantine/` 路径生成 |
| `head-v5.json` | `schemaVersion: 5` 校验、128 KiB 硬上限、分段单调不重叠区间、快照与末尾序号一致性校验 |
| `causal-v5.json` | 规范化排序 JSON `entryHash`（排除 `seq`/`ts` 保证重试幂等）、分段内容完整性校验、同父分叉真并发冲突识别 |
| `pull-plan-v5.json` | 强/弱 ETag 304 短路、落后于快照时的快照+增量拉取、未提交孤儿分段不可见性、快照压缩触发阈值与 `writeProtocol: 5` 升级门禁 |

### Reading position fractions

`fraction-v5.jsonl` and `small-fraction-v5.jsonl` contain raw Kotlin output for 0.25 and 0.0001. Canonical hashing uses plain decimals even when the wire value contains an exponent. `legacy-android-v5.jsonl` retains the older Android hash for native compatibility tests.
