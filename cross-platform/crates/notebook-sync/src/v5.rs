//! WebDAV v5 segmented causal sync protocol core (`docs/JIANGUOYUN_SYNC_V5.md`).
//!
//! Implements the frozen v5 layout helpers, `head.json` parser, canonical
//! `entryHash` computation, incremental snapshot/segment pull planner, snapshot
//! compaction thresholds and causal parent conflict classification. Kept 100%
//! host-independent and byte-compatible with `@notebook/sync-contract`.

use std::collections::HashSet;
use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::webdav::{sha256_hex, DavError, DavResult};

pub const WEBDAV_V5_SCHEMA_VERSION: u64 = 5;
pub const MAX_V5_HEAD_BYTES: usize = 128 * 1024;
pub const SNAPSHOT_SEGMENT_COUNT_THRESHOLD: usize = 64;
pub const SNAPSHOT_SEGMENT_BYTES_THRESHOLD: u64 = 8 * 1024 * 1024;
pub const SAFE_V5_DEVICE_COUNT_LIMIT: usize = 64;

static UUID_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$").unwrap()
});
static HEX64_LOWER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9a-f]{64}$").unwrap());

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

/// Deterministic key-sorted JSON serialization matching `canonicalJsonV5` in TS.
pub fn canonical_json_v5(value: &Value) -> String {
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {
            serde_json::to_string(value).unwrap_or_else(|_| "null".to_string())
        }
        Value::Array(items) => {
            let parts: Vec<String> = items.iter().map(canonical_json_v5).collect();
            format!("[{}]", parts.join(","))
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let parts: Vec<String> = keys
                .into_iter()
                .map(|key| {
                    let key_json = serde_json::to_string(key).unwrap();
                    format!("{key_json}:{}", canonical_json_v5(&map[key]))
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
    let parent_value = match parent {
        Some(parent) => serde_json::json!({
            "deviceId": parent.device_id,
            "entryHash": parent.entry_hash,
            "segment": parent.segment,
            "seq": parent.seq,
        }),
        None => Value::Null,
    };
    let normalized = serde_json::json!({
        "deviceId": device_id,
        "id": id,
        "objectHash": object_hash,
        "op": op,
        "operationId": operation_id,
        "parent": parent_value,
        "payload": payload,
        "type": entity_type,
    });
    sha256_hex(canonical_json_v5(&normalized).as_bytes())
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
        let expected_hash = compute_entry_hash_v5(
            &entry.operation_id,
            &entry.device_id,
            &entry.entity_type,
            &entry.id,
            &entry.op,
            entry.parent.as_ref(),
            &entry.payload,
            entry.object_hash.as_deref(),
        );
        if entry.entry_hash != expected_hash {
            return Err(DavError::new("v5 分段记录 entryHash 校验不匹配"));
        }
        entries.push(entry);
    }
    if entries.is_empty() {
        return Err(DavError::new("v5 分段文件不能为空"));
    }
    Ok(entries)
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
