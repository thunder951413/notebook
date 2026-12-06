//! Rust runner for the shared WebDAV v5 protocol fixtures in
//! `SyncContractFixtures/webdav-v5`.

use std::collections::HashSet;
use std::path::PathBuf;

use notebook_sync::v5::{
    self, DeviceHeadV5, ParentRefV5, ProtocolManifestV5, SegmentRefV5,
};
use serde_json::Value;

fn fixture(name: &str) -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../SyncContractFixtures/webdav-v5")
        .join(name);
    let text = std::fs::read_to_string(&path).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
    serde_json::from_str(&text).unwrap()
}

fn cases<'a>(value: &'a Value, key: &str) -> &'a Vec<Value> {
    value[key].as_array().unwrap_or_else(|| panic!("missing {key}"))
}

#[test]
fn layout_v5() {
    for case in cases(&fixture("layout-v5.json"), "cases") {
        let name = case["name"].as_str().unwrap();
        let root = case["root"].as_str().unwrap();
        let device = case["deviceId"].as_str().unwrap();
        let gen = case["generation"].as_u64().unwrap();
        let first_seq = case["firstSeq"].as_u64().unwrap();
        let last_seq = case["lastSeq"].as_u64().unwrap();
        let snap_seq = case["snapshotLastSeq"].as_u64().unwrap();
        let seg_hash = case["segmentSha256"].as_str().unwrap();
        let snap_hash = case["snapshotSha256"].as_str().unwrap();
        let obj_hash = case["objectSha256"].as_str().unwrap();
        let quarantine_file = case["quarantineFile"].as_str().unwrap();
        let expected = &case["expected"];

        assert_eq!(v5::protocol_manifest_path_v5(root), expected["protocolPath"].as_str().unwrap(), "{name}");
        assert_eq!(v5::device_head_path_v5(root, device), expected["headPath"].as_str().unwrap(), "{name}");
        assert_eq!(
            v5::segment_path_v5(root, device, gen, first_seq, last_seq, seg_hash),
            expected["segmentPath"].as_str().unwrap(),
            "{name}"
        );
        assert_eq!(
            v5::snapshot_path_v5(root, device, gen, snap_seq, snap_hash),
            expected["snapshotPath"].as_str().unwrap(),
            "{name}"
        );
        assert_eq!(v5::object_path_v5(root, obj_hash), expected["objectPath"].as_str().unwrap(), "{name}");
        assert_eq!(
            v5::quarantine_path_v5(root, quarantine_file),
            expected["quarantinePath"].as_str().unwrap(),
            "{name}"
        );
    }
}

#[test]
fn head_v5() {
    let data = fixture("head-v5.json");
    let device = data["deviceId"].as_str().unwrap();
    for case in cases(&data, "cases") {
        let name = case["name"].as_str().unwrap();
        let result = v5::parse_device_head_v5(case["text"].as_str().unwrap(), device);
        if !case["ok"].as_bool().unwrap() {
            assert!(result.is_err(), "{name} should be rejected");
            continue;
        }
        let head = result.unwrap_or_else(|error| panic!("{name}: {error}"));
        assert_eq!(head.last_seq, case["expectedLastSeq"].as_u64().unwrap(), "{name}");
        assert_eq!(head.segments.len(), case["expectedSegmentCount"].as_u64().unwrap() as usize, "{name}");
    }
}

#[test]
fn causal_v5() {
    let data = fixture("causal-v5.json");
    let device = data["deviceId"].as_str().unwrap();

    for case in cases(&data, "entryHashCases") {
        let name = case["name"].as_str().unwrap();
        let expected_hash = case["expectedHash"].as_str().unwrap();
        for variant_key in ["variantA", "variantB"] {
            let v = &case[variant_key];
            let parent: Option<ParentRefV5> = serde_json::from_value(v["parent"].clone()).unwrap();
            let hash = v5::compute_entry_hash_v5(
                v["operationId"].as_str().unwrap(),
                v["deviceId"].as_str().unwrap(),
                v["type"].as_str().unwrap(),
                v["id"].as_str().unwrap(),
                v["op"].as_str().unwrap(),
                parent.as_ref(),
                v["payload"].as_object().unwrap(),
                v.get("objectHash").and_then(Value::as_str),
            );
            assert_eq!(hash, expected_hash, "{name} ({variant_key})");
        }
    }

    for case in cases(&data, "segmentCases") {
        let name = case["name"].as_str().unwrap();
        let result = v5::parse_segment_v5(
            case["text"].as_str().unwrap(),
            device,
            case["firstSeq"].as_u64().unwrap(),
            case["lastSeq"].as_u64().unwrap(),
        );
        if !case["ok"].as_bool().unwrap() {
            assert!(result.is_err(), "{name} should be rejected");
            continue;
        }
        let entries = result.unwrap_or_else(|error| panic!("{name}: {error}"));
        let actual_seqs: Vec<u64> = entries.iter().map(|entry| entry.seq).collect();
        let expected_seqs: Vec<u64> = cases(case, "expectedSeqs").iter().map(|v| v.as_u64().unwrap()).collect();
        assert_eq!(actual_seqs, expected_seqs, "{name}");
    }

    for case in cases(&data, "causalCases") {
        let name = case["name"].as_str().unwrap();
        let ancestors: HashSet<String> = cases(case, "knownAncestors")
            .iter()
            .map(|v| v.as_str().unwrap().to_string())
            .collect();
        let relation = v5::classify_causal_relation_v5(
            case["localHeadHash"].as_str(),
            case["incomingHash"].as_str().unwrap(),
            case["incomingParentHash"].as_str(),
            &ancestors,
        );
        assert_eq!(relation.as_str(), case["expected"].as_str().unwrap(), "{name}");
    }
}

#[test]
fn pull_plan_and_thresholds_v5() {
    let data = fixture("pull-plan-v5.json");
    let head: DeviceHeadV5 = serde_json::from_value(data["head"].clone()).unwrap();

    for case in cases(&data, "pullCases") {
        let name = case["name"].as_str().unwrap();
        let plan = v5::plan_device_pull_v5(
            Some(&head),
            case["knownSeq"].as_u64().unwrap(),
            case["cachedEtag"].as_str(),
            case["listedEtag"].as_str(),
        );
        let expected = &case["expected"];
        assert_eq!(plan.skip_head_fetch, expected["skipHeadFetch"].as_bool().unwrap(), "{name}");
        assert_eq!(plan.reset_cursor, expected["resetCursor"].as_bool().unwrap(), "{name}");
        assert_eq!(
            plan.download_snapshot.map(|s| s.last_seq),
            expected["downloadSnapshotLastSeq"].as_u64(),
            "{name}"
        );
        let first_seqs: Vec<u64> = plan.download_segments.iter().map(|s| s.first_seq).collect();
        let expected_seqs: Vec<u64> = cases(expected, "downloadSegmentFirstSeqs")
            .iter()
            .map(|v| v.as_u64().unwrap())
            .collect();
        assert_eq!(first_seqs, expected_seqs, "{name}");
    }

    for case in cases(&data, "snapshotTriggerCases") {
        let name = case["name"].as_str().unwrap();
        let count = case["segmentCount"].as_u64().unwrap() as usize;
        let byte_size = case["segmentByteSize"].as_u64().unwrap();
        let head_bytes = case["serializedHeadBytes"].as_u64().unwrap() as usize;
        let synthetic = DeviceHeadV5 {
            schema_version: 5,
            device_id: head.device_id.clone(),
            generation: 1,
            last_seq: count as u64,
            updated_at: "2026-12-05T08:00:00.000Z".into(),
            snapshot: None,
            segments: (1..=count)
                .map(|index| SegmentRefV5 {
                    first_seq: index as u64,
                    last_seq: index as u64,
                    path: format!("devices/{}/segments/1-{index}-{index}-{}.jsonl", head.device_id, "a".repeat(64)),
                    sha256: "a".repeat(64),
                    byte_size,
                })
                .collect(),
        };
        assert_eq!(
            v5::should_create_snapshot_v5(&synthetic, Some(head_bytes)),
            case["expected"].as_bool().unwrap(),
            "{name}"
        );
    }

    for case in cases(&data, "migrationGateCases") {
        let name = case["name"].as_str().unwrap();
        let manifest: ProtocolManifestV5 = serde_json::from_value(case["manifest"].clone()).unwrap();
        assert_eq!(
            v5::can_client_write_repository_v5(&manifest, case["clientSupportsV5Write"].as_bool().unwrap()),
            case["expectedCanWrite"].as_bool().unwrap(),
            "{name}"
        );
    }
}
