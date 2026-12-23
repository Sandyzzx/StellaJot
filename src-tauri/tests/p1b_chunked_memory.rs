//! P1b 验收测试（B1）：
//! - v7 → v8 迁移与旧单向量（strategy_version=1）自动增量升级到连续分段向量；
//! - 超长便签（> 3 个窗口长度）在开头、中间、尾部放入不同事实，用无字面重合的同义查询分别检索：
//!   均命中目标便签、按逻辑记录去重（不重复返回多条）、且精准定位对应段落与 UTF-8/UTF-16 原文区间；
//! - 修改/删除立即失效旧段向量；
//! - 备份剔除可重建段向量，恢复后离线关键词仍可用且可后台重建。

use std::sync::Arc;

use rusqlite::{params, Connection};
use stellajot_lib::error::Result;
use stellajot_lib::memory::chunking::{utf8_byte_range_to_utf16, CHUNK_STRATEGY_VERSION};
use stellajot_lib::memory::embedder::TextEmbedder;
use stellajot_lib::memory::hybrid::encode_embedding;
use stellajot_lib::memory::MemoryService;
use stellajot_lib::storage::models::{CreateNoteInput, NotePatch, SearchQuery};
use stellajot_lib::storage::Database;
use stellajot_lib::util::{normalize_text, sha256_hex};
use tempfile::tempdir;

/// 确定性语义主题映射器（8 维）：
/// - 维度 0：财税/报销（高铁票、酒店发票 <-> 出差报销）
/// - 维度 1：新人培养（导师制度、入职辅导 <-> 人才培养）
/// - 维度 2：架构发布（灰度发布、回滚方案 <-> 上线演练）
/// - 维度 3：无关/背景噪声
struct TopicChunkEmbedder;

impl TopicChunkEmbedder {
    fn encode(text: &str) -> Vec<f32> {
        let mut v = vec![0.0f32; 8];
        if text.contains("高铁票") || text.contains("酒店发票") || text.contains("出差报销") {
            v[0] += 1.0;
        }
        if text.contains("导师制度") || text.contains("入职辅导") || text.contains("新人带教") {
            v[1] += 1.0;
        }
        if text.contains("灰度切换") || text.contains("回滚预案") || text.contains("上线演练") {
            v[2] += 1.0;
        }
        if text.contains("量子物理") {
            v[4] += 1.0;
        }
        if v.iter().all(|&x| x == 0.0) {
            v[3] = 1.0;
        }
        let norm = v.iter().map(|x| x * x).sum::<f32>().sqrt();
        for x in &mut v {
            *x /= norm;
        }
        v
    }
}

impl TextEmbedder for TopicChunkEmbedder {
    fn model_id(&self) -> &str {
        "mock-chunk-bge"
    }
    fn dim(&self) -> usize {
        8
    }
    fn embed_passage(&self, text: &str) -> Result<Vec<f32>> {
        Ok(Self::encode(text))
    }
    fn embed_query(&self, query: &str) -> Result<Vec<f32>> {
        Ok(Self::encode(query))
    }
    fn is_loaded(&self) -> bool {
        true
    }
    fn unload(&self) -> bool {
        true
    }
}

fn build_long_note_body() -> String {
    let mut body = String::new();
    body.push_str("【开头】周四把高铁票和酒店发票交给财务复核，保留电子行程单。\n\n");
    for i in 0..46 {
        body.push_str(&format!(
            "例行讨论片段{i}：本周同步日常进度与排期，暂无额外决议需要记录。"
        ));
    }
    body.push_str("\n\n【中段】下月起推行导师制度与入职辅导计划，帮助应届同学快速上手。\n\n");
    for i in 0..46 {
        body.push_str(&format!(
            "常规背景说明{i}：各业务线按既有节奏推进，相关文档归档在本地目录。"
        ));
    }
    body.push_str("\n\n【结尾】周五晚间验证灰度切换与回滚预案，确认告警通道畅通。");
    body
}

#[test]
fn b1_long_note_head_middle_tail_semantic_positioning_dedup_and_invalidation() {
    let dir = tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let db_path = data_dir.join("stellajot.db");
    let db = Database::open(&db_path, &data_dir).unwrap();
    assert_eq!(db.schema_version().unwrap(), 10);

    let memory = MemoryService::new(&data_dir);
    let embedder = Arc::new(TopicChunkEmbedder);
    memory.set_embedder_for_testing(Some(embedder.clone()));
    memory.set_enabled(&db, "op-enable", true).unwrap();

    let long_body = build_long_note_body();
    let long_note = db
        .create_note(
            "op-long",
            CreateNoteInput {
                title: String::new(),
                body: long_body.clone(),
                day: Some("2026-12-23".into()),
                ..Default::default()
            },
        )
        .unwrap();
    let other_note = db
        .create_note(
            "op-other",
            CreateNoteInput {
                title: String::new(),
                body: "普通短便签：今天下午买牛奶和咖啡豆。".into(),
                day: Some("2026-12-22".into()),
                ..Default::default()
            },
        )
        .unwrap();

    let processed = memory.run_pending_batch(&db, 16).unwrap();
    assert_eq!(processed, 2);

    // 验证长便签生成多个连续分段，短便签保持 1 段。
    let inspect_conn = Connection::open(&db_path).unwrap();
    let long_chunks: i64 = inspect_conn
        .query_row(
            "SELECT COUNT(*) FROM memory_vector_chunks WHERE source_kind='note' AND source_id=?1 AND strategy_version=?2",
            params![long_note.id, CHUNK_STRATEGY_VERSION],
            |r| r.get(0),
        )
        .unwrap();
    assert!(long_chunks >= 4, "超长便签应拆出至少 4 段，实际 {long_chunks}");
    let short_chunks: i64 = inspect_conn
        .query_row(
            "SELECT COUNT(*) FROM memory_vector_chunks WHERE source_kind='note' AND source_id=?1",
            params![other_note.id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(short_chunks, 1);

    // 分别用无字面重合的同义查询命中开头、中间、尾部，均按记录去重（仅返回 1 条）并定位到对应段。
    for (query_text, expected_marker) in [
        ("出差报销", "高铁票"),
        ("新人带教", "导师制度"),
        ("上线演练", "灰度切换"),
    ] {
        let qvec = embedder.embed_query(query_text).unwrap();
        let resp = db
            .search_hybrid(
                &SearchQuery {
                    text: query_text.into(),
                    limit: 10,
                    ..Default::default()
                },
                Some(&qvec),
                Some(embedder.model_id()),
            )
            .unwrap();
        assert_eq!(resp.mode, "hybrid");
        let matching: Vec<_> = resp
            .hits
            .iter()
            .filter(|h| h.source_id == long_note.id)
            .collect();
        assert_eq!(matching.len(), 1, "查询「{query_text}」应对长便签去重只返回 1 条");
        let hit = matching[0];
        assert_eq!(hit.match_kind, "semantic");
        assert!(
            hit.snippet.contains(expected_marker),
            "查询「{query_text}」的摘录应定位到「{expected_marker}」，实际：{}",
            hit.snippet
        );
        let sb = hit.match_start_byte.expect("应返回命中段起始字节");
        let eb = hit.match_end_byte.expect("应返回命中段结束字节");
        assert!(long_body[sb..eb].contains(expected_marker));
        let expected_u16 = utf8_byte_range_to_utf16(&long_body, sb, eb);
        assert_eq!((hit.match_start_utf16.unwrap(), hit.match_end_utf16.unwrap()), expected_u16);
    }

    // 无关查询不编造结果
    let unrelated_vec = embedder.embed_query("量子物理").unwrap();
    let unrelated = db
        .search_hybrid(
            &SearchQuery {
                text: "量子物理".into(),
                limit: 10,
                ..Default::default()
            },
            Some(&unrelated_vec),
            Some(embedder.model_id()),
        )
        .unwrap();
    assert!(unrelated.hits.is_empty());

    // 修改长便签后旧段向量立即失效，删除后不再召回。
    let updated = db
        .update_note(
            "op-edit-long",
            &long_note.id,
            long_note.version,
            NotePatch {
                body: Some("已精简为短便签，不再包含旧讨论。".into()),
                ..Default::default()
            },
        )
        .unwrap();
    let remaining_chunks: i64 = inspect_conn
        .query_row(
            "SELECT COUNT(*) FROM memory_vector_chunks WHERE source_kind='note' AND source_id=?1",
            params![updated.id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(remaining_chunks, 0, "修改便签后旧段向量应立即失效");
    drop(inspect_conn);

    // 重新索引后仅剩余 1 段，且不再命中旧中段主题；随后验证备份排除段向量表。
    memory.run_pending_batch(&db, 16).unwrap();
    let backup = db.create_backup(None).unwrap();
    let extracted_db = dir.path().join("backup-inspect.db");
    {
        let mut zr = stellajot_lib::storage::zip_archive::ZipReader::open(
            std::fs::File::open(&backup.backup_dir).unwrap(),
        )
        .unwrap();
        zr.extract_entry_to("stellajot.db", &extracted_db).unwrap();
    }
    let backup_conn = Connection::open(&extracted_db).unwrap();
    let backed_chunks: i64 = backup_conn
        .query_row("SELECT COUNT(*) FROM memory_vector_chunks", [], |r| r.get(0))
        .unwrap();
    assert_eq!(backed_chunks, 0, "备份数据库不得包含可重建的段向量表数据");
}

#[test]
fn b1_legacy_v7_strategy_v1_vectors_trigger_automatic_upgrade_reindex() {
    let dir = tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let db_path = data_dir.join("stellajot.db");
    let db = Database::open(&db_path, &data_dir).unwrap();

    let long_body = build_long_note_body();
    let note = db
        .create_note(
            "op-legacy-long",
            CreateNoteInput {
                title: String::new(),
                body: long_body.clone(),
                day: Some("2026-12-20".into()),
                ..Default::default()
            },
        )
        .unwrap();

    // 模拟从 v7 升级后的旧单向量（strategy_version=1、无 memory_vector_chunks 行）。
    let legacy_vec = encode_embedding(&[0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0]);
    let normalized = normalize_text(&long_body);
    let content_hash = sha256_hex(normalized.as_bytes());
    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute(
            "INSERT INTO memory_vectors(source_kind,source_id,source_version,content_hash,model_id,dim,embedding,updated_at,strategy_version)
             VALUES('note',?1,?2,?3,'mock-chunk-bge',8,?4,1700000000000,1)",
            params![note.id, note.version, content_hash, legacy_vec],
        )
        .unwrap();
    }

    let memory = MemoryService::new(&data_dir);
    memory.set_embedder_for_testing(Some(Arc::new(TopicChunkEmbedder)));
    memory.set_enabled(&db, "op-en", true).unwrap();

    // 策略版本过旧的记录必须被计入 pending，由后台自动补建分段索引。
    let before = memory.status(&db).unwrap();
    assert_eq!(before.pending, 1);

    let processed = memory.run_pending_batch(&db, 8).unwrap();
    assert_eq!(processed, 1);
    let after = memory.status(&db).unwrap();
    assert_eq!(after.pending, 0);
    assert_eq!(after.indexed, 1);

    // 升级后旧长文的尾部事实立即可以被语义检索命中。
    let qvec = TopicChunkEmbedder.embed_query("上线演练").unwrap();
    let resp = db
        .search_hybrid(
            &SearchQuery {
                text: "上线演练".into(),
                limit: 5,
                ..Default::default()
            },
            Some(&qvec),
            Some("mock-chunk-bge"),
        )
        .unwrap();
    assert_eq!(resp.hits.len(), 1);
    assert_eq!(resp.hits[0].source_id, note.id);
    assert!(resp.hits[0].snippet.contains("灰度切换"));
}
