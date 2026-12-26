//! 第二阶段（二 · 找回记忆）验收测试：
//! 可选本地向量索引、增强包管理、混合检索、失效保护与合成评测语料。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use rusqlite::Connection;
use serde::Deserialize;
use tempfile::tempdir;

use stellajot_lib::memory::embedder::{
    MockSemanticEmbedder, OnnxBgeEmbedder, TextEmbedder, BGE_DIM, BGE_MODEL_ID,
};
use stellajot_lib::memory::hybrid::cosine_similarity;
use stellajot_lib::memory::tokenizer::{WordPieceTokenizer, MAX_SEQ_LEN};
use stellajot_lib::memory::MemoryService;
use stellajot_lib::storage::attachments::AttachmentStore;
use stellajot_lib::storage::models::*;
use stellajot_lib::storage::Database;
use stellajot_lib::util::sha256_hex;

fn vector_count(db: &Database) -> i64 {
    let conn = Connection::open(db.path()).unwrap();
    conn.query_row("SELECT COUNT(*) FROM memory_vectors", [], |row| row.get(0))
        .unwrap()
}

fn vector_count_for(db: &Database, kind: &str, id: &str) -> i64 {
    let conn = Connection::open(db.path()).unwrap();
    conn.query_row(
        "SELECT COUNT(*) FROM memory_vectors WHERE source_kind=?1 AND source_id=?2",
        rusqlite::params![kind, id],
        |row| row.get(0),
    )
    .unwrap()
}

fn create_note(db: &Database, op: &str, body: &str, day: &str) -> Note {
    db.create_note(
        op,
        CreateNoteInput {
            body: body.to_string(),
            day: Some(day.to_string()),
            ..Default::default()
        },
    )
    .unwrap()
}

fn hybrid_search(
    db: &Database,
    embedder: &dyn TextEmbedder,
    query: SearchQuery,
) -> SearchResponse {
    let vector = embedder.embed_query(&query.text).unwrap();
    db.search_hybrid(&query, Some(&vector), Some(embedder.model_id()))
        .unwrap()
}

#[test]
fn v4_to_v5_migration_keeps_notes_items_attachments_and_drafts() {
    let dir = tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let db_path = data_dir.join("stellajot.db");
    let (note_id, item_id, attachment_id, draft_id, attachment_rel) = {
        let db = Database::open(&db_path, &data_dir).unwrap();
        assert_eq!(db.schema_version().unwrap(), 12);
        let store = AttachmentStore::new(&data_dir).unwrap();
        let note = create_note(&db, "v4-note", "升级前保存的便签正文", "2026-12-20");
        let item = db
            .create_item(
                "v4-item",
                CreateItemInput {
                    kind: ItemKind::Todo,
                    title: "升级前待办".into(),
                    original_day: Some("2026-12-20".into()),
                    plan_day: Some("2026-12-20".into()),
                    tz: "Asia/Shanghai".into(),
                    ..Default::default()
                },
            )
            .unwrap();
        let attachment = store
            .add_from_bytes(
                &db,
                "v4-attach",
                AttachmentOwnerInput {
                    draft_id: None,
                    note_id: Some(note.id.clone()),
                },
                b"v4-attachment-bytes",
                "png",
            )
            .unwrap();
        let draft = db
            .save_draft(
                "v4-draft",
                SaveDraftInput {
                    owner_key: "new:quick:2026-12-20".into(),
                    body: "升级前草稿正文".into(),
                    context_json: "{\"day\":\"2026-12-20\"}".into(),
                    local_only: false,
                    base_version: None,
                },
            )
            .unwrap();
        // 模拟旧版 v4 数据库：v5 仅新增可重建派生表与两条默认设置，v6 新增用户纠偏表与推荐开关。
        drop(db);
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "DROP TABLE memory_vectors;
             DROP TABLE IF EXISTS memory_vector_chunks;
             DROP TABLE IF EXISTS memory_feedback;
             DROP TABLE IF EXISTS memory_topic_overrides;
             DROP TABLE IF EXISTS mcp_audit_log;
             DROP TABLE IF EXISTS mcp_write_requests;
             DROP TABLE IF EXISTS mcp_clients;
             DROP TABLE IF EXISTS private_attachments;
             DROP TABLE IF EXISTS private_drafts;
             DROP TABLE IF EXISTS private_notes;
             DROP TABLE IF EXISTS private_vault_meta;
             DELETE FROM schema_migrations WHERE version IN (5, 6, 7, 8, 9, 10, 11, 12);
             DELETE FROM settings WHERE key IN ('memory.enabled','memory.model_id','memory.recommend_enabled','memory.input_hint_enabled','mcp.enabled','mcp.read_enabled','mcp.write_enabled','mcp.consent_acked_at');
             PRAGMA user_version=4;",
        )
        .unwrap();
        let version: i64 = conn
            .query_row("SELECT MAX(version) FROM schema_migrations", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, 4);
        (
            note.id,
            item.id,
            attachment.id,
            draft.id,
            attachment.rel_path,
        )
    };

    let db = Database::open(&db_path, &data_dir).unwrap();
    assert_eq!(db.schema_version().unwrap(), 12);
    let conn = Connection::open(&db_path).unwrap();
    let table: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='memory_vectors'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(table, 1);
    let index: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name='memory_vectors_model'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(index, 1);
    assert_eq!(
        db.get_setting_json("memory.enabled").unwrap(),
        Some(serde_json::json!(false))
    );
    assert_eq!(
        db.get_setting_json("memory.model_id").unwrap(),
        Some(serde_json::json!("bge-small-zh-v1.5-int8"))
    );
    assert_eq!(vector_count(&db), 0);

    let note = db.get_note(&note_id).unwrap();
    assert_eq!(note.body, "升级前保存的便签正文");
    assert_eq!(note.day.as_deref(), Some("2026-12-20"));
    let item = db.get_item(&item_id).unwrap();
    assert_eq!(item.title, "升级前待办");
    assert_eq!(item.plan_day.as_deref(), Some("2026-12-20"));
    let attachment = db.get_attachment(&attachment_id).unwrap();
    assert_eq!(attachment.rel_path, attachment_rel);
    assert!(db.attachment_exists(&attachment.rel_path));
    let draft = db.get_draft("new:quick:2026-12-20").unwrap().unwrap();
    assert_eq!(draft.id, draft_id);
    assert_eq!(draft.body, "升级前草稿正文");
    assert_eq!(draft.context_json, "{\"day\":\"2026-12-20\"}");
    // 迁移后基础词法检索立即可用。
    let response = db
        .search(&SearchQuery {
            text: "升级前".into(),
            limit: 20,
            ..Default::default()
        })
        .unwrap();
    assert_eq!(response.mode, "lexical");
    assert!(response.hits.iter().any(|hit| hit.source_id == note_id));
}

#[test]
fn ort_runtime_dll_resolves_from_existing_ocr_runtime() {
    let dll = stellajot_lib::memory::embedder::resolve_ort_dll(None)
        .expect("应能定位已有 OCR 的 onnxruntime.dll");
    assert!(dll.is_file(), "ONNX Runtime 动态库不存在：{}", dll.display());
    let builder = ort::init_from(&dll).expect("ort 2.0.0-rc.12 应能加载现有 onnxruntime.dll");
    let _ = builder.commit();
}

#[test]
fn tokenizer_handles_contract_numbers_truncation_and_unk() {
    let mut lines: Vec<String> = (0..104).map(|index| format!("[unused{index}]")).collect();
    lines[0] = "[PAD]".into();
    lines[100] = "[UNK]".into();
    lines[101] = "[CLS]".into();
    lines[102] = "[SEP]".into();
    lines[103] = "[MASK]".into();
    for token in [
        "ht", "2026", "089", "-", "星", "便", "签", "合", "同", "编", "号", "，",
    ] {
        lines.push(token.to_string());
    }
    let tokenizer = WordPieceTokenizer::from_vocab_str(&lines.join("\n")).unwrap();
    let encoded = tokenizer.encode("合同编号 HT-2026-089，星便签");
    assert_eq!(encoded.input_ids[0], 101);
    assert_eq!(*encoded.input_ids.last().unwrap(), 102);
    let ht = tokenizer.token_id("ht").unwrap();
    let dash = tokenizer.token_id("-").unwrap();
    let year = tokenizer.token_id("2026").unwrap();
    let serial = tokenizer.token_id("089").unwrap();
    assert!(encoded
        .input_ids
        .windows(5)
        .any(|window| window == [ht, dash, year, dash, serial]));
    assert_eq!(encoded.attention_mask.iter().filter(|value| **value == 1).count(), encoded.len());
    assert_eq!(encoded.token_type_ids.iter().filter(|value| **value == 0).count(), encoded.len());

    let unknown = tokenizer.encode("龘");
    assert_eq!(unknown.input_ids, vec![101, 100, 102]);

    let long = tokenizer.encode(&"星".repeat(800));
    assert_eq!(long.len(), MAX_SEQ_LEN);
    assert_eq!(long.input_ids[0], 101);
    assert_eq!(long.input_ids[MAX_SEQ_LEN - 1], 102);
}

#[test]
fn hybrid_search_recalls_paraphrase_preserves_exact_and_respects_filters() {
    let dir = tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let db = Database::open(data_dir.join("stellajot.db"), &data_dir).unwrap();
    let memory = MemoryService::new(&data_dir);
    let mock = Arc::new(MockSemanticEmbedder::new());
    memory.set_embedder_for_testing(Some(mock.clone()));
    let store = AttachmentStore::new(&data_dir).unwrap();

    let target = create_note(&db, "h-target", "周四把高铁票和酒店发票交给财务", "2026-12-03");
    let contract = create_note(
        &db,
        "h-contract",
        "合同编号 HT-2026-089 已寄给甲方，等盖章回传",
        "2026-12-10",
    );
    let other = create_note(&db, "h-other", "周五前请老王确认报价单", "2026-12-05");
    let item = db
        .create_item(
            "h-item",
            CreateItemInput {
                kind: ItemKind::Todo,
                title: "提交差旅报销单并核对高铁票与酒店发票".into(),
                original_day: Some("2026-12-05".into()),
                plan_day: Some("2026-12-05".into()),
                tz: "Asia/Shanghai".into(),
                ..Default::default()
            },
        )
        .unwrap();
    let host = create_note(&db, "h-host", "截图附件宿主便签", "2026-12-03");
    let attachment = store
        .add_from_bytes(
            &db,
            "h-attach",
            AttachmentOwnerInput {
                draft_id: None,
                note_id: Some(host.id.clone()),
            },
            b"fake-png-bytes",
            "png",
        )
        .unwrap();
    let applied = db
        .apply_ocr_result(
            "h-ocr",
            &attachment.id,
            attachment.version,
            &attachment.digest,
            OcrPayload {
                text: "财务：周四前把高铁票和酒店发票交过来报销".into(),
                lines_json: "[]".into(),
                model_version: "pp-ocrv6-tiny".into(),
                status: "done".into(),
            },
        )
        .unwrap();
    assert!(applied.applied);

    // 未启用/未索引时仍走词法检索且不报错。
    let status = memory.status(&db).unwrap();
    assert!(status.installed);
    assert!(!status.enabled);
    assert_eq!(status.pending, 6);
    let lexical_before = db
        .search(&SearchQuery {
            text: "出差报销".into(),
            limit: 10,
            ..Default::default()
        })
        .unwrap();
    assert_eq!(lexical_before.mode, "lexical");
    assert!(lexical_before.hits.is_empty());

    memory.set_enabled(&db, "h-enable", true).unwrap();
    let indexed = memory.run_pending_batch(&db, 32).unwrap();
    assert_eq!(indexed, 6);
    let status = memory.status(&db).unwrap();
    assert!(status.enabled);
    assert_eq!(status.indexed, 6);
    assert_eq!(status.total, 6);
    assert_eq!(status.pending, 0);
    assert_eq!(status.state, "idle");
    assert!(status.loaded);
    assert_eq!(vector_count(&db), 6);

    // 近义表达：无词法命中的查询也应进入前三条。
    let paraphrase = hybrid_search(
        &db,
        mock.as_ref(),
        SearchQuery {
            text: "出差报销".into(),
            limit: 10,
            ..Default::default()
        },
    );
    assert_eq!(paraphrase.mode, "hybrid");
    assert!(paraphrase
        .hits
        .iter()
        .take(3)
        .any(|hit| hit.source_id == target.id && hit.source_kind == "note"));
    let target_hit = paraphrase
        .hits
        .iter()
        .find(|hit| hit.source_id == target.id)
        .unwrap();
    assert_eq!(target_hit.match_kind, "semantic");
    assert!(target_hit.semantic_score.unwrap_or(0.0) >= 0.48);
    assert!(paraphrase.hits.iter().all(|hit| !hit.exact));

    // 精确合同编号稳居 #1，且标记 exact。
    let exact = hybrid_search(
        &db,
        mock.as_ref(),
        SearchQuery {
            text: "HT-2026-089".into(),
            limit: 10,
            ..Default::default()
        },
    );
    assert_eq!(exact.mode, "hybrid");
    assert_eq!(exact.hits[0].source_id, contract.id);
    assert_eq!(exact.hits[0].match_kind, "exact");
    assert!(exact.hits[0].exact);
    assert_eq!(exact.hits[0].score, 0);

    // 来源类型过滤同时作用于词法与语义两路。
    let item_only = hybrid_search(
        &db,
        mock.as_ref(),
        SearchQuery {
            text: "出差报销".into(),
            source_kinds: Some(vec!["item".into()]),
            limit: 10,
            ..Default::default()
        },
    );
    assert!(item_only.hits.iter().all(|hit| hit.source_kind == "item"));
    assert!(item_only.hits.iter().any(|hit| hit.source_id == item.id));
    assert!(!item_only.hits.iter().any(|hit| hit.source_id == target.id));

    // 日期过滤同样作用于两路。
    let date_filtered = hybrid_search(
        &db,
        mock.as_ref(),
        SearchQuery {
            text: "出差报销".into(),
            date_from: Some("2026-12-04".into()),
            date_to: Some("2026-12-06".into()),
            limit: 10,
            ..Default::default()
        },
    );
    assert!(date_filtered.hits.iter().all(|hit| {
        hit.date
            .as_deref()
            .map(|date| date >= "2026-12-04" && date <= "2026-12-06")
            .unwrap_or(false)
    }));
    assert!(date_filtered.hits.iter().any(|hit| hit.source_id == item.id));
    assert!(!date_filtered.hits.iter().any(|hit| hit.source_id == target.id));
    let outside_date = hybrid_search(
        &db,
        mock.as_ref(),
        SearchQuery {
            text: "HT-2026-089".into(),
            date_from: Some("2026-12-11".into()),
            limit: 10,
            ..Default::default()
        },
    );
    assert!(outside_date.hits.is_empty());

    // 修改正文后旧向量立即失效，重新增量索引后按新内容召回。
    let updated = db
        .update_note(
            "h-edit",
            &target.id,
            target.version,
            NotePatch {
                body: Some("改成全新的无关内容：整理书架与旧杂志".into()),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(vector_count_for(&db, "note", &target.id), 0);
    let stale_query = hybrid_search(
        &db,
        mock.as_ref(),
        SearchQuery {
            text: "出差报销".into(),
            limit: 10,
            ..Default::default()
        },
    );
    assert!(!stale_query.hits.iter().any(|hit| hit.source_id == target.id));

    // 即使缓存中残留旧版本向量（未及清理），版本校验也绝不召回。
    {
        let old_vector = mock.embed_passage("周四把高铁票和酒店发票交给财务").unwrap();
        let blob = stellajot_lib::memory::hybrid::encode_embedding(&old_vector);
        let conn = Connection::open(db.path()).unwrap();
        let normalized: String = conn
            .query_row(
                "SELECT normalized FROM search_docs WHERE source_kind='note' AND source_id=?1",
                rusqlite::params![target.id],
                |row| row.get(0),
            )
            .unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO memory_vectors(source_kind,source_id,source_version,content_hash,model_id,dim,embedding,updated_at)
             VALUES('note',?1,?2,?3,?4,?5,?6,1)",
            rusqlite::params![
                target.id,
                updated.version - 1,
                sha256_hex(normalized.as_bytes()),
                mock.model_id(),
                BGE_DIM as i64,
                blob
            ],
        )
        .unwrap();
    }
    let stale_version = hybrid_search(
        &db,
        mock.as_ref(),
        SearchQuery {
            text: "出差报销".into(),
            limit: 10,
            ..Default::default()
        },
    );
    assert!(
        !stale_version.hits.iter().any(|hit| hit.source_id == target.id),
        "旧版本向量不得被召回：{:?}",
        stale_version.hits
    );

    // 恢复为可召回正文并重新索引。
    let restored = db
        .update_note(
            "h-edit-2",
            &target.id,
            updated.version,
            NotePatch {
                body: Some("重新记录：酒店发票交给财务".into()),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(vector_count_for(&db, "note", &target.id), 0);
    memory.run_pending_batch(&db, 32).unwrap();
    assert_eq!(vector_count_for(&db, "note", &target.id), 1);
    let restored_hits = hybrid_search(
        &db,
        mock.as_ref(),
        SearchQuery {
            text: "出差报销".into(),
            limit: 10,
            ..Default::default()
        },
    );
    assert!(restored_hits.hits.iter().any(|hit| hit.source_id == target.id));

    // 标为不可搜索后立即停止召回，恢复后重新索引可召回。
    let hidden = db
        .update_note(
            "h-hide",
            &target.id,
            restored.version,
            NotePatch {
                searchable: Some(false),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(vector_count_for(&db, "note", &target.id), 0);
    let hidden_hits = hybrid_search(
        &db,
        mock.as_ref(),
        SearchQuery {
            text: "酒店发票".into(),
            limit: 10,
            ..Default::default()
        },
    );
    assert!(!hidden_hits.hits.iter().any(|hit| hit.source_id == target.id));
    let shown = db
        .update_note(
            "h-show",
            &target.id,
            hidden.version,
            NotePatch {
                searchable: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(vector_count_for(&db, "note", &target.id), 0);
    memory.run_pending_batch(&db, 32).unwrap();
    assert_eq!(vector_count_for(&db, "note", &target.id), 1);
    let shown_hits = hybrid_search(
        &db,
        mock.as_ref(),
        SearchQuery {
            text: "出差报销".into(),
            limit: 10,
            ..Default::default()
        },
    );
    assert!(shown_hits.hits.iter().any(|hit| hit.source_id == target.id));

    // 删除后立即停止召回；从回收站恢复并增量索引后可再次召回。
    db.delete_note("h-delete", &target.id, shown.version).unwrap();
    assert_eq!(vector_count_for(&db, "note", &target.id), 0);
    let deleted_hits = hybrid_search(
        &db,
        mock.as_ref(),
        SearchQuery {
            text: "酒店发票".into(),
            limit: 10,
            ..Default::default()
        },
    );
    assert!(!deleted_hits.hits.iter().any(|hit| hit.source_id == target.id));
    db.restore_from_trash("h-restore", "note", &target.id).unwrap();
    assert_eq!(vector_count_for(&db, "note", &target.id), 0);
    memory.run_pending_batch(&db, 32).unwrap();
    assert_eq!(vector_count_for(&db, "note", &target.id), 1);
    let revived_hits = hybrid_search(
        &db,
        mock.as_ref(),
        SearchQuery {
            text: "出差报销".into(),
            limit: 10,
            ..Default::default()
        },
    );
    assert!(revived_hits.hits.iter().any(|hit| hit.source_id == target.id));

    // 无关查询不编造结果。
    let irrelevant = hybrid_search(
        &db,
        mock.as_ref(),
        SearchQuery {
            text: "量子纠缠实验数据".into(),
            limit: 10,
            ..Default::default()
        },
    );
    assert!(irrelevant.hits.is_empty());
    let _ = other;

    // 清空向量表/卸载增强包后原件与词法检索不受影响。
    let uninstalled = memory.uninstall_pack(&db, "h-uninstall").unwrap();
    assert!(!uninstalled.installed);
    assert!(!uninstalled.enabled);
    assert_eq!(vector_count(&db), 0);
    assert_eq!(
        db.get_note(&target.id).unwrap().body,
        "重新记录：酒店发票交给财务"
    );
    assert_eq!(db.get_note(&contract.id).unwrap().body, "合同编号 HT-2026-089 已寄给甲方，等盖章回传");
    assert_eq!(
        db.get_attachment(&attachment.id).unwrap().ocr_raw.as_deref(),
        Some("财务：周四前把高铁票和酒店发票交过来报销")
    );
    let lexical_after = db
        .search(&SearchQuery {
            text: "酒店发票".into(),
            limit: 10,
            ..Default::default()
        })
        .unwrap();
    assert_eq!(lexical_after.mode, "lexical");
    assert!(lexical_after.hits.iter().any(|hit| hit.source_id == target.id));
    let fallback = hybrid_search(
        &db,
        mock.as_ref(),
        SearchQuery {
            text: "出差报销".into(),
            limit: 10,
            ..Default::default()
        },
    );
    assert_eq!(fallback.mode, "lexical");
    assert!(fallback.hits.is_empty());
}

#[test]
fn backup_excludes_vectors_and_restore_rebuilds_lexical_and_hybrid() {
    let dir = tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let db = Database::open(data_dir.join("stellajot.db"), &data_dir).unwrap();
    let memory = MemoryService::new(&data_dir);
    let mock = Arc::new(MockSemanticEmbedder::new());
    memory.set_embedder_for_testing(Some(mock.clone()));
    memory.set_enabled(&db, "b-enable", true).unwrap();
    let store = AttachmentStore::new(&data_dir).unwrap();
    let note = create_note(&db, "b-note", "周四把高铁票和酒店发票交给财务", "2026-12-03");
    let attachment = store
        .add_from_bytes(
            &db,
            "b-attach",
            AttachmentOwnerInput {
                draft_id: None,
                note_id: Some(note.id.clone()),
            },
            b"backup-image-bytes",
            "png",
        )
        .unwrap();
    let applied = db
        .apply_ocr_result(
            "b-ocr",
            &attachment.id,
            attachment.version,
            &attachment.digest,
            OcrPayload {
                text: "财务：周四前把高铁票和酒店发票交过来报销".into(),
                lines_json: "[]".into(),
                model_version: "pp-ocrv6-tiny".into(),
                status: "done".into(),
            },
        )
        .unwrap();
    assert!(applied.applied);
    memory.run_pending_batch(&db, 32).unwrap();
    assert!(vector_count(&db) >= 2);

    let backup_root = dir.path().join("backups");
    let backup = db.create_backup(Some(&backup_root)).unwrap();
    assert!(vector_count(&db) >= 2, "备份不得修改当前活动库的向量表");
    let backup_db = dir.path().join("inspect-backup.db");
    {
        let mut zr = stellajot_lib::storage::zip_archive::ZipReader::open(
            std::fs::File::open(&backup.backup_dir).unwrap(),
        )
        .unwrap();
        zr.extract_entry_to("stellajot.db", &backup_db).unwrap();
    }
    {
        let conn = Connection::open(&backup_db).unwrap();
        let vectors: i64 = conn
            .query_row("SELECT COUNT(*) FROM memory_vectors", [], |row| row.get(0))
            .unwrap();
        assert_eq!(vectors, 0, "备份副本必须剔除可重建向量索引");
    }

    let restore_dir = dir.path().join("restored");
    let report = Database::restore_backup(&backup.backup_dir, &restore_dir).unwrap();
    assert_eq!(report.schema_version, 12);
    let restored = Database::open(restore_dir.join("stellajot.db"), &restore_dir).unwrap();
    assert_eq!(vector_count(&restored), 0);
    assert_eq!(
        restored.get_note(&note.id).unwrap().body,
        "周四把高铁票和酒店发票交给财务"
    );
    assert_eq!(
        restored.get_attachment(&attachment.id).unwrap().digest,
        attachment.digest
    );
    assert!(restored.attachment_exists(&attachment.rel_path));
    // 恢复后无模型/无向量也能立即关键词检索。
    let lexical = restored
        .search(&SearchQuery {
            text: "酒店发票".into(),
            limit: 10,
            ..Default::default()
        })
        .unwrap();
    assert_eq!(lexical.mode, "lexical");
    assert!(lexical.hits.iter().any(|hit| hit.source_id == note.id));
    // 即使传入查询向量，空向量表也优雅回退 lexical。
    let qv = mock.embed_query("出差报销").unwrap();
    let fallback = restored
        .search_hybrid(
            &SearchQuery {
                text: "出差报销".into(),
                limit: 10,
                ..Default::default()
            },
            Some(&qv),
            Some(mock.model_id()),
        )
        .unwrap();
    assert_eq!(fallback.mode, "lexical");
    assert!(fallback.hits.is_empty());

    // 恢复后的数据目录（默认 memory.enabled=true 保留）启用后台/手动重建后可再次混合召回。
    let restored_memory = MemoryService::new(&restore_dir);
    restored_memory.set_embedder_for_testing(Some(mock.clone()));
    restored_memory.refresh_active(&restored).unwrap();
    assert!(restored_memory.is_active());
    restored_memory.run_pending_batch(&restored, 32).unwrap();
    let hybrid = hybrid_search(
        &restored,
        mock.as_ref(),
        SearchQuery {
            text: "出差报销".into(),
            limit: 10,
            ..Default::default()
        },
    );
    assert_eq!(hybrid.mode, "hybrid");
    assert!(hybrid.hits.iter().any(|hit| hit.source_id == note.id));
}

#[derive(Debug, Deserialize)]
struct Corpus {
    records: Vec<CorpusRecord>,
    queries: Vec<CorpusQuery>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CorpusRecord {
    id: String,
    kind: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    body: String,
    #[serde(default)]
    ocr_text: String,
    day: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CorpusQuery {
    id: String,
    category: String,
    query: String,
    #[serde(default)]
    expected_ids: Vec<String>,
    #[serde(default)]
    forbidden_ids: Vec<String>,
    #[serde(default)]
    date_from: Option<String>,
    #[serde(default)]
    date_to: Option<String>,
    #[serde(default)]
    source_kinds: Option<Vec<String>>,
    #[serde(default)]
    expect_top1: bool,
    #[serde(default)]
    expect_no_hits: bool,
}

fn load_corpus() -> Corpus {
    let text = include_str!("../../tests/memory/eval_corpus.json");
    serde_json::from_str(text).expect("评测语料 JSON 必须合法")
}

fn populate_corpus(db: &Database, data_dir: &std::path::Path, corpus: &Corpus) -> HashMap<String, String> {
    let store = AttachmentStore::new(data_dir).unwrap();
    let mut id_map = HashMap::new();
    for record in &corpus.records {
        let op = format!("corpus-{}", record.id);
        match record.kind.as_str() {
            "note" => {
                let note = db
                    .create_note(
                        &op,
                        CreateNoteInput {
                            title: record.title.clone(),
                            body: record.body.clone(),
                            day: Some(record.day.clone()),
                            ..Default::default()
                        },
                    )
                    .unwrap();
                id_map.insert(record.id.clone(), note.id);
            }
            "item" => {
                let title = if record.title.is_empty() {
                    record.body.clone()
                } else {
                    record.title.clone()
                };
                let item = db
                    .create_item(
                        &op,
                        CreateItemInput {
                            kind: ItemKind::Todo,
                            title,
                            original_day: Some(record.day.clone()),
                            plan_day: Some(record.day.clone()),
                            tz: "Asia/Shanghai".into(),
                            ..Default::default()
                        },
                    )
                    .unwrap();
                id_map.insert(record.id.clone(), item.id);
            }
            "attachment" => {
                let host = db
                    .create_note(
                        &format!("{op}-host"),
                        CreateNoteInput {
                            body: "截图附件宿主便签".into(),
                            day: Some(record.day.clone()),
                            ..Default::default()
                        },
                    )
                    .unwrap();
                let attachment = store
                    .add_from_bytes(
                        db,
                        &format!("{op}-attach"),
                        AttachmentOwnerInput {
                            draft_id: None,
                            note_id: Some(host.id.clone()),
                        },
                        b"corpus-image-bytes",
                        "png",
                    )
                    .unwrap();
                let applied = db
                    .apply_ocr_result(
                        &format!("{op}-ocr"),
                        &attachment.id,
                        attachment.version,
                        &attachment.digest,
                        OcrPayload {
                            text: record.ocr_text.clone(),
                            lines_json: "[]".into(),
                            model_version: "pp-ocrv6-tiny".into(),
                            status: "done".into(),
                        },
                    )
                    .unwrap();
                assert!(applied.applied);
                id_map.insert(record.id.clone(), attachment.id);
            }
            other => panic!("未知语料类型：{other}"),
        }
    }
    id_map
}

struct EvalMetrics {
    lexical_recall: f64,
    hybrid_recall: f64,
    lexical_false_positives: usize,
    hybrid_false_positives: usize,
    positive_total: usize,
}

fn evaluate_corpus(
    db: &Database,
    embedder: &dyn TextEmbedder,
    corpus: &Corpus,
    id_map: &HashMap<String, String>,
) -> EvalMetrics {
    let mut positive_total = 0usize;
    let mut lexical_hits = 0usize;
    let mut hybrid_hits = 0usize;
    let mut lexical_false_positives = 0usize;
    let mut hybrid_false_positives = 0usize;
    for query in &corpus.queries {
        let search_query = SearchQuery {
            text: query.query.clone(),
            source_kinds: query.source_kinds.clone(),
            date_from: query.date_from.clone(),
            date_to: query.date_to.clone(),
            limit: 10,
        };
        let lexical = db.search(&search_query).unwrap();
        let hybrid = hybrid_search(db, embedder, search_query.clone());
        assert_eq!(lexical.mode, "lexical");
        let lexical_ids: Vec<String> = lexical
            .hits
            .iter()
            .map(|hit| hit.source_id.clone())
            .collect();
        let hybrid_ids: Vec<String> = hybrid
            .hits
            .iter()
            .map(|hit| hit.source_id.clone())
            .collect();
        if query.expect_no_hits {
            if !lexical.hits.is_empty() {
                lexical_false_positives += 1;
            }
            if !hybrid.hits.is_empty() {
                hybrid_false_positives += 1;
            }
            println!(
                "[eval] {} {} 无关查询：lexical={} hybrid={}",
                query.id,
                query.category,
                lexical.hits.len(),
                hybrid.hits.len()
            );
            continue;
        }
        positive_total += 1;
        let expected: Vec<String> = query
            .expected_ids
            .iter()
            .filter_map(|id| id_map.get(id).cloned())
            .collect();
        let forbidden: Vec<String> = query
            .forbidden_ids
            .iter()
            .filter_map(|id| id_map.get(id).cloned())
            .collect();
        let lexical_top3 = &lexical_ids[..lexical_ids.len().min(3)];
        let hybrid_top3 = &hybrid_ids[..hybrid_ids.len().min(3)];
        let lexical_ok = expected.iter().any(|id| lexical_top3.contains(id));
        let hybrid_ok = expected.iter().any(|id| hybrid_top3.contains(id));
        if lexical_ok {
            lexical_hits += 1;
        }
        if hybrid_ok {
            hybrid_hits += 1;
        }
        assert!(
            !hybrid_ids.iter().any(|id| forbidden.contains(id)),
            "{} 混合检索召回了禁止记录：{:?}",
            query.id,
            hybrid_ids
        );
        if query.expect_top1 {
            assert!(
                !expected.is_empty() && hybrid.hits.first().map(|hit| expected.contains(&hit.source_id)).unwrap_or(false),
                "{} 精确编号未稳居 #1：{:?}",
                query.id,
                hybrid.hits
            );
            assert!(hybrid.hits.first().map(|hit| hit.exact).unwrap_or(false));
        }
        println!(
            "[eval] {} {} “{}”: lexical_top3_ok={} hybrid_top3_ok={} lexical={:?} hybrid={:?}",
            query.id,
            query.category,
            query.query,
            lexical_ok,
            hybrid_ok,
            lexical_ids.iter().take(3).collect::<Vec<_>>(),
            hybrid_ids.iter().take(3).collect::<Vec<_>>()
        );
    }
    EvalMetrics {
        lexical_recall: if positive_total == 0 {
            0.0
        } else {
            lexical_hits as f64 / positive_total as f64
        },
        hybrid_recall: if positive_total == 0 {
            0.0
        } else {
            hybrid_hits as f64 / positive_total as f64
        },
        lexical_false_positives,
        hybrid_false_positives,
        positive_total,
    }
}

#[test]
fn synthetic_eval_corpus_covers_six_categories_and_hybrid_improves_recall() {
    let corpus = load_corpus();
    assert!(corpus.records.len() >= 25, "评测语料至少 25 条合成记录");
    assert!(corpus.queries.len() >= 16, "评测语料至少 16 条查询");
    let mut categories: Vec<&str> = corpus
        .queries
        .iter()
        .map(|query| query.category.as_str())
        .collect();
    categories.sort_unstable();
    categories.dedup();
    for required in [
        "abbreviation",
        "paraphrase",
        "exact_code",
        "same_name",
        "time_condition",
        "irrelevant",
    ] {
        assert!(categories.contains(&required), "缺少评测类别 {required}");
    }
    assert!(corpus.records.iter().any(|record| record.kind == "note"));
    assert!(corpus.records.iter().any(|record| record.kind == "item"));
    assert!(corpus.records.iter().any(|record| record.kind == "attachment"));

    let dir = tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let db = Database::open(data_dir.join("stellajot.db"), &data_dir).unwrap();
    let memory = MemoryService::new(&data_dir);
    let mock = Arc::new(MockSemanticEmbedder::new());
    memory.set_embedder_for_testing(Some(mock.clone()));
    memory.set_enabled(&db, "eval-enable", true).unwrap();
    let id_map = populate_corpus(&db, &data_dir, &corpus);
    let status = memory.status(&db).unwrap();
    assert!(status.total > corpus.records.len() as i64);
    memory.run_pending_batch(&db, 64).unwrap();
    let status = memory.status(&db).unwrap();
    assert_eq!(status.pending, 0, "评测语料应全部完成索引");
    assert_eq!(status.indexed, status.total);

    let metrics = evaluate_corpus(&db, mock.as_ref(), &corpus, &id_map);
    println!(
        "[eval] summary: positive={} lexical_top3_recall={:.2} hybrid_top3_recall={:.2} lexical_fp={} hybrid_fp={}",
        metrics.positive_total,
        metrics.lexical_recall,
        metrics.hybrid_recall,
        metrics.lexical_false_positives,
        metrics.hybrid_false_positives
    );
    assert_eq!(metrics.lexical_false_positives, 0, "无关查询不得产生词法误报");
    assert_eq!(metrics.hybrid_false_positives, 0, "无关查询不得产生混合误报");
    assert!(
        metrics.hybrid_recall >= 0.9,
        "混合检索 Top-3 召回率应达到 0.9，实际 {:.2}",
        metrics.hybrid_recall
    );
    assert!(
        metrics.hybrid_recall > metrics.lexical_recall,
        "混合检索 Top-3 召回率应高于纯词法（hybrid={:.2}, lexical={:.2}）",
        metrics.hybrid_recall,
        metrics.lexical_recall
    );
    assert!(
        metrics.lexical_recall < metrics.hybrid_recall,
        "语料应能区分词法与语义召回"
    );
}

#[test]
fn optional_real_bge_pack_integration() {
    let Ok(pack_dir) = std::env::var("STELLAJOT_MEMORY_PACK_DIR") else {
        println!("[real-bge] 未设置 STELLAJOT_MEMORY_PACK_DIR，跳过真实模型集成测试");
        return;
    };
    let pack_dir = PathBuf::from(pack_dir);
    let model = pack_dir.join("model_quantized.onnx");
    let vocab = pack_dir.join("vocab.txt");
    if !model.is_file() || !vocab.is_file() {
        println!(
            "[real-bge] {} 缺少 model_quantized.onnx 或 vocab.txt，跳过",
            pack_dir.display()
        );
        return;
    }
    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("src-tauri 应位于仓库根目录")
        .to_path_buf();
    let ocr_exe = repo_root
        .join("ocr-worker")
        .join("publish")
        .join("win-x64")
        .join("stellajot-ocr.exe");
    let embedder =
        OnnxBgeEmbedder::with_ocr_exe(&model, &vocab, BGE_MODEL_ID, Some(ocr_exe))
            .expect("真实 BGE 模型与词表应可加载");
    assert!(!embedder.is_loaded(), "Session 应按需延迟加载");
    let passage = embedder
        .embed_passage("周四把高铁票和酒店发票交给财务")
        .expect("真实 BGE passage 推理");
    assert_eq!(passage.len(), BGE_DIM);
    assert!(passage.iter().all(|value| value.is_finite()));
    let norm = passage.iter().map(|value| value * value).sum::<f32>().sqrt();
    assert!((norm - 1.0).abs() < 1e-3, "输出向量应 L2 归一化，范数 {norm}");
    assert!(embedder.is_loaded());
    let query = embedder.embed_query("出差报销").expect("真实 BGE query 推理");
    assert_eq!(query.len(), BGE_DIM);
    let similarity = cosine_similarity(&query, &passage).expect("余弦相似度");
    println!("[real-bge] “出差报销” vs 高铁票酒店发票 相似度={similarity:.3}");
    assert!(similarity >= 0.50, "真实模型近义相似度 {similarity} 应通过阈值 0.50");
    let unrelated = embedder
        .embed_passage("量子纠缠实验数据")
        .expect("真实 BGE 无关文本推理");
    let unrelated_similarity = cosine_similarity(&query, &unrelated).unwrap_or(0.0);
    println!("[real-bge] “出差报销” vs 量子纠缠 相似度={unrelated_similarity:.3}");
    assert!(unrelated_similarity < 0.50, "无关文本相似度 {unrelated_similarity} 应低于阈值 0.50");
    assert!(embedder.unload(), "应能显式释放 Session");
    assert!(!embedder.is_loaded());

    // 用真实模型跑通评测语料：所有记录向量由真实 BGE 生成。
    let corpus = load_corpus();
    let dir = tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let db = Database::open(data_dir.join("stellajot.db"), &data_dir).unwrap();
    let memory = MemoryService::new(&data_dir);
    let real = Arc::new(embedder);
    memory.set_embedder_for_testing(Some(real.clone()));
    memory.set_enabled(&db, "real-enable", true).unwrap();
    let id_map = populate_corpus(&db, &data_dir, &corpus);
    memory.run_pending_batch(&db, 64).unwrap();
    let status = memory.status(&db).unwrap();
    assert_eq!(status.pending, 0);
    let metrics = evaluate_corpus(&db, real.as_ref(), &corpus, &id_map);
    println!(
        "[real-bge] eval: positive={} lexical_top3_recall={:.2} hybrid_top3_recall={:.2} hybrid_fp={}",
        metrics.positive_total,
        metrics.lexical_recall,
        metrics.hybrid_recall,
        metrics.hybrid_false_positives
    );
    assert_eq!(metrics.hybrid_false_positives, 0);
    assert!(metrics.hybrid_recall > metrics.lexical_recall);
    assert!(metrics.hybrid_recall >= 0.85);
}

#[test]
fn bundled_pack_auto_enables_once_and_respects_user_disable() {
    let dir = tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let bundled = dir.path().join("bundled-pack");
    std::fs::create_dir_all(&bundled).unwrap();
    std::fs::write(bundled.join("model_quantized.onnx"), b"fake-onnx").unwrap();
    std::fs::write(bundled.join("vocab.txt"), b"[UNK]\n").unwrap();

    let db = Database::open(data_dir.join("stellajot.db"), &data_dir).unwrap();
    let memory = MemoryService::with_bundled_pack(&data_dir, None, None, Some(bundled.clone()));

    let status_before = memory.status(&db).unwrap();
    assert!(status_before.installed);
    assert_eq!(status_before.pack_source.as_deref(), Some("bundled"));
    assert!(!status_before.enabled);

    // 首次带随包模型启动：自动启用。
    assert!(memory.enable_bundled_default_if_needed(&db).unwrap());
    let status_enabled = memory.status(&db).unwrap();
    assert!(status_enabled.enabled);
    assert!(memory.is_active());

    // 用户手动关闭后，后续再次启动不得强行重新打开。
    memory.set_enabled(&db, "user-off", false).unwrap();
    assert!(!memory.status(&db).unwrap().enabled);
    assert!(!memory.enable_bundled_default_if_needed(&db).unwrap());
    assert!(!memory.status(&db).unwrap().enabled);
}
