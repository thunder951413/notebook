//! WebDAV v5 segmented causal sync protocol core & Phase C transport (`docs/JIANGUOYUN_SYNC_V5.md`).
//!
//! Implements:
//! - Phase B frozen layout helpers, `head.json` parser, canonical `entryHash`,
//!   incremental snapshot/segment pull planner, snapshot compaction thresholds,
//!   and causal parent conflict classification (byte-identical across Rust/TS/Kotlin).
//! - Phase C experimental rollout modes (`off` | `read-only` | `dual-write`),
//!   gzip snapshot codec, `protocol.json` manifest inspection & `writeProtocol=5`
//!   anti-fork write gate, dual-write immutable segment + snapshot publisher,
//!   v5 peer pull reader, and non-destructive `v4 -> v5` migration baseline verifier.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::io::{Read, Write};
use std::sync::{Arc, LazyLock, Mutex};

use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::webdav::{
    entry_seq, put_with_directory, safe_remote_path, sha256_hex, Connection, Dav, DavError,
    DavResult, Entry,
};

pub const WEBDAV_V5_SCHEMA_VERSION: u64 = 5;
pub const MAX_V5_HEAD_BYTES: usize = 128 * 1024;
pub const MAX_V5_SEGMENT_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_V5_SNAPSHOT_COMPRESSED_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_V5_SNAPSHOT_UNCOMPRESSED_BYTES: usize = 64 * 1024 * 1024;
pub const SNAPSHOT_SEGMENT_COUNT_THRESHOLD: usize = 64;
pub const SNAPSHOT_SEGMENT_BYTES_THRESHOLD: u64 = 8 * 1024 * 1024;
pub const SAFE_V5_DEVICE_COUNT_LIMIT: usize = 64;
const MAX_V5_REVISION_ENTRIES: usize = 256;
const MAX_V5_REVISION_BYTES: usize = 2 * 1024 * 1024;

static UUID_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$").unwrap()
});
static HEX64_LOWER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9a-f]{64}$").unwrap());

/// Experimental WebDAV v5 rollout mode (`docs/JIANGUOYUN_SYNC_V5.md` §11–§12).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum V5RolloutMode {
    /// Default production v4.1 journal read/write; still honors `writeProtocol == 5` gate if present.
    Off,
    /// Phase C read-only mode: reads v5 `devices/<id>/head.json` snapshots/segments alongside v4 without writing v5.
    ReadOnly,
    /// Phase C/D transition mode: mirrors every local journal push into immutable v5 segments + snapshots + `head.json`.
    DualWrite,
}

impl V5RolloutMode {
    pub fn from_opt(raw: Option<&str>) -> Self {
        match raw.map(str::trim) {
            Some("read-only" | "readonly" | "v5-read") => Self::ReadOnly,
            Some("dual-write" | "dual" | "v5-dual") => Self::DualWrite,
            _ => Self::Off,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::ReadOnly => "read-only",
            Self::DualWrite => "dual-write",
        }
    }

    pub fn reads_v5(self) -> bool {
        matches!(self, Self::ReadOnly | Self::DualWrite)
    }

    pub fn supports_v5_write(self) -> bool {
        matches!(self, Self::DualWrite)
    }
}

pub fn protocol_manifest_path_v5(root: &str) -> String {
    format!("{root}/protocol.json")
}

pub fn device_head_path_v5(root: &str, device_id: &str) -> String {
    format!("{root}/devices/{device_id}/head.json")
}

pub fn segment_path_v5(
    root: &str,
    device_id: &str,
    generation: u64,
    first_seq: u64,
    last_seq: u64,
    sha256: &str,
) -> String {
    format!("{root}/devices/{device_id}/segments/{generation}-{first_seq}-{last_seq}-{sha256}.jsonl")
}

pub fn snapshot_path_v5(
    root: &str,
    device_id: &str,
    generation: u64,
    last_seq: u64,
    sha256: &str,
) -> String {
    format!("{root}/devices/{device_id}/snapshots/{generation}-{last_seq}-{sha256}.jsonl.gz")
}

pub fn object_path_v5(root: &str, sha256: &str) -> String {
    format!("{root}/objects/{}/{sha256}", &sha256[..2])
}

pub fn quarantine_path_v5(root: &str, file_name: &str) -> String {
    format!("{root}/quarantine/{file_name}")
}

fn relative_segment_path_v5(
    device_id: &str,
    generation: u64,
    first_seq: u64,
    last_seq: u64,
    sha256: &str,
) -> String {
    format!("devices/{device_id}/segments/{generation}-{first_seq}-{last_seq}-{sha256}.jsonl")
}

fn relative_snapshot_path_v5(
    device_id: &str,
    generation: u64,
    last_seq: u64,
    sha256: &str,
) -> String {
    format!("devices/{device_id}/snapshots/{generation}-{last_seq}-{sha256}.jsonl.gz")
}

fn resolve_v5_ref_path(root: &str, ref_path: &str) -> DavResult<String> {
    let clean_rel = safe_remote_path(ref_path)?;
    if clean_rel.starts_with(&format!("{root}/")) {
        Ok(clean_rel)
    } else {
        Ok(format!("{root}/{clean_rel}"))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotRefV5 {
    pub last_seq: u64,
    pub path: String,
    pub sha256: String,
    pub byte_size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SegmentRefV5 {
    pub first_seq: u64,
    pub last_seq: u64,
    pub path: String,
    pub sha256: String,
    pub byte_size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeviceHeadV5 {
    pub schema_version: u64,
    pub device_id: String,
    pub generation: u64,
    pub last_seq: u64,
    pub updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<SnapshotRefV5>,
    pub segments: Vec<SegmentRefV5>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ParentRefV5 {
    pub device_id: String,
    pub seq: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub segment: Option<String>,
    pub entry_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SegmentEntryV5 {
    pub seq: u64,
    pub operation_id: String,
    pub device_id: String,
    pub ts: String,
    #[serde(rename = "type")]
    pub entity_type: String,
    pub id: String,
    pub op: String,
    #[serde(default)]
    pub parent: Option<ParentRefV5>,
    pub entry_hash: String,
    pub payload: Map<String, Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub object_hash: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProtocolManifestV5 {
    pub read_protocol: u64,
    pub write_protocol: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub migration_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub v4_fingerprint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub v5_baseline_sha256: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct V5DeviceSummary {
    pub device_id: String,
    pub generation: u64,
    pub last_seq: u64,
    pub segment_count: usize,
    pub has_snapshot: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct V5RepositoryStatus {
    pub mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub manifest: Option<ProtocolManifestV5>,
    pub v4_device_count: usize,
    pub v5_device_count: usize,
    pub v5_devices: Vec<V5DeviceSummary>,
    pub can_write_v4: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MigrationAuditReportV5 {
    pub ok: bool,
    pub state_entity_count: usize,
    pub tombstone_count: usize,
    pub revision_count: usize,
    pub object_count: usize,
    pub v4_fingerprint: String,
    pub v5_baseline_sha256: String,
    pub device_last_seqs: BTreeMap<String, u64>,
    pub mismatches: Vec<String>,
}

/// Deterministic key-sorted JSON serialization matching `canonicalJsonV5` in TS.
pub fn canonical_json_v5(value: &Value) -> String {
    canonical_with_format(value, NumberFormat::Plain)
}

#[derive(Clone, Copy)]
enum NumberFormat { Plain, LegacyRust, LegacyJvm }

fn canonical_with_format(value: &Value, format: NumberFormat) -> String {
    match value {
        Value::Number(n) if n.is_f64() => {
            let f = n.as_f64().unwrap();
            match format {
                NumberFormat::Plain if f == 0.0 => "0".into(),
                NumberFormat::Plain => f.to_string(),
                // Only used to authenticate segments written before decimal normalization.
                NumberFormat::LegacyJvm if f != 0.0 && !(0.001..1e7).contains(&f.abs()) => {
                    let text = format!("{f:E}");
                    if text.contains('.') { text } else { text.replace('E', ".0E") }
                }
                _ => n.to_string(),
            }
        }
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {
            serde_json::to_string(value).unwrap_or_else(|_| "null".to_string())
        }
        Value::Array(items) => {
            let parts: Vec<String> = items.iter().map(|v| canonical_with_format(v, format)).collect();
            format!("[{}]", parts.join(","))
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort_by(|a,b| a.encode_utf16().cmp(b.encode_utf16()));
            let parts: Vec<String> = keys
                .into_iter()
                .map(|key| {
                    let key_json = serde_json::to_string(key).unwrap();
                    format!("{key_json}:{}", canonical_with_format(&map[key], format))
                })
                .collect();
            format!("{{{}}}", parts.join(","))
        }
    }
}

pub fn compute_entry_hash_v5(
    operation_id: &str,
    device_id: &str,
    entity_type: &str,
    id: &str,
    op: &str,
    parent: Option<&ParentRefV5>,
    payload: &Map<String, Value>,
    object_hash: Option<&str>,
) -> String {
    let normalized = logical_entry(operation_id, device_id, entity_type, id, op, parent, payload, object_hash);
    sha256_hex(canonical_json_v5(&normalized).as_bytes())
}

fn logical_entry(operation_id: &str, device_id: &str, entity_type: &str, id: &str,
    op: &str, parent: Option<&ParentRefV5>, payload: &Map<String, Value>, object_hash: Option<&str>) -> Value {
    let parent_value = match parent {
        Some(parent) => serde_json::json!({
            "deviceId": parent.device_id,
            "entryHash": parent.entry_hash,
            "segment": parent.segment,
            "seq": parent.seq,
        }),
        None => Value::Null,
    };
    serde_json::json!({
        "deviceId": device_id,
        "id": id,
        "objectHash": object_hash,
        "op": op,
        "operationId": operation_id,
        "parent": parent_value,
        "payload": payload,
        "type": entity_type,
    })
}

pub fn parse_protocol_manifest_v5(text: &str) -> DavResult<ProtocolManifestV5> {
    if text.len() > MAX_V5_HEAD_BYTES {
        return Err(DavError::new("远端 protocol.json 超过大小上限"));
    }
    let manifest: ProtocolManifestV5 = serde_json::from_str(text)
        .map_err(|error| DavError::new(format!("远端 protocol.json 解析失败：{error}")))?;
    if !matches!(manifest.read_protocol, 4 | 5) || !matches!(manifest.write_protocol, 4 | 5) {
        return Err(DavError::new("远端 protocol.json 协议版本超出支持范围"));
    }
    if manifest.updated_at.trim().is_empty() {
        return Err(DavError::new("远端 protocol.json 缺少 updatedAt"));
    }
    if let Some(hash) = &manifest.v5_baseline_sha256 {
        if !HEX64_LOWER.is_match(hash) {
            return Err(DavError::new("远端 protocol.json 的 v5BaselineSha256 非法"));
        }
    }
    Ok(manifest)
}

pub fn parse_device_head_v5(text: &str, expected_device_id: &str) -> DavResult<DeviceHeadV5> {
    if text.len() > MAX_V5_HEAD_BYTES {
        return Err(DavError::new(format!("v5 设备头超过 128 KiB 上限（{} 字节）", text.len())));
    }
    let head: DeviceHeadV5 = serde_json::from_str(text)
        .map_err(|error| DavError::new(format!("v5 设备头 JSON 格式不正确：{error}")))?;
    if head.schema_version != WEBDAV_V5_SCHEMA_VERSION {
        return Err(DavError::new("v5 设备头 schemaVersion 必须为 5"));
    }
    if !UUID_RE.is_match(&head.device_id) || !head.device_id.eq_ignore_ascii_case(expected_device_id) {
        return Err(DavError::new("v5 设备头 deviceId 不匹配"));
    }
    if head.generation == 0 || head.updated_at.trim().is_empty() {
        return Err(DavError::new("v5 设备头 generation 或 updatedAt 非法"));
    }
    if let Some(snapshot) = &head.snapshot {
        if snapshot.last_seq == 0
            || snapshot.byte_size == 0
            || snapshot.path.is_empty()
            || !HEX64_LOWER.is_match(&snapshot.sha256)
            || snapshot.last_seq > head.last_seq
        {
            return Err(DavError::new("v5 设备头 snapshot 引用非法"));
        }
    }
    let mut prev_last_seq = 0u64;
    for segment in &head.segments {
        if segment.first_seq == 0
            || segment.byte_size == 0
            || segment.path.is_empty()
            || !HEX64_LOWER.is_match(&segment.sha256)
            || segment.first_seq > segment.last_seq
            || segment.first_seq <= prev_last_seq
        {
            return Err(DavError::new("v5 设备头 segments 范围或校验哈希非法"));
        }
        prev_last_seq = segment.last_seq;
    }
    let highest_committed = head
        .snapshot
        .as_ref()
        .map_or(0, |snapshot| snapshot.last_seq)
        .max(prev_last_seq);
    if head.last_seq == 0 {
        if head.snapshot.is_some() || !head.segments.is_empty() {
            return Err(DavError::new("空 v5 设备头不应包含快照或分段"));
        }
    } else if highest_committed != head.last_seq {
        return Err(DavError::new("v5 设备头 lastSeq 与快照/分段末尾不一致"));
    }
    Ok(head)
}

pub fn parse_segment_v5(
    text: &str,
    expected_device_id: &str,
    expected_first_seq: u64,
    expected_last_seq: u64,
) -> DavResult<Vec<SegmentEntryV5>> {
    let mut entries = Vec::new();
    for line in text.split('\n') {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let entry: SegmentEntryV5 = serde_json::from_str(trimmed)
            .map_err(|error| DavError::new(format!("v5 分段 JSONL 解析失败：{error}")))?;
        if !UUID_RE.is_match(&entry.device_id)
            || !entry.device_id.eq_ignore_ascii_case(expected_device_id)
        {
            return Err(DavError::new("v5 分段记录 deviceId 不匹配"));
        }
        if !matches!(entry.op.as_str(), "upsert" | "delete")
            || entry.operation_id.is_empty()
            || entry.entity_type.is_empty()
            || entry.id.is_empty()
            || entry.ts.is_empty()
        {
            return Err(DavError::new("v5 分段记录必填字段非法"));
        }
        if entry.seq < expected_first_seq || entry.seq > expected_last_seq {
            return Err(DavError::new("v5 分段记录 seq 超出声明范围"));
        }
        if let Some(hash) = &entry.object_hash {
            if !HEX64_LOWER.is_match(hash) {
                return Err(DavError::new("v5 分段记录 objectHash 非法"));
            }
        }
        let logical = logical_entry(
            &entry.operation_id,
            &entry.device_id,
            &entry.entity_type,
            &entry.id,
            &entry.op,
            entry.parent.as_ref(),
            &entry.payload,
            entry.object_hash.as_deref(),
        );
        if ![NumberFormat::Plain, NumberFormat::LegacyRust, NumberFormat::LegacyJvm]
            .iter().any(|&fmt| entry.entry_hash == sha256_hex(canonical_with_format(&logical, fmt).as_bytes())) {
            return Err(DavError::new("v5 分段记录 entryHash 校验不匹配"));
        }
        entries.push(entry);
    }
    if entries.is_empty() {
        return Err(DavError::new("v5 分段文件不能为空"));
    }
    Ok(entries)
}

/// Encodes JSONL snapshot text into deterministic UTF-8 gzip bytes (`.jsonl.gz`).
pub fn encode_snapshot_gzip_v5(jsonl: &str) -> DavResult<Vec<u8>> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder
        .write_all(jsonl.as_bytes())
        .map_err(|error| DavError::new(format!("v5 快照 gzip 压缩失败：{error}")))?;
    encoder
        .finish()
        .map_err(|error| DavError::new(format!("v5 快照 gzip 完成失败：{error}")))
}

/// Decodes `.jsonl.gz` snapshot bytes with bounded output protection against decompression bombs.
pub fn decode_snapshot_gzip_v5(compressed: &[u8]) -> DavResult<String> {
    let decoder = GzDecoder::new(compressed);
    let mut limited = decoder.take((MAX_V5_SNAPSHOT_UNCOMPRESSED_BYTES + 1) as u64);
    let mut decompressed = Vec::new();
    limited
        .read_to_end(&mut decompressed)
        .map_err(|error| DavError::new(format!("v5 快照 gzip 解压失败：{error}")))?;
    if decompressed.len() > MAX_V5_SNAPSHOT_UNCOMPRESSED_BYTES {
        return Err(DavError::new("v5 快照解压后超过 64 MiB 安全上限"));
    }
    String::from_utf8(decompressed)
        .map_err(|error| DavError::new(format!("v5 快照 UTF-8 解码失败：{error}")))
}

fn strong_etag_v5(value: Option<&str>) -> Option<String> {
    let trimmed = value?.trim();
    if trimmed.is_empty() || trimmed.get(..2).is_some_and(|prefix| prefix.eq_ignore_ascii_case("w/")) {
        return None;
    }
    Some(trimmed.replace('"', ""))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PullPlanV5 {
    pub skip_head_fetch: bool,
    pub effective_known_seq: u64,
    pub reset_cursor: bool,
    pub download_snapshot: Option<SnapshotRefV5>,
    pub download_segments: Vec<SegmentRefV5>,
}

pub fn plan_device_pull_v5(
    head: Option<&DeviceHeadV5>,
    known_seq: u64,
    cached_etag: Option<&str>,
    listed_etag: Option<&str>,
) -> PullPlanV5 {
    if let (Some(cached), Some(listed)) = (strong_etag_v5(cached_etag), strong_etag_v5(listed_etag)) {
        if cached == listed {
            return PullPlanV5 {
                skip_head_fetch: true,
                effective_known_seq: known_seq,
                reset_cursor: false,
                download_snapshot: None,
                download_segments: Vec::new(),
            };
        }
    }
    let Some(head) = head else {
        return PullPlanV5 {
            skip_head_fetch: false,
            effective_known_seq: known_seq,
            reset_cursor: false,
            download_snapshot: None,
            download_segments: Vec::new(),
        };
    };
    let reset_cursor = head.last_seq < known_seq;
    let effective_known_seq = if reset_cursor { 0 } else { known_seq };
    if head.last_seq <= effective_known_seq {
        return PullPlanV5 {
            skip_head_fetch: false,
            effective_known_seq,
            reset_cursor,
            download_snapshot: None,
            download_segments: Vec::new(),
        };
    }
    if let Some(snapshot) = &head.snapshot {
        if effective_known_seq < snapshot.last_seq {
            let download_segments = head
                .segments
                .iter()
                .filter(|segment| segment.last_seq > snapshot.last_seq)
                .cloned()
                .collect();
            return PullPlanV5 {
                skip_head_fetch: false,
                effective_known_seq,
                reset_cursor,
                download_snapshot: Some(snapshot.clone()),
                download_segments,
            };
        }
    }
    let download_segments = head
        .segments
        .iter()
        .filter(|segment| segment.last_seq > effective_known_seq)
        .cloned()
        .collect();
    PullPlanV5 {
        skip_head_fetch: false,
        effective_known_seq,
        reset_cursor,
        download_snapshot: None,
        download_segments,
    }
}

pub fn should_create_snapshot_v5(head: &DeviceHeadV5, serialized_head_bytes: Option<usize>) -> bool {
    if head.segments.len() >= SNAPSHOT_SEGMENT_COUNT_THRESHOLD {
        return true;
    }
    let total_segment_bytes: u64 = head.segments.iter().map(|segment| segment.byte_size).sum();
    if total_segment_bytes >= SNAPSHOT_SEGMENT_BYTES_THRESHOLD {
        return true;
    }
    let head_bytes = serialized_head_bytes
        .unwrap_or_else(|| serde_json::to_vec(head).map_or(0, |bytes| bytes.len()));
    head_bytes >= MAX_V5_HEAD_BYTES
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CausalRelationV5 {
    Idempotent,
    FastForward,
    AncestorOrKnown,
    ConcurrentConflict,
}

impl CausalRelationV5 {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Idempotent => "idempotent",
            Self::FastForward => "fast-forward",
            Self::AncestorOrKnown => "ancestor-or-known",
            Self::ConcurrentConflict => "concurrent-conflict",
        }
    }
}

pub fn classify_causal_relation_v5(
    local_head_entry_hash: Option<&str>,
    incoming_entry_hash: &str,
    incoming_parent_hash: Option<&str>,
    known_ancestors: &HashSet<String>,
) -> CausalRelationV5 {
    if local_head_entry_hash == Some(incoming_entry_hash) {
        return CausalRelationV5::Idempotent;
    }
    if known_ancestors.contains(incoming_entry_hash) {
        return CausalRelationV5::AncestorOrKnown;
    }
    let Some(local_hash) = local_head_entry_hash else {
        return CausalRelationV5::FastForward;
    };
    if incoming_parent_hash == Some(local_hash) {
        return CausalRelationV5::FastForward;
    }
    CausalRelationV5::ConcurrentConflict
}

pub fn can_client_write_repository_v5(manifest: &ProtocolManifestV5, client_supports_v5_write: bool) -> bool {
    !(manifest.write_protocol == 5 && !client_supports_v5_write)
}

/// Converts a batch of sequenced v4 `Entry` rows into an immutable v5 segment
/// (`.jsonl` body + `SegmentRefV5`), maintaining per-entity causal parent pointers.
pub fn build_segment_from_v4_entries_v5(
    device_id: &str,
    generation: u64,
    entries_with_seq: &[Entry],
    entity_heads: &mut HashMap<String, ParentRefV5>,
) -> DavResult<Option<(Vec<SegmentEntryV5>, String, SegmentRefV5)>> {
    if entries_with_seq.is_empty() {
        return Ok(None);
    }
    let mut built = Vec::with_capacity(entries_with_seq.len());
    for row in entries_with_seq {
        let seq = entry_seq(row);
        if seq == 0 {
            return Err(DavError::new("v5 分段构建需要正整数 seq"));
        }
        let entity_type = row
            .get("type")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| DavError::new("v5 分段构建缺少 type"))?
            .to_string();
        let id = row
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| DavError::new("v5 分段构建缺少 id"))?
            .to_string();
        let op = row
            .get("op")
            .and_then(Value::as_str)
            .filter(|s| matches!(*s, "upsert" | "delete"))
            .ok_or_else(|| DavError::new("v5 分段构建 op 非法"))?
            .to_string();
        let ts = row
            .get("ts")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
        let operation_id = row
            .get("operationId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("{device_id}:{generation}:{seq}:{entity_type}:{id}"));
        let object_hash = row
            .get("hash")
            .and_then(Value::as_str)
            .map(|h| h.to_ascii_lowercase())
            .filter(|h| HEX64_LOWER.is_match(h));
        let mut payload = row
            .get("payload")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        if let Some(ver) = row.get("ver").and_then(Value::as_u64) {
            payload.entry("$v4Ver".to_string()).or_insert_with(|| Value::from(ver));
        }

        let entity_key = format!("{entity_type}:{id}");
        let parent = entity_heads.get(&entity_key).cloned();
        let entry_hash = compute_entry_hash_v5(
            &operation_id,
            device_id,
            &entity_type,
            &id,
            &op,
            parent.as_ref(),
            &payload,
            object_hash.as_deref(),
        );
        let entry = SegmentEntryV5 {
            seq,
            operation_id,
            device_id: device_id.to_string(),
            ts,
            entity_type,
            id,
            op,
            parent,
            entry_hash: entry_hash.clone(),
            payload,
            object_hash,
        };
        entity_heads.insert(
            entity_key,
            ParentRefV5 {
                device_id: device_id.to_string(),
                seq,
                segment: None,
                entry_hash,
            },
        );
        built.push(entry);
    }

    let first_seq = built.first().map_or(0, |e| e.seq);
    let last_seq = built.last().map_or(0, |e| e.seq);
    let mut jsonl = String::new();
    for entry in &built {
        jsonl.push_str(&serde_json::to_string(entry).map_err(|e| DavError::new(e.to_string()))?);
        jsonl.push('\n');
    }
    if jsonl.len() > MAX_V5_SEGMENT_BYTES {
        return Err(DavError::new("v5 分段超过上限"));
    }
    let byte_size = jsonl.len() as u64;
    let sha256 = sha256_hex(jsonl.as_bytes());
    let path = relative_segment_path_v5(device_id, generation, first_seq, last_seq, &sha256);
    let seg_ref = SegmentRefV5 {
        first_seq,
        last_seq,
        path,
        sha256,
        byte_size,
    };
    Ok(Some((built, jsonl, seg_ref)))
}

/// Converts a `SegmentEntryV5` back into the renderer-compatible `Entry` shape
/// so v5 snapshots and segments apply cleanly through the existing Dexie pipeline.
pub fn segment_entry_to_v4_entry(entry: &SegmentEntryV5) -> Entry {
    let mut payload = entry.payload.clone();
    let ver = payload
        .remove("$v4Ver")
        .and_then(|v| v.as_u64())
        .unwrap_or_else(|| entry.seq.saturating_sub(1));
    let mut out = Map::new();
    out.insert("seq".to_string(), Value::from(entry.seq));
    out.insert("ts".to_string(), Value::String(entry.ts.clone()));
    out.insert("op".to_string(), Value::String(entry.op.clone()));
    out.insert("type".to_string(), Value::String(entry.entity_type.clone()));
    out.insert("id".to_string(), Value::String(entry.id.clone()));
    out.insert("ver".to_string(), Value::from(ver));
    if let Some(hash) = &entry.object_hash {
        out.insert("hash".to_string(), Value::String(hash.clone()));
    }
    out.insert("payload".to_string(), Value::Object(payload));
    out.insert("deviceId".to_string(), Value::String(entry.device_id.clone()));
    out
}

/// Compacts accumulated `SegmentEntryV5` records into a sorted `.jsonl.gz` snapshot
/// preserving latest state per `(type, id)` (including tombstones) and bounded revisions.
pub fn compact_v5_entries_to_snapshot(
    device_id: &str,
    generation: u64,
    entries: Vec<SegmentEntryV5>,
) -> DavResult<Option<(SnapshotRefV5, Vec<u8>)>> {
    if entries.is_empty() {
        return Ok(None);
    }
    let last_seq = entries.iter().map(|e| e.seq).max().unwrap_or(0);
    let mut state: HashMap<String, SegmentEntryV5> = HashMap::new();
    let mut revisions: HashMap<String, SegmentEntryV5> = HashMap::new();
    for entry in entries {
        let key = format!("{}:{}", entry.entity_type, entry.id);
        let target = if entry.entity_type == "revision" {
            &mut revisions
        } else {
            &mut state
        };
        let replace = target.get(&key).map_or(true, |prev| entry.seq >= prev.seq);
        if replace {
            target.insert(key, entry);
        }
    }

    let mut newest_revs: Vec<SegmentEntryV5> = revisions.into_values().collect();
    newest_revs.sort_by(|a, b| b.seq.cmp(&a.seq));
    let mut kept_revs = Vec::new();
    let mut rev_bytes = 0usize;
    for rev in newest_revs {
        if kept_revs.len() >= MAX_V5_REVISION_ENTRIES {
            break;
        }
        let line_len = serde_json::to_string(&rev).map_or(0, |s| s.len()) + 1;
        if !kept_revs.is_empty() && rev_bytes + line_len > MAX_V5_REVISION_BYTES {
            break;
        }
        rev_bytes += line_len;
        kept_revs.push(rev);
    }

    let mut merged: Vec<SegmentEntryV5> = state.into_values().chain(kept_revs).collect();
    merged.sort_by(|a, b| {
        a.seq
            .cmp(&b.seq)
            .then_with(|| a.entity_type.cmp(&b.entity_type))
            .then_with(|| a.id.cmp(&b.id))
    });

    let mut jsonl = String::new();
    for entry in &merged {
        jsonl.push_str(&serde_json::to_string(entry).map_err(|e| DavError::new(e.to_string()))?);
        jsonl.push('\n');
    }
    if jsonl.len() > MAX_V5_SNAPSHOT_UNCOMPRESSED_BYTES {
        return Err(DavError::new("v5 快照解压后超过上限"));
    }
    let compressed = encode_snapshot_gzip_v5(&jsonl)?;
    if compressed.len() > MAX_V5_SNAPSHOT_COMPRESSED_BYTES {
        return Err(DavError::new("v5 快照压缩后超过上限"));
    }
    let sha256 = sha256_hex(&compressed);
    let snap_ref = SnapshotRefV5 {
        last_seq,
        path: relative_snapshot_path_v5(device_id, generation, last_seq, &sha256),
        sha256,
        byte_size: compressed.len() as u64,
    };
    Ok(Some((snap_ref, compressed)))
}

fn collect_object_hashes_from_payload(payload: &Map<String, Value>, direct_hash: Option<&str>, out: &mut BTreeSet<String>) {
    if let Some(h) = direct_hash.filter(|h| HEX64_LOWER.is_match(h)) {
        out.insert(h.to_string());
    }
    for key in ["$payloadObject", "$assetObject", "objectHash"] {
        if let Some(h) = payload.get(key).and_then(Value::as_str).map(|s| s.to_ascii_lowercase()) {
            if HEX64_LOWER.is_match(&h) {
                out.insert(h);
            }
        }
    }
    if let Some(h) = payload
        .get("tiptapJson")
        .and_then(Value::as_object)
        .and_then(|obj| obj.get("$object"))
        .and_then(Value::as_str)
        .map(|s| s.to_ascii_lowercase())
    {
        if HEX64_LOWER.is_match(&h) {
            out.insert(h);
        }
    }
}

/// Pure §11 migration acceptance verifier: checks state entities, delete tombstones,
/// revisions, external object hashes, and per-device `lastSeq` parity between v4 and v5.
pub fn verify_v4_to_v5_migration_baseline(
    v4_journals: &HashMap<String, Vec<Entry>>,
    v5_entries_by_device: &HashMap<String, Vec<SegmentEntryV5>>,
) -> MigrationAuditReportV5 {
    let mut v4_state: BTreeMap<String, String> = BTreeMap::new();
    let mut v4_revs: BTreeSet<String> = BTreeSet::new();
    let mut v4_objects: BTreeSet<String> = BTreeSet::new();
    let mut v4_last_seqs: BTreeMap<String, u64> = BTreeMap::new();

    let mut sorted_v4_devices: Vec<&String> = v4_journals.keys().collect();
    sorted_v4_devices.sort();
    for device in sorted_v4_devices {
        let rows = &v4_journals[device];
        let last = rows.iter().map(entry_seq).max().unwrap_or(0);
        v4_last_seqs.insert(device.clone(), last);
        for row in rows {
            let kind = row.get("type").and_then(Value::as_str).unwrap_or("");
            let id = row.get("id").and_then(Value::as_str).unwrap_or("");
            let op = row.get("op").and_then(Value::as_str).unwrap_or("");
            let key = format!("{device}:{kind}:{id}");
            if kind == "revision" {
                v4_revs.insert(key);
            } else {
                v4_state.insert(key, op.to_string());
            }
            if let Some(payload) = row.get("payload").and_then(Value::as_object) {
                let direct = row.get("hash").and_then(Value::as_str).map(|s| s.to_ascii_lowercase());
                collect_object_hashes_from_payload(payload, direct.as_deref(), &mut v4_objects);
            }
        }
    }

    let mut v5_state: BTreeMap<String, String> = BTreeMap::new();
    let mut v5_revs: BTreeSet<String> = BTreeSet::new();
    let mut v5_objects: BTreeSet<String> = BTreeSet::new();
    let mut v5_last_seqs: BTreeMap<String, u64> = BTreeMap::new();

    let mut sorted_v5_devices: Vec<&String> = v5_entries_by_device.keys().collect();
    sorted_v5_devices.sort();
    for device in sorted_v5_devices {
        let rows = &v5_entries_by_device[device];
        let last = rows.iter().map(|r| r.seq).max().unwrap_or(0);
        v5_last_seqs.insert(device.clone(), last);
        for row in rows {
            let key = format!("{device}:{}:{}", row.entity_type, row.id);
            if row.entity_type == "revision" {
                v5_revs.insert(key);
            } else {
                v5_state.insert(key, row.op.clone());
            }
            collect_object_hashes_from_payload(&row.payload, row.object_hash.as_deref(), &mut v5_objects);
        }
    }

    let mut mismatches = Vec::new();
    if v4_last_seqs != v5_last_seqs {
        mismatches.push(format!("设备末尾序号不一致：v4={v4_last_seqs:?}, v5={v5_last_seqs:?}"));
    }
    if v4_state != v5_state {
        mismatches.push(format!("状态实体或墓碑集合不一致：v4={} 项, v5={} 项", v4_state.len(), v5_state.len()));
    }
    if v4_revs != v5_revs {
        mismatches.push(format!("版本历史数不一致：v4={} 项, v5={} 项", v4_revs.len(), v5_revs.len()));
    }
    if v4_objects != v5_objects {
        mismatches.push(format!("关联对象哈希集合不一致：v4={} 项, v5={} 项", v4_objects.len(), v5_objects.len()));
    }

    let tombstone_count = v5_state.values().filter(|op| op.as_str() == "delete").count();
    let state_entity_count = v5_state.len().saturating_sub(tombstone_count);
    let v4_fp_json = serde_json::json!({
        "lastSeqs": v4_last_seqs,
        "objects": v4_objects,
        "revs": v4_revs.len(),
        "state": v4_state,
    });
    let v5_fp_json = serde_json::json!({
        "lastSeqs": v5_last_seqs,
        "objects": v5_objects,
        "revs": v5_revs.len(),
        "state": v5_state,
    });

    MigrationAuditReportV5 {
        ok: mismatches.is_empty(),
        state_entity_count,
        tombstone_count,
        revision_count: v5_revs.len(),
        object_count: v5_objects.len(),
        v4_fingerprint: sha256_hex(canonical_json_v5(&v4_fp_json).as_bytes()),
        v5_baseline_sha256: sha256_hex(canonical_json_v5(&v5_fp_json).as_bytes()),
        device_last_seqs: v5_last_seqs,
        mismatches,
    }
}

// ---------------------------------------------------------------------------
// Phase C WebDAV Transport Operations

pub(crate) async fn read_protocol_manifest_if_present(
    dav: &Dav,
    root: &str,
) -> DavResult<Option<ProtocolManifestV5>> {
    match dav.get_text(&protocol_manifest_path_v5(root), MAX_V5_HEAD_BYTES).await {
        Ok((text, _)) => parse_protocol_manifest_v5(&text).map(Some),
        Err(error) if error.status == Some(404) => Ok(None),
        Err(error) => Err(error),
    }
}

pub async fn inspect_v5_repository(
    http: &reqwest::Client,
    connection: &Connection,
) -> DavResult<V5RepositoryStatus> {
    let dav = Dav::new(http, connection)?;
    let root = safe_remote_path(&connection.remote_path)?;
    let mode = V5RolloutMode::from_opt(connection.v5_mode.as_deref());
    let manifest = read_protocol_manifest_if_present(&dav, &root).await?;

    let v4_device_count = match dav.list(&format!("{root}/journal")).await {
        Ok(items) => items
            .iter()
            .filter_map(|item| item.name.strip_suffix(".jsonl"))
            .filter(|name| UUID_RE.is_match(name))
            .collect::<HashSet<_>>()
            .len(),
        Err(error) if error.status == Some(404) => 0,
        Err(error) => return Err(error),
    };

    let v5_device_ids: Vec<String> = match dav.list(&format!("{root}/devices")).await {
        Ok(items) => {
            let mut ids: Vec<String> = items
                .into_iter()
                .map(|item| item.name)
                .filter(|name| UUID_RE.is_match(name))
                .collect();
            ids.sort();
            ids.dedup();
            ids
        }
        Err(error) if error.status == Some(404) => Vec::new(),
        Err(error) => return Err(error),
    };

    if v5_device_ids.len() > SAFE_V5_DEVICE_COUNT_LIMIT {
        return Err(DavError::new(format!(
            "远端 v5 设备目录数量（{}）超过安全上限 {}，请先执行仓库维护",
            v5_device_ids.len(),
            SAFE_V5_DEVICE_COUNT_LIMIT
        )));
    }

    let mut v5_devices = Vec::new();
    for device_id in &v5_device_ids {
        match dav.get_text(&device_head_path_v5(&root, device_id), MAX_V5_HEAD_BYTES + 1).await {
            Ok((text, _)) => {
                if let Ok(head) = parse_device_head_v5(&text, device_id) {
                    v5_devices.push(V5DeviceSummary {
                        device_id: device_id.clone(),
                        generation: head.generation,
                        last_seq: head.last_seq,
                        segment_count: head.segments.len(),
                        has_snapshot: head.snapshot.is_some(),
                    });
                }
            }
            Err(error) if error.status == Some(404) => {}
            Err(error) => return Err(error),
        }
    }

    let can_write_v4 = manifest
        .as_ref()
        .map_or(true, |m| can_client_write_repository_v5(m, false));

    Ok(V5RepositoryStatus {
        mode: mode.as_str().to_string(),
        manifest,
        v4_device_count,
        v5_device_count: v5_devices.len(),
        v5_devices,
        can_write_v4,
    })
}

async fn load_all_v5_entries_for_compaction(
    dav: &Dav,
    root: &str,
    head: &DeviceHeadV5,
) -> DavResult<Vec<SegmentEntryV5>> {
    let mut all = Vec::new();
    if let Some(snapshot) = &head.snapshot {
        let full_path = resolve_v5_ref_path(root, &snapshot.path)?;
        let (bytes, _) = dav.get(&full_path, MAX_V5_SNAPSHOT_COMPRESSED_BYTES + 1).await?;
        if bytes.len() as u64 != snapshot.byte_size || sha256_hex(&bytes) != snapshot.sha256 {
            return Err(DavError::new("v5 快照大小或 SHA-256 校验失败"));
        }
        let jsonl = decode_snapshot_gzip_v5(&bytes)?;
        all.extend(parse_segment_v5(&jsonl, &head.device_id, 1, snapshot.last_seq)?);
    }
    for segment in &head.segments {
        let full_path = resolve_v5_ref_path(root, &segment.path)?;
        let (bytes, _) = dav.get(&full_path, MAX_V5_SEGMENT_BYTES + 1).await?;
        if bytes.len() as u64 != segment.byte_size || sha256_hex(&bytes) != segment.sha256 {
            return Err(DavError::new("v5 分段大小或 SHA-256 校验失败"));
        }
        let text = String::from_utf8(bytes).map_err(|e| DavError::new(e.to_string()))?;
        all.extend(parse_segment_v5(&text, &head.device_id, segment.first_seq, segment.last_seq)?);
    }
    Ok(all)
}

// Keep one index per active repository/device, keyed by its exact head.
// Never use this cache as snapshot input. All bytes are re-read at compaction.
type ParentIndex = HashMap<String, ParentRefV5>;
type CachedParents = (String, Arc<ParentIndex>);
static PARENTS: LazyLock<Mutex<crate::webdav::SyncCache<CachedParents>>> =
    LazyLock::new(|| Mutex::new(crate::webdav::SyncCache::new(4)));

/// Publishes an immutable v5 segment (and optional compacted gzip snapshot) followed
/// by `devices/<device>/head.json` as the single atomic commit point (§5).
pub(crate) async fn publish_dual_write_segment_v5(
    dav: &Dav,
    connection: &Connection,
    root: &str,
    device_id: &str,
    appended_entries: &[Entry],
) -> DavResult<DeviceHeadV5> {
    let head_path = device_head_path_v5(root, device_id);
    let existing_head = match dav.get_text(&head_path, MAX_V5_HEAD_BYTES + 1).await {
        Ok((text, _)) => Some(parse_device_head_v5(&text, device_id)?),
        Err(error) if error.status == Some(404) => None,
        Err(error) => return Err(error),
    };

    let device_key = format!("{}{device_id}", crate::webdav::cache_namespace(connection));
    let overlaps = existing_head.as_ref().is_some_and(|h| {
        appended_entries.first().is_some_and(|row| entry_seq(row) <= h.last_seq)
    });
    let next_generation = existing_head.as_ref().map_or(1, |h| h.generation + u64::from(overlaps));
    let prior = existing_head.as_ref().filter(|_| !overlaps);
    let mut verified = None;
    let mut entity_heads = ParentIndex::new();
    if let Some(head) = prior {
        let bytes = serde_json::to_vec(head).map_err(|e| DavError::new(e.to_string()))?;
        let digest = sha256_hex(&bytes);
        let cached = PARENTS.lock().unwrap().get(&device_key);
        if let Some((_, index)) = cached.filter(|(hash, _)| hash == &digest) {
            entity_heads = (*index).clone();
        } else {
            let rows = load_all_v5_entries_for_compaction(dav, root, head).await?;
            for entry in &rows {
                entity_heads.insert(format!("{}:{}", entry.entity_type, entry.id), ParentRefV5 {
                    device_id: entry.device_id.clone(), seq: entry.seq,
                    segment: None, entry_hash: entry.entry_hash.clone(),
                });
            }
            verified = Some(rows);
        }
    }
    let Some((new_v5_entries, segment_jsonl, seg_ref)) =
        build_segment_from_v4_entries_v5(device_id, next_generation, appended_entries, &mut entity_heads)?
    else {
        return existing_head.ok_or_else(|| DavError::new("没有可发布的 v5 分段记录"));
    };
    let full_seg_path = resolve_v5_ref_path(root, &seg_ref.path)?;
    put_with_directory(dav, connection, &full_seg_path, segment_jsonl.into_bytes()).await?;
    let next_snapshot = prior.and_then(|h| h.snapshot.clone());
    let mut next_segments = prior.map_or_else(Vec::new, |h| h.segments.clone());
    next_segments.push(seg_ref);

    let updated_at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let mut candidate_head = DeviceHeadV5 {
        schema_version: WEBDAV_V5_SCHEMA_VERSION,
        device_id: device_id.to_string(),
        generation: next_generation,
        last_seq: next_segments.last().map_or(0, |s| s.last_seq),
        updated_at: updated_at.clone(),
        snapshot: next_snapshot,
        segments: next_segments,
    };

    // 2. Auto-compact into a `.jsonl.gz` snapshot when §7 thresholds trigger.
    if should_create_snapshot_v5(&candidate_head, None) {
        let mut all_entries = match (verified, prior) {
            (Some(rows), _) => rows,
            (None, Some(head)) => load_all_v5_entries_for_compaction(dav, root, head).await?,
            _ => Vec::new(),
        };
        all_entries.extend(new_v5_entries);
        if let Some((snap_ref, gz_bytes)) =
            compact_v5_entries_to_snapshot(device_id, candidate_head.generation, all_entries)?
        {
            let full_snap_path = resolve_v5_ref_path(root, &snap_ref.path)?;
            put_with_directory(dav, connection, &full_snap_path, gz_bytes).await?;
            candidate_head.snapshot = Some(snap_ref);
            candidate_head.segments.clear();
            // History retention may drop revisions. Rebuild on next append.
            entity_heads.clear();
        }
    }

    // 3. Commit `devices/<device>/head.json` LAST (§5 step 4).
    let head_bytes = serde_json::to_vec(&candidate_head).map_err(|e| DavError::new(e.to_string()))?;
    if head_bytes.len() > MAX_V5_HEAD_BYTES {
        return Err(DavError::new("v5 设备头超过上限"));
    }
    let head_digest = sha256_hex(&head_bytes);
    put_with_directory(dav, connection, &head_path, head_bytes).await?;

    if !entity_heads.is_empty() && entity_heads.len() <= 100_000 {
        PARENTS.lock().unwrap().set(device_key, (head_digest, Arc::new(entity_heads)));
    }

    // 4. Seed transition `protocol.json` (`readProtocol: 5, writeProtocol: 4`) if absent.
    if read_protocol_manifest_if_present(dav, root).await?.is_none() {
        let manifest = ProtocolManifestV5 {
            read_protocol: 5,
            write_protocol: 4,
            migration_id: None,
            v4_fingerprint: None,
            v5_baseline_sha256: None,
            updated_at,
        };
        let manifest_bytes = serde_json::to_vec(&manifest).map_err(|e| DavError::new(e.to_string()))?;
        put_with_directory(dav, connection, &protocol_manifest_path_v5(root), manifest_bytes).await?;
    }

    Ok(candidate_head)
}

/// Reads unread records from v5 `devices/<id>/head.json` peers during Phase C
/// `read-only` or `dual-write` pulls (`skip_devices` excludes peers whose v4
/// journal already supplied equal/newer sequences in the same pull round).
pub(crate) async fn pull_v5_peers(
    dav: &Dav,
    root: &str,
    known_seqs: &HashMap<String, u64>,
    v4_max_seqs: &HashMap<String, u64>,
) -> DavResult<(Vec<Entry>, Vec<String>, Vec<String>, Vec<String>)> {
    let device_dirs = match dav.list(&format!("{root}/devices")).await {
        Ok(items) => items,
        Err(error) if error.status == Some(404) => return Ok((Vec::new(), Vec::new(), Vec::new(), Vec::new())),
        Err(error) => return Err(error),
    };
    let mut v5_devices: Vec<String> = device_dirs
        .into_iter()
        .map(|item| item.name)
        .filter(|name| UUID_RE.is_match(name))
        .collect();
    v5_devices.sort();
    v5_devices.dedup();
    if v5_devices.len() > SAFE_V5_DEVICE_COUNT_LIMIT {
        return Err(DavError::new(format!(
            "远端 v5 设备数（{}）超过安全阈值 {}",
            v5_devices.len(),
            SAFE_V5_DEVICE_COUNT_LIMIT
        )));
    }

    let mut entries = Vec::new();
    let mut reset_devices = Vec::new();
    let mut warnings = Vec::new();

    for device_id in &v5_devices {
        let head_text = match dav.get_text(&device_head_path_v5(root, device_id), MAX_V5_HEAD_BYTES + 1).await {
            Ok((text, _)) => text,
            Err(error) if error.status == Some(404) => continue,
            Err(error) => return Err(error),
        };
        let head = match parse_device_head_v5(&head_text, device_id) {
            Ok(parsed) => parsed,
            Err(error) => {
                warnings.push(format!("v5 设备 {device_id} 头校验失败：{}", error.message));
                continue;
            }
        };
        // Skip if v4 journal already covers up to `head.last_seq` in transition dual-write mode.
        if v4_max_seqs.get(device_id).copied().unwrap_or(0) >= head.last_seq {
            continue;
        }
        let known = known_seqs
            .get(device_id)
            .copied()
            .unwrap_or(0)
            .max(v4_max_seqs.get(device_id).copied().unwrap_or(0));
        let plan = plan_device_pull_v5(Some(&head), known, None, None);
        if plan.reset_cursor {
            reset_devices.push(device_id.clone());
            warnings.push(format!("v5 设备 {device_id} 序号从 {known} 回退到 {}，已从快照重新读取", head.last_seq));
        }

        let mut device_rows = Vec::new();
        let mut peer_failed = false;
        if let Some(snapshot) = &plan.download_snapshot {
            match resolve_v5_ref_path(root, &snapshot.path) {
                Ok(path) => match dav.get(&path, MAX_V5_SNAPSHOT_COMPRESSED_BYTES + 1).await {
                    Ok((bytes, _)) if bytes.len() as u64 == snapshot.byte_size && sha256_hex(&bytes) == snapshot.sha256 => {
                        match decode_snapshot_gzip_v5(&bytes).and_then(|jsonl| parse_segment_v5(&jsonl, device_id, 1, snapshot.last_seq)) {
                            Ok(rows) => device_rows.extend(rows),
                            Err(err) => {
                                warnings.push(format!("v5 设备 {device_id} 快照内容非法：{}", err.message));
                                peer_failed = true;
                            }
                        }
                    }
                    Ok(_) => {
                        warnings.push(format!("v5 设备 {device_id} 快照字节数或哈希不匹配"));
                        peer_failed = true;
                    }
                    Err(error) if error.status == Some(404) => {
                        warnings.push(format!("v5 设备 {device_id} 快照文件缺失"));
                        peer_failed = true;
                    }
                    Err(error) => return Err(error),
                },
                Err(err) => {
                    warnings.push(err.message);
                    peer_failed = true;
                }
            }
        }
        if peer_failed {
            continue;
        }

        for segment in &plan.download_segments {
            let Ok(path) = resolve_v5_ref_path(root, &segment.path) else {
                peer_failed = true;
                break;
            };
            match dav.get(&path, MAX_V5_SEGMENT_BYTES + 1).await {
                Ok((bytes, _)) if bytes.len() as u64 == segment.byte_size && sha256_hex(&bytes) == segment.sha256 => {
                    match String::from_utf8(bytes)
                        .map_err(|e| DavError::new(e.to_string()))
                        .and_then(|text| parse_segment_v5(&text, device_id, segment.first_seq, segment.last_seq))
                    {
                        Ok(rows) => device_rows.extend(rows),
                        Err(err) => {
                            warnings.push(format!("v5 设备 {device_id} 分段校验失败：{}", err.message));
                            peer_failed = true;
                            break;
                        }
                    }
                }
                Ok(_) => {
                    warnings.push(format!("v5 设备 {device_id} 分段字节数或哈希不匹配"));
                    peer_failed = true;
                    break;
                }
                Err(error) if error.status == Some(404) => {
                    warnings.push(format!("v5 设备 {device_id} 分段缺失：{}", segment.path));
                    peer_failed = true;
                    break;
                }
                Err(error) => return Err(error),
            }
        }
        if peer_failed {
            continue;
        }

        for row in device_rows {
            if row.seq > plan.effective_known_seq {
                entries.push(segment_entry_to_v4_entry(&row));
            }
        }
    }

    Ok((entries, v5_devices, reset_devices, warnings))
}

#[cfg(test)]
mod tests {
    use super::*;

    const TEST_DEV: &str = "11111111-2222-4333-8444-555555555555";

    fn sample_v4_entry(seq: u64, kind: &str, id: &str, op: &str, ver: u64, title: &str, hash: Option<&str>) -> Entry {
        let mut obj = serde_json::json!({
            "seq": seq,
            "ts": "2026-12-06T00:00:00.000Z",
            "op": op,
            "type": kind,
            "id": id,
            "ver": ver,
            "payload": { "title": title }
        })
        .as_object()
        .unwrap()
        .clone();
        if let Some(h) = hash {
            obj.insert("hash".into(), Value::String(h.into()));
        }
        obj
    }

    #[test]
    fn builds_segments_compacts_gzip_snapshot_and_verifies_migration_parity() {
        let obj_hash = "97523230b218b0c85f4d1fed0469d11889a0d38741aceeceebf5f9d850f84fdb";
        let v4_rows = vec![
            sample_v4_entry(1, "page", "p-1", "upsert", 0, "初稿", None),
            sample_v4_entry(2, "document", "p-1", "upsert", 0, "正文", Some(obj_hash)),
            sample_v4_entry(3, "page", "p-1", "upsert", 1, "二稿", None),
            sample_v4_entry(4, "page", "p-del", "delete", 2, "", None),
            sample_v4_entry(5, "revision", "rev-1", "upsert", 0, "历史快照", None),
        ];

        let mut heads = HashMap::new();
        let (seg_entries, jsonl, seg_ref) =
            build_segment_from_v4_entries_v5(TEST_DEV, 1, &v4_rows, &mut heads)
                .unwrap()
                .unwrap();

        assert_eq!(seg_ref.first_seq, 1);
        assert_eq!(seg_ref.last_seq, 5);
        assert_eq!(seg_entries[2].parent.as_ref().unwrap().seq, 1);
        assert_eq!(
            seg_entries[2].parent.as_ref().unwrap().entry_hash,
            seg_entries[0].entry_hash
        );

        // Round-trip segment parse & v4 conversion
        let parsed = parse_segment_v5(&jsonl, TEST_DEV, 1, 5).unwrap();
        assert_eq!(parsed.len(), 5);
        let converted = segment_entry_to_v4_entry(&parsed[2]);
        assert_eq!(converted["ver"], 1);
        assert_eq!(converted["payload"]["title"], "二稿");
        assert!(converted["payload"].get("$v4Ver").is_none());

        // Compact into `.jsonl.gz` snapshot and verify round-trip decompression
        let (snap_ref, gz_bytes) = compact_v5_entries_to_snapshot(TEST_DEV, 1, parsed.clone())
            .unwrap()
            .unwrap();
        assert_eq!(snap_ref.last_seq, 5);
        assert_eq!(snap_ref.byte_size, gz_bytes.len() as u64);
        let decompressed = decode_snapshot_gzip_v5(&gz_bytes).unwrap();
        let snap_entries = parse_segment_v5(&decompressed, TEST_DEV, 1, 5).unwrap();
        // `p-1` seq 1 superseded by seq 3 -> 4 entries remain (document p-1, page p-1@3, delete p-del@4, rev-1@5)
        assert_eq!(snap_entries.len(), 4);

        // Verify §11 migration audit parity between compacted v4 and compacted v5
        let compacted_v4 = crate::webdav::compact_journal(v4_rows).entries;
        let report = verify_v4_to_v5_migration_baseline(
            &HashMap::from([(TEST_DEV.to_string(), compacted_v4)]),
            &HashMap::from([(TEST_DEV.to_string(), snap_entries)]),
        );
        assert!(report.ok, "mismatches: {:?}", report.mismatches);
        assert_eq!(report.state_entity_count, 2);
        assert_eq!(report.tombstone_count, 1);
        assert_eq!(report.revision_count, 1);
        assert_eq!(report.object_count, 1);
        assert_eq!(report.v4_fingerprint, report.v5_baseline_sha256);
    }

    #[test]
    fn rollout_modes_and_protocol_manifest_validation_behave_deterministically() {
        assert_eq!(V5RolloutMode::from_opt(None), V5RolloutMode::Off);
        assert_eq!(V5RolloutMode::from_opt(Some("read-only")), V5RolloutMode::ReadOnly);
        assert_eq!(V5RolloutMode::from_opt(Some("dual-write")), V5RolloutMode::DualWrite);
        assert!(!V5RolloutMode::Off.reads_v5());
        assert!(V5RolloutMode::ReadOnly.reads_v5());
        assert!(!V5RolloutMode::ReadOnly.supports_v5_write());
        assert!(V5RolloutMode::DualWrite.supports_v5_write());

        let valid = r#"{"readProtocol":5,"writeProtocol":5,"migrationId":"m1","updatedAt":"2026-12-06T00:00:00.000Z"}"#;
        let manifest = parse_protocol_manifest_v5(valid).unwrap();
        assert!(!can_client_write_repository_v5(&manifest, false));
        assert!(can_client_write_repository_v5(&manifest, true));
        assert!(parse_protocol_manifest_v5(r#"{"readProtocol":9,"writeProtocol":5,"updatedAt":"t"}"#).is_err());
    }
}
