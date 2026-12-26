//! 第三阶段（三 · 自然关联）验收测试：
//! 查看时回捞、独立推荐开关、停笔轻提示、本地主题聚类与事项时间线、用户纠偏与持久化。

use std::path::PathBuf;
use std::sync::Arc;

use rusqlite::Connection;
use tempfile::tempdir;

use stellajot_lib::memory::cluster::{
    list_memory_clusters, update_memory_cluster, CLUSTER_AVG_LINK_THRESHOLD, CLUSTER_THRESHOLD,
};
use stellajot_lib::memory::embedder::{
    MockSemanticEmbedder, OnnxBgeEmbedder, TextEmbedder, BGE_MODEL_ID,
};
use stellajot_lib::memory::related::{
    dismiss_related_record, get_input_related_hints, get_related_records,
    restore_related_record, INPUT_HINT_THRESHOLD, RELATED_THRESHOLD,
};
use stellajot_lib::memory::MemoryService;
use stellajot_lib::storage::attachments::AttachmentStore;
use stellajot_lib::storage::models::*;
use stellajot_lib::storage::Database;
use stellajot_lib::util::{char_count, normalize_text, sha256_hex};

struct Env {
    _dir: tempfile::TempDir,
    data_dir: PathBuf,
    db: Database,
    memory: MemoryService,
    mock: Arc<MockSemanticEmbedder>,
}

impl Env {
    fn new() -> Self {
        let dir = tempdir().unwrap();
        let data_dir = dir.path().join("data");
        let db = Database::open(data_dir.join("stellajot.db"), &data_dir).unwrap();
        let memory = MemoryService::new(&data_dir);
        let mock = Arc::new(MockSemanticEmbedder::new());
        memory.set_embedder_for_testing(Some(mock.clone()));
        memory.set_enabled(&db, "env-enable", true).unwrap();
        Self {
            _dir: dir,
            data_dir,
            db,
            memory,
            mock,
        }
    }

    fn store(&self) -> AttachmentStore {
        AttachmentStore::new(&self.data_dir).unwrap()
    }

    fn index_all(&self) {
        loop {
            let processed = self.memory.run_pending_batch(&self.db, 64).unwrap();
            if processed == 0 {
                break;
            }
        }
    }

    fn set_input_hint(&self, enabled: bool) {
        self.db
            .set_setting(
                if enabled {
                    "env-hint-on"
                } else {
                    "env-hint-off"
                },
                "memory.input_hint_enabled",
                if enabled { "true" } else { "false" },
            )
            .unwrap();
    }

    fn set_recommend(&self, enabled: bool) {
        self.db
            .set_setting(
                if enabled {
                    "env-recommend-on"
                } else {
                    "env-recommend-off"
                },
                "memory.recommend_enabled",
                if enabled { "true" } else { "false" },
            )
            .unwrap();
    }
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

fn create_item(
    db: &Database,
    op: &str,
    title: &str,
    plan_day: &str,
    note_id: Option<&str>,
) -> Item {
    db.create_item(
        op,
        CreateItemInput {
            note_id: note_id.map(str::to_string),
            kind: ItemKind::Todo,
            title: title.to_string(),
            original_day: Some(plan_day.to_string()),
            plan_day: Some(plan_day.to_string()),
            tz: "Asia/Shanghai".into(),
            ..Default::default()
        },
    )
    .unwrap()
}

fn add_ocr_attachment(
    env: &Env,
    op: &str,
    note_id: &str,
    ocr_text: &str,
) -> Attachment {
    let store = env.store();
    let attachment = store
        .add_from_bytes(
            &env.db,
            &format!("{op}-attach"),
            AttachmentOwnerInput {
                draft_id: None,
                note_id: Some(note_id.to_string()),
            },
            b"phase3-image-bytes",
            "png",
        )
        .unwrap();
    let applied = env
        .db
        .apply_ocr_result(
            &format!("{op}-ocr"),
            &attachment.id,
            attachment.version,
            &attachment.digest,
            OcrPayload {
                text: ocr_text.to_string(),
                lines_json: "[]".into(),
                model_version: "pp-ocrv6-tiny".into(),
                status: "done".into(),
            },
        )
        .unwrap();
    assert!(applied.applied);
    env.db.get_attachment(&attachment.id).unwrap()
}

fn table_count(db: &Database, table: &str) -> i64 {
    let conn = Connection::open(db.path()).unwrap();
    conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| row.get(0))
        .unwrap()
}

fn backup_table_count(backup_dir: &str, table: &str) -> i64 {
    let path = PathBuf::from(backup_dir);
    let tmp = tempdir().unwrap();
    let db_path = if path.is_file() {
        let out = tmp.path().join("stellajot.db");
        let mut zr = stellajot_lib::storage::zip_archive::ZipReader::open(
            std::fs::File::open(&path).unwrap(),
        )
        .unwrap();
        zr.extract_entry_to("stellajot.db", &out).unwrap();
        out
    } else {
        path.join("stellajot.db")
    };
    let conn = Connection::open(db_path).unwrap();
    conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| row.get(0))
        .unwrap()
}

fn find_related<'a>(
    items: &'a [stellajot_lib::memory::related::RelatedRecord],
    kind: &str,
    id: &str,
) -> Option<&'a stellajot_lib::memory::related::RelatedRecord> {
    items
        .iter()
        .find(|item| item.source_kind == kind && item.source_id == id)
}

#[test]
fn v5_to_v6_migration_keeps_notes_items_attachments_drafts_and_vectors() {
    let dir = tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let db_path = data_dir.join("stellajot.db");
    let (note_id, item_id, attachment_id, draft_id, vector_blob) = {
        let db = Database::open(&db_path, &data_dir).unwrap();
        assert_eq!(db.schema_version().unwrap(), 12);
        let store = AttachmentStore::new(&data_dir).unwrap();
        let note = create_note(&db, "v5-note", "升级前保存的年度人才工作总结便签", "2026-12-20");
        let item = create_item(&db, "v5-item", "升级前待办：汇总各部门数据", "2026-12-20", None);
        let attachment = store
            .add_from_bytes(
                &db,
                "v5-attach",
                AttachmentOwnerInput {
                    draft_id: None,
                    note_id: Some(note.id.clone()),
                },
                b"v5-attachment-bytes",
                "png",
            )
            .unwrap();
        let draft = db
            .save_draft(
                "v5-draft",
                SaveDraftInput {
                    owner_key: "new:quick:2026-12-20".into(),
                    body: "升级前草稿正文".into(),
                    context_json: "{\"day\":\"2026-12-20\"}".into(),
                    local_only: false,
                    base_version: None,
                },
            )
            .unwrap();
        let vector = stellajot_lib::memory::hybrid::encode_embedding(&[0.1f32; 512]);
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute(
                "INSERT INTO memory_vectors(source_kind,source_id,source_version,content_hash,model_id,dim,embedding,updated_at)
                 VALUES('note',?1,1,?2,?3,512,?4,1)",
                rusqlite::params![
                    note.id,
                    sha256_hex(normalize_text(&format!("\n{}", note.body)).as_bytes()),
                    "bge-small-zh-v1.5-int8",
                    vector
                ],
            )
            .unwrap();
        }
        // 模拟旧版 v5 数据库：没有 v6 用户纠偏表与推荐开关，仅保留 v5 向量缓存。
        drop(db);
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "DROP TABLE memory_feedback;
             DROP TABLE memory_topic_overrides;
             DROP TABLE IF EXISTS memory_vector_chunks;
             DROP TABLE IF EXISTS mcp_audit_log;
             DROP TABLE IF EXISTS mcp_write_requests;
             DROP TABLE IF EXISTS mcp_clients;
             DROP TABLE IF EXISTS private_attachments;
             DROP TABLE IF EXISTS private_drafts;
             DROP TABLE IF EXISTS private_notes;
             DROP TABLE IF EXISTS private_vault_meta;
             DELETE FROM schema_migrations WHERE version IN (6, 7, 8, 9, 10, 11, 12);
             DELETE FROM settings WHERE key IN ('memory.recommend_enabled','memory.input_hint_enabled','mcp.enabled','mcp.read_enabled','mcp.write_enabled','mcp.consent_acked_at');
             PRAGMA user_version = 5;",
        )
        .unwrap();
        let version: i64 = conn
            .query_row("SELECT MAX(version) FROM schema_migrations", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, 5);
        (note.id, item.id, attachment.id, draft.id, vector)
    };

    let db = Database::open(&db_path, &data_dir).unwrap();
    assert_eq!(db.schema_version().unwrap(), 12);
    let conn = Connection::open(&db_path).unwrap();
    for table in ["memory_feedback", "memory_topic_overrides"] {
        let exists: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?1",
                rusqlite::params![table],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(exists, 1, "缺少 v6 表 {table}");
    }
    let index: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name='memory_feedback_source'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(index, 1);
    let user_version: i64 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(user_version, 12);

    assert_eq!(
        db.get_setting_json("memory.recommend_enabled").unwrap(),
        Some(serde_json::json!(true))
    );
    assert_eq!(
        db.get_setting_json("memory.input_hint_enabled").unwrap(),
        Some(serde_json::json!(false))
    );
    // 旧记录、附件、草稿与向量缓存均无损保留。
    assert_eq!(
        db.get_note(&note_id).unwrap().body,
        "升级前保存的年度人才工作总结便签"
    );
    assert_eq!(db.get_item(&item_id).unwrap().title, "升级前待办：汇总各部门数据");
    assert_eq!(db.get_attachment(&attachment_id).unwrap().note_id.as_deref(), Some(note_id.as_str()));
    assert_eq!(db.get_draft("new:quick:2026-12-20").unwrap().unwrap().id, draft_id);
    let vectors: i64 = conn
        .query_row("SELECT COUNT(*) FROM memory_vectors", [], |row| row.get(0))
        .unwrap();
    assert_eq!(vectors, 1);
    let stored_blob: Vec<u8> = conn
        .query_row("SELECT embedding FROM memory_vectors WHERE source_kind='note' AND source_id=?1", rusqlite::params![note_id], |row| row.get(0))
        .unwrap();
    assert_eq!(stored_blob, vector_blob);
    // 迁移后基础词法检索立即可用。
    let response = db
        .search(&SearchQuery {
            text: "升级前".into(),
            limit: 20,
            ..Default::default()
        })
        .unwrap();
    assert!(response.hits.iter().any(|hit| hit.source_id == note_id));
}

#[test]
fn viewing_related_records_recalls_related_excludes_self_invalid_and_irrelevant_fragments() {
    let env = Env::new();
    let source = create_note(
        &env.db,
        "p3-rel-source",
        "准备年度人才工作总结，需要汇总各部门数据",
        "2026-12-01",
    );
    let related_note_1 = create_note(
        &env.db,
        "p3-rel-n1",
        "汇总各部门年度数据并梳理激励机制",
        "2026-12-10",
    );
    let related_note_2 = create_note(
        &env.db,
        "p3-rel-n2",
        "年度考核述职安排与人才工作总结",
        "2026-12-12",
    );
    let host = create_note(&env.db, "p3-rel-host", "会议资料", "2026-12-08");
    let attachment = add_ocr_attachment(
        &env,
        "p3-rel",
        &host.id,
        "年度人才工作总结：各部门数据与激励机制",
    );
    let item = create_item(
        &env.db,
        "p3-rel-item",
        "整理年度人才工作总结激励机制",
        "2026-12-09",
        Some(&host.id),
    );

    // 无效候选：已删、不可搜索、版本过期。
    let deleted = create_note(
        &env.db,
        "p3-rel-deleted",
        "已删除的年度人才工作总结各部门数据",
        "2026-12-02",
    );
    let hidden = create_note(
        &env.db,
        "p3-rel-hidden",
        "不可搜索的年度人才工作总结各部门数据",
        "2026-12-03",
    );
    let stale = create_note(
        &env.db,
        "p3-rel-stale",
        "旧版本的年度人才工作总结各部门数据",
        "2026-12-04",
    );
    let stale_version = create_note(
        &env.db,
        "p3-rel-stale-version",
        "旧版本的年度人才工作总结各部门数据",
        "2026-12-04",
    );
    // 无关碎片。
    let pickup = create_note(&env.db, "p3-rel-pickup", "取件码 8-2-1234，放驿站", "2026-12-05");
    let parking = create_note(&env.db, "p3-rel-parking", "车停在 B2-365 地下车库", "2026-12-06");
    let shopping = create_note(
        &env.db,
        "p3-rel-shopping",
        "超市购物清单：买牛奶、鸡蛋",
        "2026-12-07",
    );
    env.index_all();

    db_update_hidden(&env.db, &hidden);
    db_delete(&env.db, &deleted);

    // 修改两份旧便签并注入过期缓存：一份版本相同但 content_hash 不匹配，
    // 一份版本过期；即使缓存未清理，也绝不能召回。
    let old_norm_stale: String = {
        let conn = Connection::open(env.db.path()).unwrap();
        conn.query_row(
            "SELECT normalized FROM search_docs WHERE source_kind='note' AND source_id=?1",
            rusqlite::params![stale.id],
            |row| row.get(0),
        )
        .unwrap()
    };
    let old_blob = stellajot_lib::memory::hybrid::encode_embedding(
        &env.mock
            .embed_passage("旧版本的年度人才工作总结各部门数据")
            .unwrap(),
    );
    let stale_updated = env
        .db
        .update_note(
            "p3-rel-stale-update",
            &stale.id,
            stale.version,
            NotePatch {
                body: Some("改成全新的无关内容：整理书架与旧杂志".into()),
                ..Default::default()
            },
        )
        .unwrap();
    let stale_version_updated = env
        .db
        .update_note(
            "p3-rel-stale-version-update",
            &stale_version.id,
            stale_version.version,
            NotePatch {
                body: Some("改成全新的无关内容：周末去爬山".into()),
                ..Default::default()
            },
        )
        .unwrap();
    assert!(stale_updated.version > stale.version);
    assert!(stale_version_updated.version > stale_version.version);
    {
        let conn = Connection::open(env.db.path()).unwrap();
        let new_norm_version: String = conn
            .query_row(
                "SELECT normalized FROM search_docs WHERE source_kind='note' AND source_id=?1",
                rusqlite::params![stale_version.id],
                |row| row.get(0),
            )
            .unwrap();
        let mut insert = conn
            .prepare(
                "INSERT OR REPLACE INTO memory_vectors(source_kind,source_id,source_version,content_hash,model_id,dim,embedding,updated_at)
                 VALUES('note',?1,?2,?3,?4,512,?5,1)",
            )
            .unwrap();
        // 版本与当前一致，但内容哈希仍是旧正文：必须被 content_hash 校验丢弃。
        insert
            .execute(rusqlite::params![
                stale.id,
                stale_updated.version,
                sha256_hex(old_norm_stale.as_bytes()),
                env.mock.model_id(),
                old_blob
            ])
            .unwrap();
        // 内容哈希与当前投影一致，但向量版本过期：必须被版本校验丢弃。
        insert
            .execute(rusqlite::params![
                stale_version.id,
                stale_version.version,
                sha256_hex(new_norm_version.as_bytes()),
                env.mock.model_id(),
                old_blob
            ])
            .unwrap();
    }

    let response = get_related_records(&env.db, &env.memory, "note", &source.id, Some(5)).unwrap();
    assert!(response.enabled);
    assert!(!response.items.is_empty());
    // 排除自身。
    assert!(find_related(&response.items, "note", &source.id).is_none());
    // 召回相关内容（便签、待办与宿主便签下的附件）。
    let hit_note_1 = find_related(&response.items, "note", &related_note_1.id)
        .expect("应召回相关部门数据便签");
    let hit_note_2 = find_related(&response.items, "note", &related_note_2.id)
        .expect("应召回年度考核便签");
    let hit_attachment = find_related(&response.items, "attachment", &attachment.id)
        .expect("应召回相关附件");
    let hit_item = find_related(&response.items, "item", &item.id).expect("应召回相关待办");
    // 回跳宿主便签、原文片段、日期、版本与出现依据。
    assert_eq!(hit_attachment.note_id.as_deref(), Some(host.id.as_str()));
    assert_eq!(hit_item.note_id.as_deref(), Some(host.id.as_str()));
    assert_eq!(hit_note_1.date.as_deref(), Some("2026-12-10"));
    assert_eq!(hit_note_2.date.as_deref(), Some("2026-12-12"));
    assert_eq!(hit_note_1.snippet, "汇总各部门年度数据并梳理激励机制");
    assert_eq!(hit_note_1.source_version, related_note_1.version);
    assert!(hit_note_1.similarity >= RELATED_THRESHOLD);
    let reason = hit_note_1.reason.as_str();
    assert!(
        reason.contains("共享关键词") || reason.contains("语义相近"),
        "出现依据应说明原因：{reason}"
    );
    // 排除无效候选与无关碎片。
    for (kind, id) in [
        ("note", deleted.id.as_str()),
        ("note", hidden.id.as_str()),
        ("note", stale.id.as_str()),
        ("note", stale_version.id.as_str()),
        ("note", pickup.id.as_str()),
        ("note", parking.id.as_str()),
        ("note", shopping.id.as_str()),
    ] {
        assert!(
            find_related(&response.items, kind, id).is_none(),
            "不应召回无效或无关记录 {kind}:{id}"
        );
    }
    // 按相似度降序排列，且全部通过被动阈值。
    for pair in response.items.windows(2) {
        assert!(pair[0].similarity >= pair[1].similarity);
    }
    assert!(response.items.iter().all(|item| item.similarity >= RELATED_THRESHOLD));

    // 限制条数生效。
    let limited = get_related_records(&env.db, &env.memory, "note", &source.id, Some(2)).unwrap();
    assert_eq!(limited.items.len(), 2);
    assert_eq!(limited.items[0].source_id, response.items[0].source_id);

    // 无关碎片作为源：安静返回空。
    let quiet = get_related_records(&env.db, &env.memory, "note", &shopping.id, Some(5)).unwrap();
    assert!(quiet.enabled);
    assert!(quiet.items.is_empty(), "单条购物清单不应编造关联：{:?}", quiet.items);

    // 源缺失、已删除、不可搜索时直接返回空。
    let missing = get_related_records(&env.db, &env.memory, "note", "missing-note", Some(5)).unwrap();
    assert!(missing.items.is_empty());
    let source_hidden = create_note(
        &env.db,
        "p3-rel-source-hidden",
        "准备年度人才工作总结，需要汇总各部门数据",
        "2026-12-13",
    );
    env.index_all();
    db_update_hidden(&env.db, &source_hidden);
    let hidden_response =
        get_related_records(&env.db, &env.memory, "note", &source_hidden.id, Some(5)).unwrap();
    assert!(hidden_response.items.is_empty());
    env.db
        .delete_note("p3-rel-source-delete", &source.id, source.version)
        .unwrap();
    let deleted_response =
        get_related_records(&env.db, &env.memory, "note", &source.id, Some(5)).unwrap();
    assert!(deleted_response.items.is_empty());
}

fn db_update_hidden(db: &Database, note: &Note) {
    let current = db.get_note(&note.id).unwrap();
    db.update_note(
        &format!("p3-hide-{}", note.id),
        &note.id,
        current.version,
        NotePatch {
            searchable: Some(false),
            ..Default::default()
        },
    )
    .unwrap();
}

fn db_delete(db: &Database, note: &Note) {
    let current = db.get_note(&note.id).unwrap();
    db.delete_note(&format!("p3-del-{}", note.id), &note.id, current.version)
        .unwrap();
}

#[test]
fn recommend_switch_disables_passive_associations_but_keeps_hybrid_search() {
    let env = Env::new();
    env.set_input_hint(true);
    let source = create_note(
        &env.db,
        "p3-switch-source",
        "准备年度人才工作总结，需要汇总各部门数据",
        "2026-12-01",
    );
    let related = create_note(
        &env.db,
        "p3-switch-related",
        "汇总各部门年度数据并梳理激励机制",
        "2026-12-05",
    );
    create_note(
        &env.db,
        "p3-switch-related-2",
        "年度考核述职安排与人才工作总结",
        "2026-12-06",
    );
    env.index_all();

    let before_related =
        get_related_records(&env.db, &env.memory, "note", &source.id, Some(5)).unwrap();
    assert!(before_related.enabled && !before_related.items.is_empty());
    let before_hints = get_input_related_hints(
        &env.db,
        &env.memory,
        "年度人才工作总结",
        Some(&source.id),
        None,
    )
    .unwrap();
    assert!(!before_hints.is_empty());
    let before_clusters = list_memory_clusters(&env.db, &env.memory, None).unwrap();
    assert!(before_clusters.enabled && !before_clusters.clusters.is_empty());
    let status = env.memory.status(&env.db).unwrap();
    assert!(status.recommend_enabled);
    assert!(status.input_hint_enabled);

    // 关闭被动推荐：查看回捞、停笔提示、主题脉络全部安静返回空。
    env.set_recommend(false);
    let status = env.memory.status(&env.db).unwrap();
    assert!(!status.recommend_enabled);
    let related_off =
        get_related_records(&env.db, &env.memory, "note", &source.id, Some(5)).unwrap();
    assert!(!related_off.enabled);
    assert!(related_off.items.is_empty());
    let hints_off = get_input_related_hints(&env.db, &env.memory, "年度人才工作总结", None, None)
        .unwrap();
    assert!(hints_off.is_empty());
    let clusters_off = list_memory_clusters(&env.db, &env.memory, None).unwrap();
    assert!(!clusters_off.enabled);
    assert!(clusters_off.clusters.is_empty());
    assert_eq!(clusters_off.muted_count, 0);

    // 主动混合搜索仍正常使用，不受推荐开关影响。
    let query = SearchQuery {
        text: "年度人才总结".into(),
        limit: 10,
        ..Default::default()
    };
    let (query_vec, model_id) = env
        .memory
        .embed_query_for_search(&env.db, &query.text)
        .expect("关闭推荐不应影响主动检索编码");
    let hybrid = env
        .db
        .search_hybrid(&query, Some(&query_vec), Some(&model_id))
        .unwrap();
    assert_eq!(hybrid.mode, "hybrid");
    assert!(
        hybrid
            .hits
            .iter()
            .any(|hit| hit.source_kind == "note" && hit.source_id == source.id),
        "主动混合搜索应仍能召回原记录：{:?}",
        hybrid.hits
    );
    assert!(hybrid
        .hits
        .iter()
        .any(|hit| hit.source_kind == "note" && hit.source_id == related.id));

    // 重新开启后恢复被动关联。
    env.set_recommend(true);
    let restored =
        get_related_records(&env.db, &env.memory, "note", &source.id, Some(5)).unwrap();
    assert!(restored.enabled && !restored.items.is_empty());

    // 关闭本地记忆增强总开关：主动/被动均由 memory.enabled 控制。
    env.memory.set_enabled(&env.db, "p3-enable-off", false).unwrap();
    let disabled =
        get_related_records(&env.db, &env.memory, "note", &source.id, Some(5)).unwrap();
    assert!(!disabled.enabled && disabled.items.is_empty());
    assert!(env
        .memory
        .embed_query_for_search(&env.db, "年度人才总结")
        .is_none());
}

#[test]
fn dismiss_and_restore_related_persist_across_rebuild_backup_and_uninstall() {
    let env = Env::new();
    let source = create_note(
        &env.db,
        "p3-dismiss-source",
        "准备年度人才工作总结，需要汇总各部门数据",
        "2026-12-01",
    );
    let target = create_note(
        &env.db,
        "p3-dismiss-target",
        "年度考核述职安排与人才工作总结",
        "2026-12-05",
    );
    let extra = create_note(
        &env.db,
        "p3-dismiss-extra",
        "汇总各部门年度数据并梳理激励机制",
        "2026-12-06",
    );
    env.index_all();

    let related = get_related_records(&env.db, &env.memory, "note", &source.id, Some(5)).unwrap();
    assert!(find_related(&related.items, "note", &target.id).is_some());
    let reverse = get_related_records(&env.db, &env.memory, "note", &target.id, Some(5)).unwrap();
    assert!(find_related(&reverse.items, "note", &source.id).is_some());

    // 忽略错误关联：写入 memory_feedback。
    assert!(dismiss_related_record(
        &env.db,
        "p3-dismiss-op-1",
        "note",
        &source.id,
        "note",
        &target.id
    )
    .unwrap());
    assert_eq!(table_count(&env.db, "memory_feedback"), 1);
    // 幂等重放不重复写入。
    assert!(dismiss_related_record(
        &env.db,
        "p3-dismiss-op-1",
        "note",
        &source.id,
        "note",
        &target.id
    )
    .unwrap());
    assert_eq!(table_count(&env.db, "memory_feedback"), 1);

    // 双向屏蔽：(source,target) 与 (target,source) 均不出现。
    let after_dismiss =
        get_related_records(&env.db, &env.memory, "note", &source.id, Some(5)).unwrap();
    assert!(find_related(&after_dismiss.items, "note", &target.id).is_none());
    assert!(find_related(&after_dismiss.items, "note", &extra.id).is_some());
    let reverse_after =
        get_related_records(&env.db, &env.memory, "note", &target.id, Some(5)).unwrap();
    assert!(find_related(&reverse_after.items, "note", &source.id).is_none());

    // 重建索引（清空并重算向量）不删除用户纠偏，忽略继续生效。
    env.memory.rebuild_index(&env.db).unwrap();
    assert_eq!(table_count(&env.db, "memory_vectors"), 0);
    assert_eq!(table_count(&env.db, "memory_feedback"), 1);
    env.index_all();
    let after_rebuild =
        get_related_records(&env.db, &env.memory, "note", &source.id, Some(5)).unwrap();
    assert!(find_related(&after_rebuild.items, "note", &target.id).is_none());

    // 备份必须保留 memory_feedback、剔除 memory_vectors。
    let backup_root = env._dir.path().join("backups");
    let backup = env.db.create_backup(Some(&backup_root)).unwrap();
    assert_eq!(backup.schema_version, 12);
    assert_eq!(backup_table_count(&backup.backup_dir, "memory_vectors"), 0);
    assert_eq!(backup_table_count(&backup.backup_dir, "memory_feedback"), 1);

    // 恢复后忽略仍生效；重新索引后可继续使用主动/被动能力。
    let restore_dir = env._dir.path().join("restored");
    let report = Database::restore_backup(&backup.backup_dir, &restore_dir).unwrap();
    assert_eq!(report.schema_version, 12);
    let restored = Database::open(restore_dir.join("stellajot.db"), &restore_dir).unwrap();
    assert_eq!(table_count(&restored, "memory_feedback"), 1);
    assert_eq!(table_count(&restored, "memory_vectors"), 0);
    let restored_memory = MemoryService::new(&restore_dir);
    let mock = Arc::new(MockSemanticEmbedder::new());
    restored_memory.set_embedder_for_testing(Some(mock.clone()));
    restored_memory.refresh_active(&restored).unwrap();
    loop {
        if restored_memory.run_pending_batch(&restored, 64).unwrap() == 0 {
            break;
        }
    }
    let restored_related =
        get_related_records(&restored, &restored_memory, "note", &source.id, Some(5)).unwrap();
    assert!(find_related(&restored_related.items, "note", &target.id).is_none());
    let restored_reverse =
        get_related_records(&restored, &restored_memory, "note", &target.id, Some(5)).unwrap();
    assert!(find_related(&restored_reverse.items, "note", &source.id).is_none());

    // 撤销忽略：恢复双向关联。
    assert!(restore_related_record(
        &restored,
        "p3-restore-op-1",
        "note",
        &source.id,
        "note",
        &target.id
    )
    .unwrap());
    assert_eq!(table_count(&restored, "memory_feedback"), 0);
    let restored_again =
        get_related_records(&restored, &restored_memory, "note", &source.id, Some(5)).unwrap();
    assert!(find_related(&restored_again.items, "note", &target.id).is_some());
    let reversed_again =
        get_related_records(&restored, &restored_memory, "note", &target.id, Some(5)).unwrap();
    assert!(find_related(&reversed_again.items, "note", &source.id).is_some());
    // 幂等重放不报错。
    assert!(restore_related_record(
        &restored,
        "p3-restore-op-1",
        "note",
        &source.id,
        "note",
        &target.id
    )
    .unwrap());

    // 卸载增强包只清理可重建向量，用户纠偏与主题覆盖仍保留。
    assert!(dismiss_related_record(
        &restored,
        "p3-dismiss-op-2",
        "note",
        &source.id,
        "note",
        &extra.id
    )
    .unwrap());
    assert!(update_memory_cluster(
        &restored,
        "p3-keep-override",
        "topic-keep",
        Some("保留的主题".into()),
        None
    )
    .unwrap());
    restored_memory.uninstall_pack(&restored, "p3-uninstall").unwrap();
    assert_eq!(table_count(&restored, "memory_vectors"), 0);
    assert_eq!(table_count(&restored, "memory_feedback"), 1);
    assert_eq!(table_count(&restored, "memory_topic_overrides"), 1);
}

#[test]
fn input_related_hints_are_opt_in_and_only_return_strong_matches() {
    let env = Env::new();
    let source = create_note(
        &env.db,
        "p3-hint-source",
        "准备年度人才工作总结，需要汇总各部门数据",
        "2026-12-01",
    );
    let related = create_note(
        &env.db,
        "p3-hint-related",
        "汇总各部门年度数据并梳理激励机制",
        "2026-12-05",
    );
    let attachment = add_ocr_attachment(
        &env,
        "p3-hint",
        &source.id,
        "年度人才工作总结：各部门数据与激励机制",
    );
    let own_item = create_item(
        &env.db,
        "p3-hint-item",
        "整理年度人才工作总结激励机制",
        "2026-12-07",
        Some(&source.id),
    );
    let unrelated = create_note(
        &env.db,
        "p3-hint-unrelated",
        "取件码 8-2-1234，放驿站",
        "2026-12-08",
    );
    env.index_all();

    // 默认关闭：即使文本强相关也安静返回空。
    let status = env.memory.status(&env.db).unwrap();
    assert!(!status.input_hint_enabled);
    let default_off =
        get_input_related_hints(&env.db, &env.memory, "年度人才工作总结", None, None).unwrap();
    assert!(default_off.is_empty());

    env.set_input_hint(true);
    let status = env.memory.status(&env.db).unwrap();
    assert!(status.input_hint_enabled);

    let hints =
        get_input_related_hints(&env.db, &env.memory, "年度人才工作总结", None, None).unwrap();
    assert!(!hints.is_empty());
    assert!(hints.len() <= 3);
    assert!(hints.iter().all(|item| item.similarity >= INPUT_HINT_THRESHOLD));
    assert!(hints.iter().all(|item| item.source_id != unrelated.id));
    assert!(find_related(&hints, "note", &source.id).is_some());
    let hints_all =
        get_input_related_hints(&env.db, &env.memory, "年度人才工作总结", None, Some(5)).unwrap();
    assert!(find_related(&hints_all, "note", &related.id).is_some());

    // 排除当前便签及其下属待办/附件。
    let excluded = get_input_related_hints(
        &env.db,
        &env.memory,
        "年度人才工作总结，需要汇总各部门数据",
        Some(&source.id),
        Some(5),
    )
    .unwrap();
    assert!(!excluded.is_empty());
    assert!(find_related(&excluded, "note", &source.id).is_none());
    assert!(find_related(&excluded, "item", &own_item.id).is_none());
    assert!(find_related(&excluded, "attachment", &attachment.id).is_none());
    assert!(find_related(&excluded, "note", &related.id).is_some());

    // 短文本与无关草稿绝不打扰。
    for short in ["", "  ", "年度", "年度人才", "  买牛  "] {
        if char_count(short.trim()) >= 4 {
            continue;
        }
        let none =
            get_input_related_hints(&env.db, &env.memory, short, None, None).unwrap();
        assert!(none.is_empty(), "短文本 {short:?} 不应触发输入提示");
    }
    let irrelevant =
        get_input_related_hints(&env.db, &env.memory, "量子纠缠实验数据", None, None).unwrap();
    assert!(irrelevant.is_empty());

    // 数量限制：默认 3，上限 5。
    let one = get_input_related_hints(&env.db, &env.memory, "年度人才工作总结", None, Some(1))
        .unwrap();
    assert_eq!(one.len(), 1);
    let many = get_input_related_hints(&env.db, &env.memory, "年度人才工作总结", None, Some(99))
        .unwrap();
    assert!(many.len() <= 5 && !many.is_empty());

    // 关闭轻提示开关立即停止返回。
    env.set_input_hint(false);
    let turned_off =
        get_input_related_hints(&env.db, &env.memory, "年度人才工作总结", None, None).unwrap();
    assert!(turned_off.is_empty());
}

#[test]
fn local_topic_clusters_build_timeline_skip_fragments_and_respect_overrides() {
    let env = Env::new();
    // 主题 A：3 条不同逻辑记录的年度人才主题（故意打乱创建日期以验证时间线排序）。
    let note_late = create_note(
        &env.db,
        "p3-cluster-a-late",
        "准备年度人才工作总结",
        "2026-12-05",
    );
    let note_early = create_note(
        &env.db,
        "p3-cluster-a-early",
        "汇总各部门数据与激励机制",
        "2026-12-01",
    );
    let item_mid = create_item(
        &env.db,
        "p3-cluster-a-item",
        "整理年度人才工作总结的述职安排",
        "2026-12-03",
        Some(&note_late.id),
    );
    let attachment = add_ocr_attachment(
        &env,
        "p3-cluster-a",
        &note_early.id,
        "年度人才工作总结各部门数据照片",
    );

    // 单条便签与其自身附件/待办：即使相似，也只算一个逻辑记录，不得成簇。
    let parking_host = create_note(
        &env.db,
        "p3-cluster-parking-host",
        "车停在 B2-365 地下车库",
        "2026-12-02",
    );
    let parking_attachment = add_ocr_attachment(
        &env,
        "p3-cluster-parking",
        &parking_host.id,
        "停车缴费 B2-365 地下车库",
    );
    let parking_item = create_item(
        &env.db,
        "p3-cluster-parking-item",
        "去地下车库取车 B2-365",
        "2026-12-04",
        Some(&parking_host.id),
    );

    // 孤立碎片。
    let pickup = create_note(&env.db, "p3-cluster-pickup", "取件码 8-2-1234，放驿站", "2026-12-02");
    let shopping = create_note(
        &env.db,
        "p3-cluster-shopping",
        "超市购物清单：买牛奶、鸡蛋",
        "2026-12-02",
    );

    // 例会主题：3 条记录，但用户忽略了 M1↔M2，二者永不能进入同一簇。
    let meeting_1 = create_note(&env.db, "p3-cluster-m1", "产品例会纪要", "2026-12-06");
    let meeting_2 = create_note(&env.db, "p3-cluster-m2", "部门例会纪要", "2026-12-07");
    let meeting_3 = create_note(&env.db, "p3-cluster-m3", "评审会会议纪要", "2026-12-08");
    env.index_all();
    assert!(dismiss_related_record(
        &env.db,
        "p3-cluster-dismiss",
        "note",
        &meeting_1.id,
        "note",
        &meeting_2.id
    )
    .unwrap());

    let response = list_memory_clusters(&env.db, &env.memory, None).unwrap();
    assert!(response.enabled);
    assert!(response.clusters.len() >= 2, "应至少形成年度人才与例会两个主题：{:?}", response.clusters);

    // 年度人才簇。
    let annual = response
        .clusters
        .iter()
        .find(|cluster| {
            cluster
                .timeline
                .iter()
                .any(|entry| entry.source_kind == "note" && entry.source_id == note_late.id)
        })
        .expect("应形成年度人才主题簇");
    assert_eq!(annual.record_count, annual.timeline.len() as i64);
    assert!(annual.record_count >= 4, "应包含便签、待办与附件：{annual:?}");
    assert_eq!(annual.todo_count, 1);
    assert_eq!(annual.first_date.as_deref(), Some("2026-12-01"));
    assert_eq!(annual.latest_date.as_deref(), Some("2026-12-05"));
    assert!(!annual.title.is_empty());
    assert!(char_count(&annual.title) <= 18, "自动标题应不超过 18 字：{}", annual.title);
    assert!(annual.latest_updated_at > 0);
    // 时间线按日期升序，包含原文片段、私源类型、宿主便签与待办状态。
    for pair in annual.timeline.windows(2) {
        let left = pair[0].date.as_deref().unwrap_or("9999-99-99");
        let right = pair[1].date.as_deref().unwrap_or("9999-99-99");
        assert!(left <= right, "时间线必须按日期升序：{left} > {right}");
    }
    let timeline_note_early = annual
        .timeline
        .iter()
        .find(|entry| entry.source_kind == "note" && entry.source_id == note_early.id)
        .unwrap();
    assert_eq!(timeline_note_early.date.as_deref(), Some("2026-12-01"));
    assert_eq!(timeline_note_early.snippet, "汇总各部门数据与激励机制");
    assert_eq!(timeline_note_early.note_id.as_deref(), Some(note_early.id.as_str()));
    let timeline_item = annual
        .timeline
        .iter()
        .find(|entry| entry.source_kind == "item" && entry.source_id == item_mid.id)
        .unwrap();
    assert_eq!(timeline_item.status.as_deref(), Some("open"));
    assert_eq!(timeline_item.note_id.as_deref(), Some(note_late.id.as_str()));
    assert_eq!(timeline_item.date.as_deref(), Some("2026-12-03"));
    let timeline_attachment = annual
        .timeline
        .iter()
        .find(|entry| entry.source_kind == "attachment" && entry.source_id == attachment.id)
        .unwrap();
    assert_eq!(timeline_attachment.note_id.as_deref(), Some(note_early.id.as_str()));

    // 孤立碎片与“单条便签+自身附件/待办”的停车主题均不成簇。
    let dropped_ids = [
        parking_host.id.as_str(),
        parking_attachment.id.as_str(),
        parking_item.id.as_str(),
        pickup.id.as_str(),
        shopping.id.as_str(),
    ];
    for cluster in &response.clusters {
        for entry in &cluster.timeline {
            assert!(
                !dropped_ids.contains(&entry.source_id.as_str()),
                "不应把孤立碎片/同一便签自身内容聚成主题：{entry:?}"
            );
        }
    }

    // 被忽略的记录对永不合簇。
    for cluster in &response.clusters {
        let has_1 = cluster
            .timeline
            .iter()
            .any(|entry| entry.source_kind == "note" && entry.source_id == meeting_1.id);
        let has_2 = cluster
            .timeline
            .iter()
            .any(|entry| entry.source_kind == "note" && entry.source_id == meeting_2.id);
        assert!(!(has_1 && has_2), "被忽略的记录对不应进入同一主题：{cluster:?}");
    }
    let meeting_cluster = response
        .clusters
        .iter()
        .find(|cluster| {
            cluster
                .timeline
                .iter()
                .any(|entry| entry.source_id == meeting_3.id)
        })
        .expect("例会主题仍应围绕未被忽略的连边成簇");
    assert!(meeting_cluster.record_count >= 2);

    // 簇按最近活跃日期倒序排列。
    for pair in response.clusters.windows(2) {
        let left = pair[0].latest_date.as_deref().unwrap_or("");
        let right = pair[1].latest_date.as_deref().unwrap_or("");
        assert!(left >= right, "簇应按最近活跃日期倒序：{left} < {right}");
    }

    // 用户改名与隐藏。
    let annual_key = annual.cluster_key.clone();
    let meeting_key = meeting_cluster.cluster_key.clone();
    assert!(update_memory_cluster(
        &env.db,
        "p3-cluster-rename",
        &annual_key,
        Some("年度人才总结".into()),
        None
    )
    .unwrap());
    assert!(update_memory_cluster(
        &env.db,
        "p3-cluster-mute",
        &meeting_key,
        None,
        Some(true)
    )
    .unwrap());
    let after_override = list_memory_clusters(&env.db, &env.memory, None).unwrap();
    let renamed = after_override
        .clusters
        .iter()
        .find(|cluster| cluster.cluster_key == annual_key)
        .expect("改名后主题仍存在");
    assert_eq!(renamed.title, "年度人才总结");
    assert!(after_override
        .clusters
        .iter()
        .all(|cluster| cluster.cluster_key != meeting_key));
    assert_eq!(after_override.muted_count, 1);
    assert_eq!(table_count(&env.db, "memory_topic_overrides"), 2);

    // 重建索引后自定义名称与隐藏继续生效。
    env.memory.rebuild_index(&env.db).unwrap();
    assert_eq!(table_count(&env.db, "memory_vectors"), 0);
    assert_eq!(table_count(&env.db, "memory_topic_overrides"), 2);
    assert_eq!(table_count(&env.db, "memory_feedback"), 1);
    env.index_all();
    let after_rebuild = list_memory_clusters(&env.db, &env.memory, None).unwrap();
    let renamed_after_rebuild = after_rebuild
        .clusters
        .iter()
        .find(|cluster| cluster.cluster_key == annual_key)
        .expect("重建索引后主题键应保持稳定");
    assert_eq!(renamed_after_rebuild.title, "年度人才总结");
    assert!(after_rebuild
        .clusters
        .iter()
        .all(|cluster| cluster.cluster_key != meeting_key));
    assert_eq!(after_rebuild.muted_count, 1);

    // 备份保留主题覆盖与纠偏，恢复后继续生效。
    let backup_root = env._dir.path().join("backups");
    let backup = env.db.create_backup(Some(&backup_root)).unwrap();
    assert_eq!(backup_table_count(&backup.backup_dir, "memory_vectors"), 0);
    assert_eq!(
        backup_table_count(&backup.backup_dir, "memory_topic_overrides"),
        2
    );
    assert_eq!(backup_table_count(&backup.backup_dir, "memory_feedback"), 1);
    let restore_dir = env._dir.path().join("restored-clusters");
    Database::restore_backup(&backup.backup_dir, &restore_dir).unwrap();
    let restored = Database::open(restore_dir.join("stellajot.db"), &restore_dir).unwrap();
    let restored_memory = MemoryService::new(&restore_dir);
    let mock = Arc::new(MockSemanticEmbedder::new());
    restored_memory.set_embedder_for_testing(Some(mock.clone()));
    restored_memory.refresh_active(&restored).unwrap();
    loop {
        if restored_memory.run_pending_batch(&restored, 64).unwrap() == 0 {
            break;
        }
    }
    let restored_clusters = list_memory_clusters(&restored, &restored_memory, None).unwrap();
    let restored_annual = restored_clusters
        .clusters
        .iter()
        .find(|cluster| cluster.cluster_key == annual_key)
        .expect("恢复后自定义主题仍存在");
    assert_eq!(restored_annual.title, "年度人才总结");
    assert!(restored_clusters
        .clusters
        .iter()
        .all(|cluster| cluster.cluster_key != meeting_key));
    assert_eq!(restored_clusters.muted_count, 1);
    // 被忽略的记录对在恢复后继续阻止合簇。
    for cluster in &restored_clusters.clusters {
        let has_1 = cluster
            .timeline
            .iter()
            .any(|entry| entry.source_kind == "note" && entry.source_id == meeting_1.id);
        let has_2 = cluster
            .timeline
            .iter()
            .any(|entry| entry.source_kind == "note" && entry.source_id == meeting_2.id);
        assert!(!(has_1 && has_2));
    }

    // 用户可撤销隐藏与改名（纠正）。
    assert!(update_memory_cluster(
        &restored,
        "p3-cluster-unmute",
        &meeting_key,
        None,
        Some(false)
    )
    .unwrap());
    let unmuted = list_memory_clusters(&restored, &restored_memory, None).unwrap();
    assert!(unmuted
        .clusters
        .iter()
        .any(|cluster| cluster.cluster_key == meeting_key));
    assert_eq!(unmuted.muted_count, 0);
    assert!(update_memory_cluster(
        &restored,
        "p3-cluster-clear-title",
        &annual_key,
        Some(String::new()),
        None
    )
    .unwrap());
    let cleared = list_memory_clusters(&restored, &restored_memory, None).unwrap();
    let cleared_annual = cleared
        .clusters
        .iter()
        .find(|cluster| cluster.cluster_key == annual_key)
        .expect("清除自定义标题后主题仍按自动标题展示");
    assert_ne!(cleared_annual.title, "年度人才总结");
    assert!(char_count(&cleared_annual.title) <= 18);
    // 阈值常量处于预期范围，便于验收审阅。
    assert!(CLUSTER_AVG_LINK_THRESHOLD >= 0.58 && CLUSTER_THRESHOLD >= 0.62);
}

#[test]
fn optional_real_bge_phase3_associations() {
    let Ok(pack_dir) = std::env::var("STELLAJOT_MEMORY_PACK_DIR") else {
        println!("[phase3-real-bge] 未设置 STELLAJOT_MEMORY_PACK_DIR，跳过真实模型验收测试");
        return;
    };
    let pack_dir = PathBuf::from(pack_dir);
    let model = pack_dir.join("model_quantized.onnx");
    let vocab = pack_dir.join("vocab.txt");
    if !model.is_file() || !vocab.is_file() {
        println!(
            "[phase3-real-bge] {} 缺少 model_quantized.onnx 或 vocab.txt，跳过",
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
    let embedder = Arc::new(
        OnnxBgeEmbedder::with_ocr_exe(&model, &vocab, BGE_MODEL_ID, Some(ocr_exe))
            .expect("真实 BGE 模型与词表应可加载"),
    );

    let dir = tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let db = Database::open(data_dir.join("stellajot.db"), &data_dir).unwrap();
    let memory = MemoryService::new(&data_dir);
    memory.set_embedder_for_testing(Some(embedder.clone()));
    memory.set_enabled(&db, "real-p3-enable", true).unwrap();
    db.set_setting("real-p3-hint", "memory.input_hint_enabled", "true")
        .unwrap();

    let source = create_note(
        &db,
        "real-p3-source",
        "准备年度人才工作总结，需要汇总各部门年度数据",
        "2026-12-01",
    );
    let related_1 = create_note(
        &db,
        "real-p3-related-1",
        "请各部门提交年度人才工作总结数据与激励机制说明",
        "2026-12-05",
    );
    let related_2 = create_note(
        &db,
        "real-p3-related-2",
        "年度人才工作总结：汇总各部门年度数据、年度考核与激励机制",
        "2026-12-03",
    );
    let unrelated = create_note(
        &db,
        "real-p3-unrelated",
        "量子纠缠实验数据",
        "2026-12-02",
    );
    loop {
        if memory.run_pending_batch(&db, 64).unwrap() == 0 {
            break;
        }
    }

    let related = get_related_records(&db, &memory, "note", &source.id, Some(5)).unwrap();
    assert!(related.enabled);
    println!(
        "[phase3-real-bge] related: {:?}",
        related
            .items
            .iter()
            .map(|item| (item.source_id.clone(), item.similarity, item.reason.clone()))
            .collect::<Vec<_>>()
    );
    assert!(
        find_related(&related.items, "note", &related_1.id).is_some()
            || find_related(&related.items, "note", &related_2.id).is_some(),
        "真实模型应能回捞相关记录"
    );
    assert!(find_related(&related.items, "note", &source.id).is_none());
    assert!(find_related(&related.items, "note", &unrelated.id).is_none());
    assert!(related.items.iter().all(|item| item.similarity >= RELATED_THRESHOLD));

    let hints = get_input_related_hints(
        &db,
        &memory,
        "准备年度人才工作总结，需要汇总各部门年度数据",
        Some(&source.id),
        Some(3),
    )
    .unwrap();
    println!(
        "[phase3-real-bge] hints: {:?}",
        hints
            .iter()
            .map(|item| (item.source_id.clone(), item.similarity))
            .collect::<Vec<_>>()
    );
    assert!(!hints.is_empty(), "真实模型应能对强相关草稿给出输入轻提示");
    assert!(hints.iter().all(|item| item.similarity >= INPUT_HINT_THRESHOLD));
    assert!(find_related(&hints, "note", &unrelated.id).is_none());
    assert!(find_related(&hints, "note", &source.id).is_none());

    let clusters = list_memory_clusters(&db, &memory, None).unwrap();
    assert!(clusters.enabled);
    println!(
        "[phase3-real-bge] clusters: {}",
        clusters
            .clusters
            .iter()
            .map(|cluster| format!(
                "{} ({} 条, {} ~ {})",
                cluster.title,
                cluster.record_count,
                cluster.first_date.clone().unwrap_or_default(),
                cluster.latest_date.clone().unwrap_or_default()
            ))
            .collect::<Vec<_>>()
            .join("; ")
    );
    let talent_cluster = clusters
        .clusters
        .iter()
        .find(|cluster| {
            cluster.timeline.iter().any(|entry| {
                entry.source_id == source.id
                    || entry.source_id == related_1.id
                    || entry.source_id == related_2.id
            })
        })
        .expect("真实模型应将年度人才相关记录聚成主题");
    assert!(talent_cluster.record_count >= 2);
    for cluster in &clusters.clusters {
        assert!(cluster
            .timeline
            .iter()
            .all(|entry| entry.source_id != unrelated.id));
    }
}
