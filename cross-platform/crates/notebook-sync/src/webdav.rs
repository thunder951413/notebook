//! WebDAV transport for the v4 append-only journal repository (e.g. 坚果云).
//!
//! A faithful port of `apps/desktop/src/main/webdav.ts`; the protocol must stay
//! byte-compatible with the Electron and Android clients.
//!
//! Repository layout under `remotePath`:
//!   journal/<deviceID>.jsonl       per-device append-only change log
//!   journal/<deviceID>.head.json   commit marker written after the journal
//!   objects/<xx>/<sha256>          content-addressed note/attachment bytes
//!
//! Each device only ever writes its own journal file (single writer), so the
//! read-modify-write append below is race-free across devices.

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::hash::{BuildHasher, Hasher};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use base64::Engine;
use percent_encoding::{percent_decode_str, utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use regex::Regex;
use reqwest::{Method, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

pub type Entry = Map<String, Value>;

const MAX_LOG_BYTES: usize = 100 * 1024 * 1024;
const MAX_OBJECT_BYTES: usize = 100 * 1024 * 1024;
const MAX_ENTRIES: usize = 100_000;
const MAX_HEAD_BYTES: usize = 64 * 1024;
const MAX_REVISION_ENTRIES: usize = 256;
const MAX_REVISION_BYTES: usize = 2 * 1024 * 1024;

static DEVICE_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^[0-9a-f-]{36}$").unwrap());
static HASH: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9a-f]{64}$").unwrap());
static HEX64: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^[0-9a-f]{64}$").unwrap());

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Connection {
    pub base_url: String,
    pub username: String,
    pub app_password: String,
    pub remote_path: String,
    #[serde(default)]
    #[allow(dead_code)]
    pub sync_password: Option<String>,
    #[serde(default)]
    pub v5_mode: Option<String>,
}

/// Error carrying the HTTP status when there is one, so callers can tell a
/// missing file (404) apart from an authentication or server failure.
#[derive(Debug, Clone)]
pub struct DavError {
    pub status: Option<u16>,
    pub message: String,
}

impl DavError {
    pub fn new(message: impl Into<String>) -> Self {
        Self { status: None, message: message.into() }
    }
    fn http(status: StatusCode) -> Self {
        Self {
            status: Some(status.as_u16()),
            message: format!("Invalid response: {} {}", status.as_u16(), status.canonical_reason().unwrap_or("")).trim_end().to_string(),
        }
    }
    fn is(&self, code: u16) -> bool {
        self.status == Some(code)
    }
}

impl fmt::Display for DavError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for DavError {}

/// Wording matched by the renderer's `describeSyncError` ("network", "超时").
fn describe_reqwest(detail: &str, timeout: bool) -> String {
    if timeout {
        format!("网络请求超时（network timeout）：{detail}")
    } else {
        format!("网络请求失败（network）：{detail}")
    }
}

pub type DavResult<T> = Result<T, DavError>;

/// Full cause chain of a reqwest error without the request URL.
pub fn reqwest_error_text(error: &reqwest::Error) -> String {
    let mut parts = vec![error.to_string()];
    let mut source = std::error::Error::source(error);
    while let Some(cause) = source {
        let text = cause.to_string();
        if !parts.iter().any(|part| part.contains(&text)) {
            parts.push(text);
        }
        source = cause.source();
    }
    parts.join(": ")
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TestResult {
    pub ok: bool,
    pub remote_path_exists: bool,
    pub latency_ms: u64,
    pub message: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PullResult {
    pub entries: Vec<Entry>,
    pub fingerprint: String,
    pub devices: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub reset_devices: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
    /// Devices whose journal could not be trusted. Other devices are unaffected.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub blocked: Vec<BlockedDevice>,
}

/// Why a peer's journal cannot be read as a whole (fixture: `pull-isolation.json`).
/// The codes are part of the cross-platform contract; messages are local.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BlockCode {
    JournalCorrupt,
    HeadCorrupt,
    JournalTruncated,
    JournalMissing,
    JournalTooLarge,
}

impl BlockCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::JournalCorrupt => "journal-corrupt",
            Self::HeadCorrupt => "head-corrupt",
            Self::JournalTruncated => "journal-truncated",
            Self::JournalMissing => "journal-missing",
            Self::JournalTooLarge => "journal-too-large",
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockedDevice {
    pub device_id: String,
    pub code: String,
    pub message: String,
    pub known_seq: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head_last_seq: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub journal_last_seq: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PushResult {
    pub first_seq: u64,
    pub count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct JournalHead {
    pub version: u64,
    pub device_id: String,
    pub last_seq: u64,
    pub journal_bytes: u64,
    pub journal_sha256: String,
    pub updated_at: String,
    pub state_entries: u64,
    pub history_entries: u64,
}

// ---------------------------------------------------------------------------
// Small helpers

pub fn sha256_hex(data: &[u8]) -> String {
    hex::encode(Sha256::digest(data))
}

pub fn entry_seq(entry: &Entry) -> u64 {
    match entry.get("seq") {
        Some(value) => value.as_u64().or_else(|| value.as_f64().filter(|v| *v >= 0.0).map(|v| v as u64)).unwrap_or(0),
        None => 0,
    }
}

fn text_field(entry: &Entry, key: &str) -> String {
    match entry.get(key) {
        Some(Value::String(value)) => value.clone(),
        Some(Value::Null) | None => "undefined".to_string(),
        Some(other) => other.to_string(),
    }
}

/// Bounded, short-lived caches; credentials are part of the opaque namespace.
pub(crate) struct SyncCache<T: Clone> {
    values: HashMap<String, (T, Instant, u64)>,
    limit: usize,
    counter: u64,
}

impl<T: Clone> SyncCache<T> {
    pub(crate) fn new(limit: usize) -> Self {
        Self { values: HashMap::new(), limit, counter: 0 }
    }
    pub(crate) fn get(&mut self, key: &str) -> Option<T> {
        let (value, expires, _) = self.values.get(key)?.clone();
        if expires <= Instant::now() {
            self.values.remove(key);
            return None;
        }
        self.counter += 1;
        self.values.insert(key.to_string(), (value.clone(), expires, self.counter));
        Some(value)
    }
    pub(crate) fn set(&mut self, key: String, value: T) {
        self.counter += 1;
        self.values.insert(key, (value, Instant::now() + Duration::from_secs(300), self.counter));
        if self.values.len() > self.limit {
            if let Some(oldest) = self.values.iter().min_by_key(|(_, (_, _, order))| *order).map(|(key, _)| key.clone()) {
                self.values.remove(&oldest);
            }
        }
    }
    fn invalidate(&mut self, prefix: &str) {
        self.values.retain(|key, _| !key.starts_with(prefix));
    }
}

static DIRECTORIES: LazyLock<Mutex<SyncCache<bool>>> = LazyLock::new(|| Mutex::new(SyncCache::new(1024)));
static HEADS: LazyLock<Mutex<SyncCache<(String, JournalHead)>>> = LazyLock::new(|| Mutex::new(SyncCache::new(256)));
static APPEND_LOCKS: LazyLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

/// Per-`(base_url, remote_path, device_id)` async mutex serializing in-process
/// read-modify-write journal pushes and rebuilds.
fn append_lock_for(base_url: &str, root: &str, device: &str) -> Arc<tokio::sync::Mutex<()>> {
    let normalized_base = validated_base_url(base_url)
        .map(|url| url.as_str().trim_end_matches('/').to_string())
        .unwrap_or_else(|_| base_url.trim().trim_end_matches('/').to_string());
    let key = format!("{normalized_base}|{root}|{}", device.to_ascii_lowercase());
    let mut locks = APPEND_LOCKS.lock().unwrap();
    if locks.len() > 256 {
        locks.retain(|_, lock| Arc::strong_count(lock) > 1);
    }
    locks.entry(key).or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))).clone()
}

fn invalidate_all(namespace: &str) {
    DIRECTORIES.lock().unwrap().invalidate(namespace);
    HEADS.lock().unwrap().invalidate(namespace);
}

/// Repository path relative to the WebDAV root (fixture: `remote-path.json`).
/// Empty and `.` segments are dropped; `..`, absolute paths and control
/// characters are rejected outright rather than resolved.
pub fn safe_remote_path(value: &str) -> DavResult<String> {
    let unsafe_path = || DavError::new(format!("远端同步目录不安全：{value}"));
    let normalized = value.trim().replace('\\', "/");
    if normalized.starts_with('/') || normalized.chars().any(char::is_control) {
        return Err(unsafe_path());
    }
    let mut parts: Vec<&str> = Vec::new();
    for segment in normalized.split('/') {
        match segment {
            "" | "." => continue,
            ".." => return Err(unsafe_path()),
            other => parts.push(other),
        }
    }
    if parts.is_empty() {
        return Err(unsafe_path());
    }
    Ok(parts.join("/"))
}

pub fn validated_base_url(value: &str) -> DavResult<url::Url> {
    let base = url::Url::parse(value.trim()).map_err(|_| DavError::new("WebDAV 服务器地址不正确"))?;
    if !base.username().is_empty() || base.password().is_some() {
        return Err(DavError::new("WebDAV 服务器地址不能包含用户名或密码"));
    }
    if base.query().is_some() || base.fragment().is_some() {
        return Err(DavError::new("WebDAV 服务器地址不能包含查询参数或锚点"));
    }
    let host = base.host_str().unwrap_or("").to_ascii_lowercase();
    if host.is_empty() {
        return Err(DavError::new("WebDAV 服务器地址缺少主机名"));
    }
    if host == "metadata.google.internal" || host.ends_with(".metadata.google.internal") {
        return Err(DavError::new("不允许连接到该主机地址"));
    }
    if let Ok(ip) = host.trim_matches(|c| c == '[' || c == ']').parse::<std::net::IpAddr>() {
        let is_link_local = match ip {
            std::net::IpAddr::V4(v4) => v4.is_link_local() || v4.is_unspecified(),
            std::net::IpAddr::V6(v6) => (v6.segments()[0] & 0xffc0) == 0xfe80 || v6.is_unspecified(),
        };
        if is_link_local {
            return Err(DavError::new("不允许连接到链路本地或保留地址"));
        }
    }
    if base.scheme() == "https" {
        return Ok(base);
    }
    // HTTP is only useful for a local development/test endpoint. Requiring TLS
    // everywhere else keeps the app password and journal off clear-text links.
    if base.scheme() == "http" && matches!(host.as_str(), "localhost" | "127.0.0.1" | "::1" | "[::1]") {
        return Ok(base);
    }
    Err(DavError::new("WebDAV 服务器必须使用 HTTPS；仅 localhost 可使用 HTTP"))
}

pub(crate) fn cache_namespace(connection: &Connection) -> String {
    let root = safe_remote_path(&connection.remote_path).unwrap_or_default();
    let key = serde_json::to_string(&[connection.base_url.trim(), connection.username.trim(), connection.app_password.as_str(), root.as_str()]).unwrap_or_default();
    format!("{}:", sha256_hex(key.as_bytes()))
}

/// The webdav npm client strips quotes from ETags. Weak validators must never
/// authorize reuse of a commit marker whose content may have changed.
fn strong_etag(value: Option<&str>) -> Option<String> {
    let value = value?.trim();
    if value.is_empty() || value.get(..2).is_some_and(|prefix| prefix.eq_ignore_ascii_case("w/")) {
        return None;
    }
    Some(value.replace('"', ""))
}

const SEGMENT: &AsciiSet = &NON_ALPHANUMERIC.remove(b'-').remove(b'_').remove(b'.').remove(b'~');

pub fn journal_path(root: &str, device: &str) -> String {
    format!("{root}/journal/{device}.jsonl")
}
pub fn journal_head_path(root: &str, device: &str) -> String {
    format!("{root}/journal/{device}.head.json")
}
pub fn object_path(root: &str, hash: &str) -> String {
    format!("{root}/objects/{}/{hash}", &hash[..2])
}
fn dirname(path: &str) -> &str {
    path.rsplit_once('/').map(|(head, _)| head).unwrap_or("")
}

// ---------------------------------------------------------------------------
// Request accounting: 坚果云 limits requests per 30 minutes across devices,
// so the renderer keeps automatic syncs inside this device's share.

const REQUEST_WINDOW: Duration = Duration::from_secs(30 * 60);
static REQUEST_TIMES: LazyLock<Mutex<std::collections::VecDeque<Instant>>> = LazyLock::new(|| Mutex::new(std::collections::VecDeque::new()));

fn record_request() {
    let now = Instant::now();
    let mut times = REQUEST_TIMES.lock().unwrap();
    times.push_back(now);
    while times.front().is_some_and(|first| now.duration_since(*first) > REQUEST_WINDOW) {
        times.pop_front();
    }
}

/// WebDAV requests sent in the last 30 minutes.
pub fn recent_request_count() -> usize {
    let now = Instant::now();
    REQUEST_TIMES.lock().unwrap().iter().filter(|time| now.duration_since(**time) <= REQUEST_WINDOW).count()
}

// ---------------------------------------------------------------------------
// Minimal WebDAV client

const RETRY_DELAYS_MS: [u64; 3] = [2_000, 6_000, 15_000];

fn retry_delay_ms(attempt: usize, retry_after_secs: Option<u64>, jitter_seed: u64) -> u64 {
    let jitter_ms = jitter_seed % 400;
    match retry_after_secs {
        Some(secs) => (secs.clamp(1, 60) * 1_000 + jitter_ms).min(60_000),
        None => RETRY_DELAYS_MS[attempt.min(RETRY_DELAYS_MS.len() - 1)] + jitter_ms,
    }
}

pub struct DavItem {
    pub name: String,
    pub etag: Option<String>,
    /// `getcontentlength`, when the server reports it.
    pub size: Option<u64>,
}

pub struct Dav {
    http: reqwest::Client,
    base: String,
    authorization: String,
}

impl Dav {
    pub fn new(http: &reqwest::Client, connection: &Connection) -> DavResult<Self> {
        let base = validated_base_url(&connection.base_url)?;
        if connection.username.trim().is_empty() {
            return Err(DavError::new("请填写 WebDAV 用户名"));
        }
        if connection.app_password.is_empty() {
            return Err(DavError::new("请填写 WebDAV 应用密码"));
        }
        safe_remote_path(&connection.remote_path)?;
        let credentials = format!("{}:{}", connection.username.trim(), connection.app_password);
        Ok(Self {
            http: http.clone(),
            base: base.as_str().trim_end_matches('/').to_string(),
            authorization: format!("Basic {}", base64::engine::general_purpose::STANDARD.encode(credentials)),
        })
    }

    fn url(&self, path: &str, collection: bool) -> String {
        let encoded: Vec<String> = path.split('/').filter(|s| !s.is_empty()).map(|s| utf8_percent_encode(s, SEGMENT).to_string()).collect();
        format!("{}/{}{}", self.base, encoded.join("/"), if collection { "/" } else { "" })
    }

    /// Sends one request. 坚果云 answers 503 (and some servers 429) when the
    /// account's request quota is momentarily exhausted; those are retried a
    /// few times with jittered backoff, honouring Retry-After (clamped to 1..=60s),
    /// so one throttled object does not fail the whole sync.
    async fn send(&self, method: Method, url: String, depth: Option<&str>, body: Option<Vec<u8>>, content_type: Option<&str>) -> DavResult<reqwest::Response> {
        let mut attempt = 0;
        loop {
            let response = self.send_once(method.clone(), url.clone(), depth, body.clone(), content_type).await?;
            let status = response.status().as_u16();
            if !(status == 429 || status == 503) || attempt >= RETRY_DELAYS_MS.len() {
                return Ok(response);
            }
            let retry_after = response
                .headers()
                .get(reqwest::header::RETRY_AFTER)
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.trim().parse::<u64>().ok());
            let jitter_seed = std::collections::hash_map::RandomState::new().build_hasher().finish();
            let wait_ms = retry_delay_ms(attempt, retry_after, jitter_seed);
            attempt += 1;
            tokio::time::sleep(Duration::from_millis(wait_ms)).await;
        }
    }

    async fn send_once(&self, method: Method, url: String, depth: Option<&str>, body: Option<Vec<u8>>, content_type: Option<&str>) -> DavResult<reqwest::Response> {
        record_request();
        let mut request = self
            .http
            .request(method, url)
            .header(reqwest::header::AUTHORIZATION, &self.authorization)
            .header(reqwest::header::CACHE_CONTROL, "no-cache");
        if let Some(depth) = depth {
            request = request.header("Depth", depth);
        }
        if let Some(content_type) = content_type {
            request = request.header(reqwest::header::CONTENT_TYPE, content_type);
        }
        if let Some(body) = body {
            request = request.body(body);
        }
        request.send().await.map_err(|error| {
            let timeout = error.is_timeout();
            DavError::new(describe_reqwest(&reqwest_error_text(&error.without_url()), timeout))
        })
    }

    pub async fn mkcol(&self, path: &str) -> DavResult<()> {
        let response = self.send(Method::from_bytes(b"MKCOL").unwrap(), self.url(path, false), None, None, None).await?;
        if response.status().is_success() {
            return Ok(());
        }
        Err(DavError::http(response.status()))
    }

    pub async fn put(&self, path: &str, data: Vec<u8>) -> DavResult<()> {
        let response = self.send(Method::PUT, self.url(path, false), None, Some(data), Some("application/octet-stream")).await?;
        if response.status().is_success() {
            return Ok(());
        }
        Err(DavError::http(response.status()))
    }

    /// DELETE; a resource that is already gone counts as deleted.
    pub async fn delete(&self, path: &str) -> DavResult<()> {
        let response = self.send(Method::DELETE, self.url(path, false), None, None, None).await?;
        if response.status().is_success() || response.status().as_u16() == 404 {
            return Ok(());
        }
        Err(DavError::http(response.status()))
    }

    /// GET returning the body and the response ETag.
    pub async fn get(&self, path: &str, limit: usize) -> DavResult<(Vec<u8>, Option<String>)> {
        let mut response = self.send(Method::GET, self.url(path, false), None, None, None).await?;
        if !response.status().is_success() {
            return Err(DavError::http(response.status()));
        }
        if response.content_length().is_some_and(|length| length as usize > limit) {
            return Err(DavError::new("远端文件超过大小上限"));
        }
        let etag = response.headers().get(reqwest::header::ETAG).and_then(|value| value.to_str().ok()).map(str::to_string);
        let mut bytes = Vec::with_capacity(response.content_length().map(|n| (n as usize).min(limit)).unwrap_or(0));
        while let Some(chunk) = response.chunk().await.map_err(|error| DavError::new(describe_reqwest(&reqwest_error_text(&error.without_url()), false)))? {
            if bytes.len().saturating_add(chunk.len()) > limit {
                return Err(DavError::new("远端文件超过大小上限"));
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok((bytes, etag))
    }

    pub async fn get_text(&self, path: &str, limit: usize) -> DavResult<(String, Option<String>)> {
        let (bytes, etag) = self.get(path, limit).await?;
        Ok((String::from_utf8_lossy(&bytes).into_owned(), etag))
    }

    pub async fn exists(&self, path: &str) -> DavResult<bool> {
        let response = self.send(Method::from_bytes(b"PROPFIND").unwrap(), self.url(path, false), Some("0"), Some(PROPFIND_BODY.as_bytes().to_vec()), Some("application/xml; charset=utf-8")).await?;
        match response.status().as_u16() {
            200 | 207 => Ok(true),
            404 => Ok(false),
            _ => Err(DavError::http(response.status())),
        }
    }

    pub async fn list(&self, path: &str) -> DavResult<Vec<DavItem>> {
        const MAX_LIST_BYTES: usize = 16 * 1024 * 1024;
        let mut response = self.send(Method::from_bytes(b"PROPFIND").unwrap(), self.url(path, true), Some("1"), Some(PROPFIND_BODY.as_bytes().to_vec()), Some("application/xml; charset=utf-8")).await?;
        if !response.status().is_success() {
            return Err(DavError::http(response.status()));
        }
        if response.content_length().is_some_and(|length| length as usize > MAX_LIST_BYTES) {
            return Err(DavError::new("WebDAV 目录响应超过大小上限"));
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|error| DavError::new(describe_reqwest(&reqwest_error_text(&error.without_url()), false)))? {
            if bytes.len().saturating_add(chunk.len()) > MAX_LIST_BYTES {
                return Err(DavError::new("WebDAV 目录响应超过大小上限"));
            }
            bytes.extend_from_slice(&chunk);
        }
        let text = String::from_utf8_lossy(&bytes);
        parse_multistatus(&text)
    }
}

const PROPFIND_BODY: &str = r#"<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getetag/><d:getcontentlength/><d:getlastmodified/></d:prop></d:propfind>"#;

fn parse_multistatus(text: &str) -> DavResult<Vec<DavItem>> {
    let document = roxmltree::Document::parse(text).map_err(|error| DavError::new(format!("WebDAV 目录响应无法解析：{error}")))?;
    let mut items = Vec::new();
    for response in document.descendants().filter(|node| node.is_element() && node.tag_name().name() == "response") {
        let Some(href) = response.descendants().find(|node| node.is_element() && node.tag_name().name() == "href").and_then(|node| node.text()) else { continue };
        let decoded = percent_decode_str(href.trim()).decode_utf8_lossy().into_owned();
        let Some(name) = decoded.trim_end_matches('/').rsplit('/').next().map(str::to_string) else { continue };
        if name.is_empty() {
            continue;
        }
        let etag = response
            .descendants()
            .find(|node| node.is_element() && node.tag_name().name() == "getetag")
            .and_then(|node| node.text())
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let size = response
            .descendants()
            .find(|node| node.is_element() && node.tag_name().name() == "getcontentlength")
            .and_then(|node| node.text())
            .and_then(|value| value.trim().parse::<u64>().ok());
        items.push(DavItem { name, etag, size });
    }
    Ok(items)
}

async fn ensure_directory(dav: &Dav, path: &str, namespace: &str) -> DavResult<()> {
    // 坚果云 rejects nested MKCOL with 409 when the parent is missing, so every
    // segment is created from the root down. 201 and the usual already-exists
    // codes are both tolerated.
    let mut current = String::new();
    for segment in path.split('/').filter(|s| !s.is_empty()) {
        if current.is_empty() {
            current = segment.to_string();
        } else {
            current = format!("{current}/{segment}");
        }
        if !namespace.is_empty() && DIRECTORIES.lock().unwrap().get(&format!("{namespace}{current}")).is_some() {
            continue;
        }
        if let Err(error) = dav.mkcol(&current).await {
            // 409 is a missing parent, not evidence that this directory exists.
            if !(error.is(405) || error.is(301) || error.is(302)) {
                return Err(error);
            }
        }
        if !namespace.is_empty() {
            DIRECTORIES.lock().unwrap().set(format!("{namespace}{current}"), true);
        }
    }
    Ok(())
}

pub(crate) async fn put_with_directory(dav: &Dav, connection: &Connection, path: &str, data: Vec<u8>) -> DavResult<()> {
    let namespace = cache_namespace(connection);
    let first = match ensure_directory(dav, dirname(path), &namespace).await {
        Ok(()) => dav.put(path, data.clone()).await,
        Err(error) => Err(error),
    };
    match first {
        Ok(()) => Ok(()),
        Err(error) if error.is(404) || error.is(409) => {
            // A directory removed on another device invalidates cached provisioning.
            DIRECTORIES.lock().unwrap().invalidate(&namespace);
            ensure_directory(dav, dirname(path), &namespace).await?;
            dav.put(path, data).await
        }
        Err(error) => Err(error),
    }
}

// ---------------------------------------------------------------------------
// Journal format

/// Parse a journal file body into entries, tolerating blank lines and CRLF
/// (fixture: `journal-parse.json`). Every record must carry a non-negative
/// integer `seq`, `op` upsert|delete, non-empty `type`/`id` and an object
/// `payload`; one malformed record rejects the whole journal.
pub fn parse_journal(text: &str, device: &str) -> DavResult<Vec<Entry>> {
    let mut entries = Vec::new();
    for (index, line) in text.split('\n').enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let invalid = |detail: &str| DavError::new(format!("远端日志 {device}.jsonl 第 {} 行格式不正确：{detail}", index + 1));
        let entry: Entry = serde_json::from_str(trimmed).map_err(|error| invalid(&error.to_string()))?;
        if !entry.get("seq").is_some_and(|value| value.as_u64().is_some_and(|seq| seq <= 9_007_199_254_740_991)) {
            return Err(invalid("seq"));
        }
        if !matches!(entry.get("op").and_then(Value::as_str), Some("upsert" | "delete")) {
            return Err(invalid("op"));
        }
        for key in ["type", "id"] {
            if !entry.get(key).and_then(Value::as_str).is_some_and(|value| !value.is_empty()) {
                return Err(invalid(key));
            }
        }
        if !entry.get("payload").is_some_and(Value::is_object) {
            return Err(invalid("payload"));
        }
        if entry.get("ver").is_some_and(|value| !value.is_null() && value.as_u64().is_none()) {
            return Err(invalid("ver"));
        }
        entries.push(entry);
    }
    Ok(entries)
}

pub struct Compacted {
    pub entries: Vec<Entry>,
    pub state_entries: usize,
    pub history_entries: usize,
}

/// Keep only the latest record per entity, preserving original seq values, so
/// other devices' per-device read cursors stay valid after the file shrinks.
pub fn compact_journal(entries: Vec<Entry>) -> Compacted {
    let mut state: HashMap<String, Entry> = HashMap::new();
    let mut revisions: HashMap<String, Entry> = HashMap::new();
    for entry in entries {
        let kind = text_field(&entry, "type");
        let key = format!("{kind}:{}", text_field(&entry, "id"));
        let target = if kind == "revision" { &mut revisions } else { &mut state };
        let replace = target.get(&key).map_or(true, |previous| entry_seq(&entry) > entry_seq(previous));
        if replace {
            target.insert(key, entry);
        }
    }
    let mut newest_revisions: Vec<Entry> = revisions.into_values().collect();
    newest_revisions.sort_by(|left, right| entry_seq(right).cmp(&entry_seq(left)));
    let mut history = Vec::new();
    let mut history_bytes = 0usize;
    for entry in newest_revisions {
        if history.len() >= MAX_REVISION_ENTRIES {
            break;
        }
        let serialized = serde_json::to_string(&entry).map(|text| text.len()).unwrap_or(0) + 1;
        if !history.is_empty() && history_bytes + serialized > MAX_REVISION_BYTES {
            break;
        }
        history_bytes += serialized;
        history.push(entry);
    }
    let state_entries = state.len();
    let history_entries = history.len();
    let mut all: Vec<Entry> = state.into_values().chain(history).collect();
    all.sort_by_key(entry_seq);
    Compacted { entries: all, state_entries, history_entries }
}

pub fn build_head(device: &str, body: &str, entries: &[Entry], state_entries: usize, history_entries: usize) -> JournalHead {
    JournalHead {
        version: 1,
        device_id: device.to_string(),
        last_seq: entries.iter().map(entry_seq).max().unwrap_or(0),
        journal_bytes: body.len() as u64,
        journal_sha256: sha256_hex(body.as_bytes()),
        updated_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        state_entries: state_entries as u64,
        history_entries: history_entries as u64,
    }
}

pub fn parse_head(text: &str, device: &str) -> DavResult<JournalHead> {
    if text.len() > MAX_HEAD_BYTES {
        return Err(DavError::new(format!("远端日志 {device}.head.json 超过 64 KiB 上限")));
    }
    let value: Value = serde_json::from_str(text).map_err(|_| DavError::new(format!("远端日志 {device}.head.json 格式不正确")))?;
    let invalid = || DavError::new(format!("远端日志 {device}.head.json 内容不正确"));
    let object = value.as_object().ok_or_else(invalid)?;
    let integer = |key: &str| object.get(key).and_then(Value::as_u64).filter(|value| *value <= 9_007_199_254_740_991);
    let text_value = |key: &str| object.get(key).and_then(Value::as_str).map(str::to_string);
    let head = JournalHead {
        version: integer("version").ok_or_else(invalid)?,
        device_id: text_value("deviceId").ok_or_else(invalid)?,
        last_seq: integer("lastSeq").ok_or_else(invalid)?,
        journal_bytes: integer("journalBytes").ok_or_else(invalid)?,
        journal_sha256: text_value("journalSha256").ok_or_else(invalid)?,
        updated_at: text_value("updatedAt").ok_or_else(invalid)?,
        state_entries: integer("stateEntries").ok_or_else(invalid)?,
        history_entries: integer("historyEntries").ok_or_else(invalid)?,
    };
    if head.version != 1 || head.device_id != device || head.journal_bytes as usize > MAX_LOG_BYTES || !HEX64.is_match(&head.journal_sha256) {
        return Err(invalid());
    }
    Ok(head)
}

/// What a reader exposes from one peer journal (fixture: `committed-view.json`).
#[derive(Debug, Clone, PartialEq)]
pub struct CommittedView {
    /// Cursor after a detected reset (0) or the unchanged cursor.
    pub known: u64,
    /// The journal moved behind the cursor; the caller must reset it.
    pub reset: bool,
    /// The commit marker does not describe these exact bytes.
    pub mismatch: bool,
    /// The journal ends before the marker's `lastSeq`: committed records are gone.
    pub truncated: bool,
    /// Sequence numbers to expose, in journal order.
    pub seqs: Vec<u64>,
}

/// Before downloading a journal: returns the effective cursor, whether it was
/// reset by the marker, and whether the journal must be fetched at all.
pub fn plan_journal_read(head: Option<&JournalHead>, known: u64) -> (u64, bool, bool) {
    match head {
        Some(head) if head.last_seq < known => (0, true, true),
        Some(head) => (known, false, known < head.last_seq),
        None => (known, false, true),
    }
}

/// Like [`plan_journal_read`], but a journal listed as shorter than the bytes the
/// marker committed is fetched even when the cursor is already at the marker:
/// it is either mid-compaction (marker not yet updated) or truncated, and only
/// its last sequence tells which (fixture: `pull-isolation.json`).
pub fn plan_journal_read_sized(head: Option<&JournalHead>, known: u64, listed_bytes: Option<u64>) -> (u64, bool, bool) {
    let (planned, reset, fetch) = plan_journal_read(head, known);
    let suspicious = !fetch && head.is_some_and(|head| listed_bytes.is_some_and(|size| size < head.journal_bytes));
    (planned, reset, fetch || suspicious)
}

/// What one fetched peer journal yields: the records to expose and, when the
/// journal cannot be fully trusted, why (fixture: `pull-isolation.json`).
#[derive(Debug, Clone, PartialEq)]
pub struct DeviceAssessment {
    pub known: u64,
    pub reset: bool,
    pub mismatch: bool,
    pub blocked: Option<BlockCode>,
    pub journal_last_seq: u64,
    /// Sequence numbers to expose, in journal order.
    pub seqs: Vec<u64>,
    /// The parsed journal (empty when it could not be read).
    pub journal: Vec<Entry>,
}

/// Judges a downloaded journal body against its (already parsed) marker. A
/// journal that fails to parse exposes nothing; a truncated one still exposes
/// its complete committed rows but is reported so nobody trusts the gap.
pub fn assess_journal(device: &str, text: Option<&str>, head: Option<&JournalHead>, known: u64) -> DeviceAssessment {
    let blocked_without_rows = |code: BlockCode| DeviceAssessment { known, reset: false, mismatch: false, blocked: Some(code), journal_last_seq: 0, seqs: Vec::new(), journal: Vec::new() };
    let Some(text) = text else {
        // Gone between the listing and the read: only a problem when the
        // marker committed records this reader has not seen yet.
        let unread = head.is_some_and(|head| head.last_seq > known);
        return DeviceAssessment { blocked: unread.then_some(BlockCode::JournalMissing), ..blocked_without_rows(BlockCode::JournalMissing) };
    };
    if text.len() > MAX_LOG_BYTES {
        return blocked_without_rows(BlockCode::JournalTooLarge);
    }
    let Ok(journal) = parse_journal(text, device) else {
        return blocked_without_rows(BlockCode::JournalCorrupt);
    };
    let journal_last_seq = journal.iter().map(entry_seq).max().unwrap_or(0);
    let view = committed_view(&journal, text, head, known);
    DeviceAssessment {
        known: view.known,
        reset: view.reset,
        mismatch: view.mismatch,
        blocked: view.truncated.then_some(BlockCode::JournalTruncated),
        journal_last_seq,
        seqs: view.seqs,
        journal,
    }
}

/// Selects the committed, unread records of a downloaded journal.
pub fn committed_view(journal: &[Entry], text: &str, head: Option<&JournalHead>, known: u64) -> CommittedView {
    let journal_last_seq = journal.iter().map(entry_seq).max().unwrap_or(0);
    let (mut known, mut reset) = (known, false);
    if head.is_none() && journal_last_seq < known {
        known = 0;
        reset = true;
    }
    let mismatch = head.is_some_and(|head| text.len() as u64 != head.journal_bytes || !sha256_hex(text.as_bytes()).eq_ignore_ascii_case(&head.journal_sha256));
    let truncated = head.is_some_and(|head| journal_last_seq < head.last_seq);
    let seqs = journal
        .iter()
        .map(entry_seq)
        .filter(|seq| *seq > known && head.is_none_or(|head| *seq <= head.last_seq))
        .collect();
    CommittedView { known, reset, mismatch, truncated, seqs }
}

/// Pulled records are applied per device (code point order), then by seq
/// (fixture: `pull-order.json`).
pub fn sort_pulled_entries(entries: &mut [Entry]) {
    entries.sort_by(|left, right| {
        let left_device = text_field(left, "deviceId");
        let right_device = text_field(right, "deviceId");
        left_device.cmp(&right_device).then_with(|| entry_seq(left).cmp(&entry_seq(right)))
    });
}

/// Child base names of a PROPFIND multistatus body (fixture: `propfind-listing.json`).
pub fn listing_names(text: &str) -> DavResult<Vec<String>> {
    Ok(parse_multistatus(text)?.into_iter().map(|item| item.name).collect())
}

// ---------------------------------------------------------------------------
// Operations

pub async fn test_connection(http: &reqwest::Client, connection: &Connection) -> TestResult {
    let started = Instant::now();
    let result: DavResult<bool> = async {
        let dav = Dav::new(http, connection)?;
        let root = safe_remote_path(&connection.remote_path)?;
        ensure_directory(&dav, &root, &cache_namespace(connection)).await?;
        dav.exists(&format!("{root}/journal")).await
    }
    .await;
    let latency_ms = started.elapsed().as_millis() as u64;
    match result {
        Ok(exists) => TestResult { ok: true, remote_path_exists: exists, latency_ms, message: String::new() },
        Err(error) => TestResult { ok: false, remote_path_exists: false, latency_ms, message: error.message },
    }
}

/// Pull all journal entries newer than the per-device sequence numbers the
/// client already consumed.
pub async fn pull_journals(http: &reqwest::Client, connection: &Connection, known_seqs: &HashMap<String, u64>) -> DavResult<PullResult> {
    let dav = Dav::new(http, connection)?;
    let root = safe_remote_path(&connection.remote_path)?;
    let namespace = cache_namespace(connection);
    let mut device_ids: Vec<String> = Vec::new();
    let mut devices_with_heads: HashSet<String> = HashSet::new();
    let mut head_etags: HashMap<String, String> = HashMap::new();
    let mut journal_sizes: HashMap<String, u64> = HashMap::new();
    match dav.list(&format!("{root}/journal")).await {
        Ok(items) => {
            for item in &items {
                if let Some(device) = item.name.strip_suffix(".jsonl") {
                    if DEVICE_ID.is_match(device) && !device_ids.iter().any(|known| known == device) {
                        device_ids.push(device.to_string());
                    }
                    if let Some(size) = item.size {
                        journal_sizes.insert(device.to_string(), size);
                    }
                }
                if let Some(device) = item.name.strip_suffix(".head.json") {
                    if DEVICE_ID.is_match(device) {
                        devices_with_heads.insert(device.to_string());
                    }
                    if let Some(etag) = strong_etag(item.etag.as_deref()) {
                        head_etags.insert(device.to_string(), etag);
                    }
                }
            }
        }
        // A missing journal directory means an empty repository. Authentication
        // and server failures must remain visible to the caller.
        Err(error) if error.is(404) => invalidate_all(&namespace),
        Err(error) => return Err(error),
    }

    let mut entries: Vec<Entry> = Vec::new();
    let mut reset_devices: Vec<String> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();
    let mut blocked: Vec<BlockedDevice> = Vec::new();
    // A commit marker without a journal: its committed records are unreachable.
    let mut orphan_heads: Vec<&String> = devices_with_heads.iter().filter(|device| !device_ids.contains(device)).collect();
    orphan_heads.sort();
    for device in orphan_heads {
        let known = known_seqs.get(device).copied().unwrap_or(0);
        blocked.push(BlockedDevice { device_id: device.clone(), code: BlockCode::JournalMissing.as_str().into(), message: format!("{device} 只有提交标记，缺少日志文件"), known_seq: known, head_last_seq: None, journal_last_seq: None });
    }
    // Only the failure of one device's *data* is isolated. Authentication,
    // server and network errors still fail the pull: they say nothing about
    // that device and hiding them would make every device look healthy.
    for device in &device_ids {
        let mut known = known_seqs.get(device).copied().unwrap_or(0);
        let mut head: Option<JournalHead> = None;
        let block = |code: BlockCode, message: String, known_seq: u64, head: Option<&JournalHead>, journal_last_seq: Option<u64>| BlockedDevice {
            device_id: device.clone(), code: code.as_str().into(), message, known_seq, head_last_seq: head.map(|head| head.last_seq), journal_last_seq,
        };
        if devices_with_heads.contains(device) {
            let key = format!("{namespace}{device}");
            let etag = head_etags.get(device).cloned();
            let cached = etag.as_ref().and_then(|_| HEADS.lock().unwrap().get(&key));
            match cached {
                Some((cached_etag, cached_head)) if Some(&cached_etag) == etag.as_ref() => head = Some(cached_head),
                _ => match dav.get_text(&journal_head_path(&root, device), MAX_HEAD_BYTES * 2).await {
                    Ok((text, response_etag)) => match parse_head(&text, device) {
                        Ok(parsed) => {
                            // Only bind the body to the listing validator if GET
                            // confirms it; a concurrent writer may have changed it.
                            if let Some(etag) = &etag {
                                if strong_etag(response_etag.as_deref()).as_ref() == Some(etag) {
                                    HEADS.lock().unwrap().set(key, (etag.clone(), parsed.clone()));
                                }
                            }
                            head = Some(parsed);
                        }
                        Err(error) => {
                            blocked.push(block(BlockCode::HeadCorrupt, error.message, known, None, None));
                            continue;
                        }
                    },
                    Err(error) if error.is(404) => {}
                    Err(error) => return Err(error),
                },
            }
        }
        // A marker behind our cursor means the journal was deleted and
        // recreated; skipping it would hide every new record, so re-read. The
        // marker is the commit point: never fetch the large journal merely to
        // confirm a sequence we already consumed, unless its listed size says
        // it is shorter than what the marker committed.
        let listed = journal_sizes.get(device).copied();
        let (planned_known, marker_reset, fetch) = plan_journal_read_sized(head.as_ref(), known, listed);
        if marker_reset {
            reset_devices.push(device.clone());
            warnings.push(format!("{device} 的远端序号从 {known} 回退到 {}，已重新读取", head.as_ref().map_or(0, |head| head.last_seq)));
        }
        known = planned_known;
        if !fetch {
            continue;
        }
        if listed.is_some_and(|size| size as usize > MAX_LOG_BYTES) {
            blocked.push(block(BlockCode::JournalTooLarge, format!("远端日志 {device}.jsonl 超过 100 MB 上限"), known, head.as_ref(), None));
            continue;
        }
        let text = match dav.get_text(&journal_path(&root, device), MAX_LOG_BYTES + 1).await {
            Ok((text, _)) => Some(text),
            Err(error) if error.is(404) => None,
            Err(error) => return Err(error),
        };
        let assessment = assess_journal(device, text.as_deref(), head.as_ref(), known);
        if assessment.reset {
            reset_devices.push(device.clone());
            warnings.push(format!("{device} 的远端日志序号从 {known} 回退到 {}，已重新读取", assessment.journal_last_seq));
        }
        if assessment.mismatch {
            // The journal PUT succeeded but its marker PUT did not. Every row
            // is still a complete record, so only the committed range is used.
            warnings.push(format!("{device} 的日志与提交标记不一致（日志序号 {}，标记 {}），仅读取已提交部分", assessment.journal_last_seq, head.as_ref().map_or(0, |head| head.last_seq)));
        }
        if let Some(code) = assessment.blocked {
            let message = match code {
                BlockCode::JournalCorrupt => format!("远端日志 {device}.jsonl 含有无法解析的记录"),
                BlockCode::JournalTruncated => format!("远端日志 {device}.jsonl 被截断（日志序号 {}，提交标记 {}）", assessment.journal_last_seq, head.as_ref().map_or(0, |head| head.last_seq)),
                BlockCode::JournalMissing => format!("远端日志 {device}.jsonl 不存在，但提交标记指向序号 {}", head.as_ref().map_or(0, |head| head.last_seq)),
                BlockCode::JournalTooLarge => format!("远端日志 {device}.jsonl 超过 100 MB 上限"),
                BlockCode::HeadCorrupt => String::new(),
            };
            blocked.push(block(code, message, known, head.as_ref(), (code == BlockCode::JournalTruncated).then_some(assessment.journal_last_seq)));
        }
        if assessment.seqs.is_empty() {
            continue;
        }
        let visible: HashSet<u64> = assessment.seqs.into_iter().collect();
        for mut entry in assessment.journal {
            if !visible.contains(&entry_seq(&entry)) {
                continue;
            }
            entry.insert("deviceId".to_string(), Value::String(device.clone()));
            entries.push(entry);
        }
    }
    let v5_mode = crate::v5::V5RolloutMode::from_opt(connection.v5_mode.as_deref());
    if v5_mode.reads_v5() {
        let mut v4_max_seqs: HashMap<String, u64> = HashMap::new();
        for device in &device_ids {
            let max_pulled = entries
                .iter()
                .filter(|e| text_field(e, "deviceId") == *device)
                .map(entry_seq)
                .max()
                .unwrap_or(0);
            let known = known_seqs.get(device).copied().unwrap_or(0);
            v4_max_seqs.insert(device.clone(), max_pulled.max(known));
        }
        let (v5_entries, v5_devices, v5_resets, v5_warnings) =
            crate::v5::pull_v5_peers(&dav, &root, known_seqs, &v4_max_seqs).await?;
        entries.extend(v5_entries);
        for dev in v5_devices {
            if !device_ids.contains(&dev) {
                device_ids.push(dev);
            }
        }
        for dev in v5_resets {
            if !reset_devices.contains(&dev) {
                reset_devices.push(dev);
            }
        }
        warnings.extend(v5_warnings);
    }
    sort_pulled_entries(&mut entries);
    Ok(PullResult {
        entries,
        fingerprint: format!("{}|{}|{}", connection.base_url.trim(), connection.username.trim(), root),
        devices: device_ids,
        reset_devices,
        warnings,
        blocked,
    })
}

pub async fn get_object(http: &reqwest::Client, connection: &Connection, hash: &str) -> DavResult<Vec<u8>> {
    if !HASH.is_match(hash) {
        return Err(DavError::new(format!("对象哈希格式不正确：{hash}")));
    }
    let dav = Dav::new(http, connection)?;
    let root = safe_remote_path(&connection.remote_path)?;
    let (bytes, _) = dav.get(&object_path(&root, hash), MAX_OBJECT_BYTES + 1).await?;
    if bytes.len() > MAX_OBJECT_BYTES {
        return Err(DavError::new("远端对象超过 100 MB 上限"));
    }
    if sha256_hex(&bytes) != hash {
        return Err(DavError::new(format!("远端对象 {hash} 的 SHA-256 校验失败")));
    }
    Ok(bytes)
}

pub async fn put_object(http: &reqwest::Client, connection: &Connection, hash: &str, data: Vec<u8>) -> DavResult<()> {
    if !HASH.is_match(hash) {
        return Err(DavError::new(format!("对象哈希格式不正确：{hash}")));
    }
    if data.len() > MAX_OBJECT_BYTES {
        return Err(DavError::new("对象超过 100 MB 上限"));
    }
    if sha256_hex(&data) != hash {
        return Err(DavError::new("本地对象 SHA-256 校验失败"));
    }
    let dav = Dav::new(http, connection)?;
    let root = safe_remote_path(&connection.remote_path)?;
    let target = object_path(&root, hash);
    // A content-addressed path alone cannot prove the remote bytes are intact.
    match dav.get(&target, MAX_OBJECT_BYTES + 1).await {
        Ok((existing, _)) if existing == data => return Ok(()),
        Ok(_) => (),
        Err(error) if error.is(404) => (),
        Err(error) => return Err(error),
    }
    put_with_directory(&dav, connection, &target, data).await?;
    Ok(())
}

/// Every writer, including a client with experimental features disabled,
/// must honor the remote protocol before publishing anything.
pub async fn enforce_write_gate(http: &reqwest::Client, connection: &Connection) -> DavResult<()> {
    let dav = Dav::new(http, connection)?;
    let root = safe_remote_path(&connection.remote_path)?;
    let mode = crate::v5::V5RolloutMode::from_opt(connection.v5_mode.as_deref());
    if let Some(manifest) = crate::v5::read_protocol_manifest_if_present(&dav, &root).await? {
        if !crate::v5::can_client_write_repository_v5(&manifest, mode.supports_v5_write()) {
            return Err(DavError::new("远端仓库已要求 WebDAV v5 写入（writeProtocol=5），暂停上传。请检查其他设备的同步版本。"));
        }
    }
    Ok(())
}

/// Append entries to this device's journal. WebDAV has no append primitive, so
/// the journal is fetched, extended locally and written back; this is safe
/// because only one device ever writes a given journal file.
pub async fn append_journal(http: &reqwest::Client, connection: &Connection, device: &str, new_entries: Vec<Entry>, min_seq: u64) -> DavResult<PushResult> {
    if !DEVICE_ID.is_match(device) {
        return Err(DavError::new(format!("设备 ID 不正确：{device}")));
    }
    let dav = Dav::new(http, connection)?;
    let root = safe_remote_path(&connection.remote_path)?;
    let v5_mode = crate::v5::V5RolloutMode::from_opt(connection.v5_mode.as_deref());
    let push_lock = append_lock_for(&connection.base_url, &root, device);
    let _push_guard = push_lock.lock().await;
    enforce_write_gate(http, connection).await?;
    let path = journal_path(&root, device);
    let existing = match dav.get_text(&path, MAX_LOG_BYTES + 1).await {
        Ok((text, _)) => {
            if text.len() > MAX_LOG_BYTES {
                return Err(DavError::new(format!("远端日志 {device}.jsonl 超过 100 MB 上限")));
            }
            parse_journal(&text, device)?
        }
        Err(error) if error.is(404) => Vec::new(),
        Err(error) => return Err(error),
    };
    // Sequence numbers must never move backwards, even when the remote journal
    // was deleted: other devices filter by their last consumed sequence.
    let first_seq = existing.iter().map(entry_seq).max().unwrap_or(0).max(min_seq) + 1;
    let count = new_entries.len();
    let mut journal = existing;
    let mut sequenced_new: Vec<Entry> = Vec::with_capacity(count);
    for (index, mut entry) in new_entries.into_iter().enumerate() {
        entry.remove("seq");
        entry.insert("seq".to_string(), Value::from(first_seq + index as u64));
        sequenced_new.push(entry.clone());
        journal.push(entry);
    }
    let compacted = compact_journal(journal);
    if compacted.entries.len() > MAX_ENTRIES {
        return Err(DavError::new("设备日志条目数超过 10 万，请先压缩日志"));
    }
    let mut body = String::new();
    for entry in &compacted.entries {
        body.push_str(&serde_json::to_string(entry).map_err(|error| DavError::new(error.to_string()))?);
        body.push('\n');
    }
    if body.len() > MAX_LOG_BYTES {
        return Err(DavError::new("设备日志压缩后超过 100 MB 上限"));
    }
    let head = build_head(device, &body, &compacted.entries, compacted.state_entries, compacted.history_entries);
    put_with_directory(&dav, connection, &path, body.into_bytes()).await?;
    // Commit only after the journal bytes are durable. A failed marker PUT keeps
    // readers on the previous committed view rather than exposing this write.
    dav.put(&journal_head_path(&root, device), serde_json::to_vec(&head).map_err(|error| DavError::new(error.to_string()))?).await?;
    if v5_mode == crate::v5::V5RolloutMode::DualWrite && !sequenced_new.is_empty() {
        crate::v5::publish_dual_write_segment_v5(&dav, connection, &root, device, &sequenced_new).await?;
    }
    Ok(PushResult { first_seq, count })
}

/// Where a damaged journal is kept when it is rebuilt (never matched by a
/// listing: it neither ends in `.jsonl` nor in `.head.json`).
pub fn corrupt_backup_path(path: &str, stamp_ms: u64) -> String {
    format!("{path}.corrupt-{stamp_ms}")
}

/// The highest sequence number a damaged own journal and its marker still
/// vouch for (fixture: `journal-rebuild.json`). A rebuilt journal must continue
/// above it: other devices have already consumed everything up to there. Both
/// inputs are read leniently, since they are exactly the files that failed to
/// parse; unreadable lines and an unreadable marker simply contribute nothing.
pub fn rebuild_floor(journal_text: Option<&str>, head_text: Option<&str>) -> u64 {
    let from_head = head_text
        .and_then(|text| serde_json::from_str::<Value>(text).ok())
        .and_then(|value| value.get("lastSeq").and_then(Value::as_u64))
        .unwrap_or(0);
    let from_rows = journal_text
        .map(|text| {
            text.split('\n')
                .filter_map(|line| serde_json::from_str::<Value>(line.trim()).ok())
                .filter_map(|value| value.get("seq").and_then(Value::as_u64))
                .max()
                .unwrap_or(0)
        })
        .unwrap_or(0);
    from_head.max(from_rows)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RebuildResult {
    /// Remote path of the kept copy of the damaged journal, if there was one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backup: Option<String>,
    /// Sequence numbers continue above this when the journal is written again.
    pub floor_seq: u64,
}

/// Repair for a device whose own journal can no longer be read or appended to:
/// keep the damaged files, remove them from the live layout and report the
/// sequence floor. The caller republishes the library; because numbering
/// continues above the floor, readers that already consumed the old rows keep
/// their cursors. Nothing is deleted unless its copy was stored first.
pub async fn rebuild_journal(http: &reqwest::Client, connection: &Connection, device: &str) -> DavResult<RebuildResult> {
    if !DEVICE_ID.is_match(device) {
        return Err(DavError::new(format!("设备 ID 不正确：{device}")));
    }
    let dav = Dav::new(http, connection)?;
    let root = safe_remote_path(&connection.remote_path)?;
    let push_lock = append_lock_for(&connection.base_url, &root, device);
    let _push_guard = push_lock.lock().await;
    enforce_write_gate(http, connection).await?;
    let (journal_path, head_path) = (journal_path(&root, device), journal_head_path(&root, device));
    let read = |result: DavResult<(Vec<u8>, Option<String>)>| match result {
        Ok((bytes, _)) => Ok(Some(bytes)),
        Err(error) if error.is(404) => Ok(None),
        Err(error) => Err(error),
    };
    let journal = read(dav.get(&journal_path, MAX_LOG_BYTES + 1).await)?;
    if journal.as_ref().is_some_and(|bytes| bytes.len() > MAX_LOG_BYTES) {
        return Err(DavError::new(format!("远端日志 {device}.jsonl 超过 100 MB 上限，无法先备份再重建")));
    }
    let head = read(dav.get(&head_path, MAX_HEAD_BYTES * 2).await)?;
    let floor_seq = rebuild_floor(journal.as_deref().map(String::from_utf8_lossy).as_deref(), head.as_deref().map(String::from_utf8_lossy).as_deref());
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_millis() as u64);
    let mut backup = None;
    if let Some(bytes) = journal {
        let target = corrupt_backup_path(&journal_path, stamp);
        put_with_directory(&dav, connection, &target, bytes).await?;
        backup = Some(target);
    }
    if let Some(bytes) = head {
        put_with_directory(&dav, connection, &corrupt_backup_path(&head_path, stamp), bytes).await?;
    }
    // Journal first: a marker without a journal is reported as missing, while a
    // journal without a marker would be read as a legacy one.
    dav.delete(&journal_path).await?;
    dav.delete(&head_path).await?;
    HEADS.lock().unwrap().invalidate(&format!("{}{device}", cache_namespace(connection)));
    Ok(RebuildResult { backup, floor_seq })
}

#[cfg(test)]
mod tests;
