//! P4 独立加密私密空间端到端验收测试（对照 docs/StellaJot-v0.2-design.md §5、§3、§6 场景 E1-E5）。

use std::path::Path;

use rusqlite::Connection;
use serde_json::json;
use stellajot_lib::mcp::{create_mcp_client, set_mcp_policy, tools::call_tool};
use stellajot_lib::memory::MemoryService;
use stellajot_lib::storage::models::*;
use stellajot_lib::storage::zip_archive::ZipReader;
use stellajot_lib::storage::Database;
use stellajot_lib::util::base64_encode;
use stellajot_lib::vault::VaultService;
use tempfile::tempdir;

fn sample_png_base64() -> String {
    // 1x1 透明 PNG
    let png_bytes: &[u8] = &[
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
        0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f,
        0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x60,
        0x00, 0x02, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00,
        0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ];
    format!("data:image/png;base64,{}", base64_encode(png_bytes))
}

fn contains_bytes(haystack: &[u8], needle: &[u8]) -> bool {
    if needle.is_empty() || haystack.len() < needle.len() {
        return false;
    }
    haystack.windows(needle.len()).any(|w| w == needle)
}

fn collect_all_files(root: &Path, out: &mut Vec<std::path::PathBuf>) {
    if let Ok(entries) = std::fs::read_dir(root) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                collect_all_files(&p, out);
            } else if p.is_file() {
                out.push(p);
            }
        }
    }
}

fn create_ordinary_note(db: &Database, op: &str, body: &str, day: &str) -> Note {
    db.create_note(
        op,
        CreateNoteInput {
            body: body.into(),
            day: Some(day.into()),
            ..Default::default()
        },
    )
    .unwrap()
}

/// 场景 E1：私密草稿、私密正文与私密图片全程加密，绝不落入普通草稿/索引/OCR，磁盘零明文。
#[test]
fn e1_private_vault_draft_note_and_attachment_never_leak_plaintext_to_disk_or_ordinary_tables() {
    let dir = tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let db_path = data_dir.join("stellajot.db");
    let db = Database::open(&db_path, &data_dir).unwrap();
    assert_eq!(db.schema_version().unwrap(), 18);

    let vault = VaultService::new();
    let initial = vault.status(&db).unwrap();
    assert!(!initial.initialized);
    assert!(!initial.unlocked);

    // 写入一条普通草稿，验证私密流程不会改写或吞掉普通草稿。
    let ordinary_draft = db
        .save_draft(
            "op-ord-draft",
            SaveDraftInput {
                owner_key: "new:dock:2026-12-23".into(),
                body: "普通区未提交草稿-必须原位保留".into(),
                context_json: "{}".into(),
                local_only: false,
                base_version: None,
            },
        )
        .unwrap();

    let passphrase = "VaultPassphrase#E1-2026!";
    let init = vault.init_vault(&db, passphrase, Some(3)).unwrap();
    assert!(init.status.initialized);
    assert!(init.status.unlocked);
    assert_eq!(init.status.idle_timeout_min, 3);
    assert!(!init.recovery_key.is_empty());

    let secret_draft_text = "ULTRA_SECRET_DRAFT_9981_银行卡尾号";
    let secret_note_text = "ULTRA_SECRET_NOTE_7742_私人合同密钥";
    let secret_img_name = "secret_passport_photo_8821.png";

    // 保存加密私密草稿 + 加密私密图片
    let pd = vault
        .save_draft(&db, "private:compose", secret_draft_text, Some("coral"))
        .unwrap();
    assert_eq!(pd.body, secret_draft_text);
    assert_eq!(pd.color, "coral");

    let att = vault
        .add_attachment_bytes(
            &db,
            None,
            Some("private:compose"),
            secret_img_name,
            &sample_png_base64(),
        )
        .unwrap();
    assert_eq!(att.original_name, secret_img_name);
    assert_eq!(att.mime_type, "image/png");

    // 预览可正常解密回数据 URL
    let preview = vault.read_attachment_preview(&db, &att.id).unwrap();
    assert!(preview.data_url.starts_with("data:image/png;base64,"));

    // 提交私密便签并转绑草稿图片，自动删除私密草稿
    let note = vault
        .create_note(&db, secret_note_text, Some("blue"), Some("private:compose"))
        .unwrap();
    assert_eq!(note.body, secret_note_text);
    assert_eq!(note.color, "blue");
    assert_eq!(note.attachments.len(), 1);
    assert_eq!(note.attachments[0].id, att.id);
    assert!(vault.get_draft(&db, "private:compose").unwrap().is_none());

    // 再保存一份新的私密草稿留在库中以检验磁盘加密
    let _pd2 = vault
        .save_draft(&db, "private:compose", secret_draft_text, Some("amber"))
        .unwrap();

    // 验证普通表、普通草稿、普通附件、搜索文档、OCR 作业零污染
    let ord_draft_after = db.get_draft("new:dock:2026-12-23").unwrap().unwrap();
    assert_eq!(ord_draft_after.id, ordinary_draft.id);
    assert_eq!(ord_draft_after.body, "普通区未提交草稿-必须原位保留");
    assert_eq!(db.list_drafts().unwrap().len(), 1);
    assert!(db.list_notes(100, 0).unwrap().is_empty());
    assert!(db.list_attachments(None, None).unwrap().is_empty());
    assert!(db.list_pending_ocr_jobs(20).unwrap().is_empty());
    assert!(db
        .search(&SearchQuery {
            text: "ULTRA_SECRET".into(),
            limit: 20,
            ..Default::default()
        })
        .unwrap()
        .hits
        .is_empty());

    // 做一次 WAL checkpoint，确保所有页落盘后扫全目录零明文
    drop(db);
    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);").unwrap();
    }

    let mut files = Vec::new();
    collect_all_files(&data_dir, &mut files);
    assert!(!files.is_empty());
    let forbidden_needles: Vec<&[u8]> = vec![
        secret_draft_text.as_bytes(),
        secret_note_text.as_bytes(),
        secret_img_name.as_bytes(),
        passphrase.as_bytes(),
        init.recovery_key.as_bytes(),
    ];
    for file in &files {
        let bytes = std::fs::read(file).unwrap();
        for needle in &forbidden_needles {
            assert!(
                !contains_bytes(&bytes, needle),
                "磁盘文件 {} 绝不能出现私密明文/口令/恢复密钥",
                file.display()
            );
        }
    }

    // 确认私有加密附件文件以 SJPV1 魔数头落盘在 private_attachments/
    let enc_file = data_dir
        .join("private_attachments")
        .join(format!("{}.enc", att.id));
    assert!(enc_file.is_file());
    let enc_bytes = std::fs::read(&enc_file).unwrap();
    assert!(enc_bytes.starts_with(b"SJPV1"));
}

/// 场景 E2：无论锁定还是解锁，私密空间对 MCP、普通搜索/回收站/导出完全不可见；超时自动锁定。
#[test]
fn e2_private_vault_invisible_to_mcp_and_ordinary_views_and_auto_locks_on_idle() {
    let dir = tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let db_path = data_dir.join("stellajot.db");
    let db = Database::open(&db_path, &data_dir).unwrap();
    let memory = MemoryService::new(&data_dir);
    let vault = VaultService::new();

    create_ordinary_note(&db, "op-ord-1", "普通便签：周会纪要", "2026-12-23");

    let init = vault.init_vault(&db, "StrongVaultKey#2026", Some(1)).unwrap();
    let secret_body = "PRIVATE_CANARY_ALPHA_9090_绝对不可外泄";
    let p_note = vault
        .create_note(&db, secret_body, Some("mint"), None)
        .unwrap();
    let _p_att = vault
        .add_attachment_bytes(
            &db,
            Some(&p_note.id),
            None,
            "PRIVATE_ATTACHMENT_CANARY.png",
            &sample_png_base64(),
        )
        .unwrap();

    // 开放 MCP 读写权限（验证即便 MCP 全部开启且私密空间处于解锁状态，也完全看不到私密数据）
    set_mcp_policy(&db, "op-mcp-pol", true, true, true, None).unwrap();
    let created = create_mcp_client(&db, "op-mcp-cli", "TestAgent", "read_write").unwrap();
    let token = created.token.clone();

    let check_all_mcp_invisible = |label: &str| {
        let calls: Vec<(&str, serde_json::Value)> = vec![
            ("search_notes", json!({ "query": "PRIVATE_CANARY", "includeBody": true })),
            ("get_notes", json!({ "limit": 50 })),
            ("get_tasks", json!({ "limit": 50 })),
            ("get_today_briefing", json!({ "day": "2026-12-23" })),
            ("get_topic_dossier", json!({ "query": "PRIVATE_CANARY" })),
            ("list_topics", json!({ "limit": 20 })),
            ("export_day_markdown", json!({ "day": "2026-12-23" })),
        ];
        for (tool, args) in calls {
            let res = call_tool(&db, Some(&memory), Some(&token), tool, &args).unwrap();
            let dumped = serde_json::to_string(&res).unwrap();
            if tool == "search_notes" {
                assert_eq!(res["count"], json!(0), "[{label}] search_notes 不得命中私密便签");
            }
            assert!(
                !dumped.contains("ALPHA_9090")
                    && !dumped.contains("绝对不可外泄")
                    && !dumped.contains("PRIVATE_ATTACHMENT_CANARY")
                    && !dumped.contains(&p_note.id),
                "[{label}] MCP 工具 {tool} 泄露了私密内容: {dumped}"
            );
        }
    };

    // 1) 解锁状态下检查 MCP 与普通导出
    assert!(vault.is_unlocked());
    check_all_mcp_invisible("unlocked");
    let export_dir = dir.path().join("md_export");
    let _exp = db.export_markdown(&export_dir, true).unwrap();
    let mut exported_files = Vec::new();
    collect_all_files(&export_dir, &mut exported_files);
    for file in &exported_files {
        let content = std::fs::read_to_string(file).unwrap_or_default();
        assert!(
            !content.contains("PRIVATE_CANARY"),
            "普通导出文件 {} 绝不能包含私密内容",
            file.display()
        );
    }
    assert_eq!(vault.list_notes(&db, Some("CANARY"), None, false).unwrap().len(), 1);
    assert_eq!(vault.list_notes(&db, None, Some("mint"), false).unwrap().len(), 1);
    assert_eq!(vault.list_notes(&db, None, Some("coral"), false).unwrap().len(), 0);

    // 2) 软删除进入私密回收站后，普通回收站看不到它；私密回收站可恢复与清空
    vault.delete_note(&db, &p_note.id, p_note.version).unwrap();
    assert!(db.list_trash(100).unwrap().is_empty());
    assert_eq!(vault.list_notes(&db, None, None, true).unwrap().len(), 1);
    vault.restore_note(&db, &p_note.id).unwrap();
    assert_eq!(vault.list_notes(&db, None, None, false).unwrap().len(), 1);

    // 3) 模拟空闲超过 1 分钟自动上锁
    vault.set_last_activity_for_test(1);
    assert!(vault.check_idle_timeout(), "超过空闲阈值应自动上锁");
    assert!(!vault.is_unlocked());

    // 4) 锁定状态下调用读写应一律返回 VAULT_LOCKED，且 status 不泄露条数/明文
    let err = vault.list_notes(&db, None, None, false).unwrap_err();
    assert_eq!(err.code, "VAULT_LOCKED");
    let locked_status = vault.status(&db).unwrap();
    assert!(locked_status.initialized);
    assert!(!locked_status.unlocked);
    check_all_mcp_invisible("locked");

    // 5) 恢复密钥也可解锁
    vault.unlock(&db, &init.recovery_key, true).unwrap();
    assert!(vault.is_unlocked());
    assert_eq!(vault.list_notes(&db, None, None, false).unwrap().len(), 1);
}

/// 场景 E3：跨机迁移恢复（锁定态与解锁态 ZIP 备份均含密文且不含明文/条数，新机离线可用，改密后旧备份仍用旧口令解开）。
#[test]
fn e3_zip_backup_cross_machine_restore_locked_and_unlocked_with_passphrase_and_recovery_key() {
    let dir = tempdir().unwrap();
    let data_dir = dir.path().join("machine_a");
    let db_path = data_dir.join("stellajot.db");
    let db = Database::open(&db_path, &data_dir).unwrap();
    let vault = VaultService::new();

    create_ordinary_note(&db, "op-m1", "普通记录-跨机无损迁移", "2026-12-23");

    let old_pass = "OldMachinePass#2026";
    let new_pass = "NewMachinePass#2027";
    let init = vault.init_vault(&db, old_pass, Some(3)).unwrap();
    let secret_note = vault
        .create_note(&db, "CROSS_MACHINE_SECRET_BODY_5512", Some("amber"), None)
        .unwrap();
    let secret_att = vault
        .add_attachment_bytes(
            &db,
            Some(&secret_note.id),
            None,
            "cross_secret_img.png",
            &sample_png_base64(),
        )
        .unwrap();
    let _secret_draft = vault
        .save_draft(&db, "private:compose", "CROSS_MACHINE_DRAFT_3310", Some("none"))
        .unwrap();

    let backup_root = dir.path().join("backups");

    // 1) 解锁态打单文件 ZIP 备份（含旧口令与旧恢复密钥）
    let zip_unlocked = db.create_backup(Some(&backup_root)).unwrap();
    assert_eq!(zip_unlocked.format, "zip");

    // 校验 ZIP 内的 manifest 不含任何私密明文、私密便签条数或原文件名，仅含不透明 .enc 路径
    {
        let mut zr = ZipReader::open(std::fs::File::open(&zip_unlocked.backup_dir).unwrap()).unwrap();
        let manifest_bytes = zr.read_entry_bytes("backup_manifest.json", 4 * 1024 * 1024).unwrap();
        let manifest_text = String::from_utf8(manifest_bytes).unwrap();
        assert!(!manifest_text.contains("CROSS_MACHINE_SECRET"));
        assert!(!manifest_text.contains("cross_secret_img.png"));
        let manifest: serde_json::Value = serde_json::from_str(&manifest_text).unwrap();
        assert_eq!(
            manifest["noteCount"].as_i64(),
            Some(1),
            "manifest noteCount 只计普通便签，绝不泄露私密条数"
        );
        let pfiles = manifest["privateFiles"].as_array().unwrap();
        assert_eq!(pfiles.len(), 1);
        assert_eq!(
            pfiles[0]["relPath"].as_str(),
            Some(format!("private_attachments/{}.enc", secret_att.id).as_str())
        );
    }

    // 2) 修改口令并锁定后，再打一份锁定态 ZIP 备份
    vault.change_passphrase(&db, old_pass, false, new_pass).unwrap();
    vault.lock();
    assert!(!vault.is_unlocked());
    let zip_locked = db.create_backup(Some(&backup_root)).unwrap();

    // 3) 在“新机器”空目录恢复锁定态 ZIP（完全离线、无原机会话/密钥）
    let machine_b = dir.path().join("machine_b");
    let restore_b = Database::restore_backup(&zip_locked.backup_dir, &machine_b).unwrap();
    assert_eq!(restore_b.schema_version, 18);

    let db_b = Database::open(machine_b.join("stellajot.db"), &machine_b).unwrap();
    // 普通记录立即可用，私密空间默认锁定
    assert_eq!(db_b.list_notes(100, 0).unwrap().len(), 1);
    let vault_b = VaultService::new();
    let st_b = vault_b.status(&db_b).unwrap();
    assert!(st_b.initialized);
    assert!(!st_b.unlocked);

    // 输错口令返回 VAULT_AUTH_FAILED，不破坏数据
    let bad = vault_b.unlock(&db_b, "WrongPassword!", false).unwrap_err();
    assert_eq!(bad.code, "VAULT_AUTH_FAILED");

    // 用新口令解锁：正文、草稿、附件完整恢复
    vault_b.unlock(&db_b, new_pass, false).unwrap();
    let notes_b = vault_b.list_notes(&db_b, None, None, false).unwrap();
    assert_eq!(notes_b.len(), 1);
    assert_eq!(notes_b[0].body, "CROSS_MACHINE_SECRET_BODY_5512");
    assert_eq!(notes_b[0].attachments.len(), 1);
    assert_eq!(notes_b[0].attachments[0].original_name, "cross_secret_img.png");
    let preview_b = vault_b
        .read_attachment_preview(&db_b, &notes_b[0].attachments[0].id)
        .unwrap();
    assert!(preview_b.data_url.starts_with("data:image/png;base64,"));
    assert_eq!(
        vault_b.get_draft(&db_b, "private:compose").unwrap().unwrap().body,
        "CROSS_MACHINE_DRAFT_3310"
    );

    // 锁定后用原恢复密钥同样可解锁（修改口令不使恢复密钥失效）
    vault_b.lock();
    vault_b.unlock(&db_b, &init.recovery_key, true).unwrap();
    assert!(vault_b.is_unlocked());

    // 4) 恢复改密前的旧 ZIP 到 machine_c：仍需用旧口令解锁（独立凭证语义 §5.3）
    let machine_c = dir.path().join("machine_c");
    Database::restore_backup(&zip_unlocked.backup_dir, &machine_c).unwrap();
    let db_c = Database::open(machine_c.join("stellajot.db"), &machine_c).unwrap();
    let vault_c = VaultService::new();
    assert_eq!(
        vault_c.unlock(&db_c, new_pass, false).unwrap_err().code,
        "VAULT_AUTH_FAILED"
    );
    vault_c.unlock(&db_c, old_pass, false).unwrap();
    assert_eq!(vault_c.list_notes(&db_c, None, None, false).unwrap().len(), 1);
}

/// 场景 E4：忘记口令且丢失恢复密钥 -> 重置密钥并清空私密空间，不伤普通记录与旧备份；中断可恢复。
#[test]
fn e4_reset_key_and_wipe_clears_only_private_vault_and_recovers_from_interrupted_wipe() {
    let dir = tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let db_path = data_dir.join("stellajot.db");
    let db = Database::open(&db_path, &data_dir).unwrap();
    let vault = VaultService::new();

    let ord = create_ordinary_note(&db, "op-ord-e4", "普通便签绝对不能被重置误删", "2026-12-23");
    let init = vault.init_vault(&db, "ForgottenPass#1", Some(3)).unwrap();
    let p_note = vault
        .create_note(&db, "OLD_VAULT_SECRET_DATA", Some("coral"), None)
        .unwrap();
    let p_att = vault
        .add_attachment_bytes(
            &db,
            Some(&p_note.id),
            None,
            "old_secret.png",
            &sample_png_base64(),
        )
        .unwrap();
    let _p_draft = vault
        .save_draft(&db, "private:compose", "OLD_DRAFT", None)
        .unwrap();

    // 重置前留一份旧备份（验证重置不会删已有备份，且旧备份恢复后仍用旧密钥）
    let backup_root = dir.path().join("backups");
    let pre_reset_zip = db.create_backup(Some(&backup_root)).unwrap();

    // 1) 版本号不匹配时拒绝重置（防并发/恢复后误操作）
    let st = vault.status(&db).unwrap();
    let conflict = vault
        .reset_and_wipe(&db, st.vault_id.as_deref().unwrap(), st.vault_version + 99)
        .unwrap_err();
    assert_eq!(conflict.code, "VERSION_CONFLICT");

    // 2) 锁定状态下（忘记口令）执行匹配版本的重置
    vault.lock();
    let after = vault
        .reset_and_wipe(&db, st.vault_id.as_deref().unwrap(), st.vault_version)
        .unwrap();
    assert!(!after.initialized);
    assert!(!after.unlocked);
    assert!(!data_dir
        .join("private_attachments")
        .join(format!("{}.enc", p_att.id))
        .exists());

    // 普通便签与旧备份文件完好无损
    assert_eq!(db.get_note(&ord.id).unwrap().body, "普通便签绝对不能被重置误删");
    assert!(Path::new(&pre_reset_zip.backup_dir).is_file());

    // 3) 重新初始化新私密空间：旧口令与旧恢复密钥均不可解锁新空间
    let init2 = vault.init_vault(&db, "BrandNewPass#2", Some(10)).unwrap();
    assert_ne!(init2.status.vault_id, st.vault_id);
    vault.lock();
    assert_eq!(
        vault.unlock(&db, "ForgottenPass#1", false).unwrap_err().code,
        "VAULT_AUTH_FAILED"
    );
    assert_eq!(
        vault.unlock(&db, &init.recovery_key, true).unwrap_err().code,
        "VAULT_AUTH_FAILED"
    );
    vault.unlock(&db, "BrandNewPass#2", false).unwrap();
    assert!(vault.list_notes(&db, None, None, false).unwrap().is_empty());

    // 4) 模拟清空过程中断（reset_state='wiping'），重启调用 reconcile_pending_reset 应补完清理
    let p_note2 = vault
        .create_note(&db, "TEMP_BEFORE_CRASH", None, None)
        .unwrap();
    let p_att2 = vault
        .add_attachment_bytes(
            &db,
            Some(&p_note2.id),
            None,
            "crash.png",
            &sample_png_base64(),
        )
        .unwrap();
    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute(
            "UPDATE private_vault_meta SET reset_state='wiping' WHERE singleton=1",
            [],
        )
        .unwrap();
    }
    let vault_restart = VaultService::new();
    assert!(vault_restart.reconcile_pending_reset(&db).unwrap());
    assert!(!vault_restart.status(&db).unwrap().initialized);
    assert!(!data_dir
        .join("private_attachments")
        .join(format!("{}.enc", p_att2.id))
        .exists());
    // 普通记录依旧不受影响
    assert_eq!(db.get_note(&ord.id).unwrap().body, "普通便签绝对不能被重置误删");

    // 5) 恢复重置前的历史 ZIP 到空目录：旧私密空间仍需用旧口令/旧恢复密钥解锁，而非新口令
    let restored_dir = dir.path().join("restored_pre_reset");
    Database::restore_backup(&pre_reset_zip.backup_dir, &restored_dir).unwrap();
    let db_r = Database::open(restored_dir.join("stellajot.db"), &restored_dir).unwrap();
    let vault_r = VaultService::new();
    assert_eq!(
        vault_r.unlock(&db_r, "BrandNewPass#2", false).unwrap_err().code,
        "VAULT_AUTH_FAILED"
    );
    vault_r.unlock(&db_r, "ForgottenPass#1", false).unwrap();
    let restored_notes = vault_r.list_notes(&db_r, None, None, false).unwrap();
    assert_eq!(restored_notes.len(), 1);
    assert_eq!(restored_notes[0].body, "OLD_VAULT_SECRET_DATA");
}

/// 场景 E5：私密密文损坏或附件被篡改时拒绝解密/拒绝恢复且不删原数据。
#[test]
fn e5_tampered_ciphertext_and_attachment_fail_closed_without_data_loss() {
    let dir = tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let db_path = data_dir.join("stellajot.db");
    let db = Database::open(&db_path, &data_dir).unwrap();
    let vault = VaultService::new();

    let _init = vault.init_vault(&db, "IntegrityPass#2026", Some(3)).unwrap();
    let p_note = vault
        .create_note(&db, "INTEGRITY_PROTECTED_NOTE", None, None)
        .unwrap();
    let p_att = vault
        .add_attachment_bytes(
            &db,
            Some(&p_note.id),
            None,
            "integrity.png",
            &sample_png_base64(),
        )
        .unwrap();

    // 1) 篡改磁盘上 .enc 密文文件：读取预览必须报 VAULT_CORRUPT 且不删除原文件
    let enc_path = data_dir
        .join("private_attachments")
        .join(format!("{}.enc", p_att.id));
    let orig_enc = std::fs::read(&enc_path).unwrap();
    let mut tampered = orig_enc.clone();
    let last_idx = tampered.len() - 1;
    tampered[last_idx] ^= 0xFF;
    std::fs::write(&enc_path, &tampered).unwrap();

    let err = vault.read_attachment_preview(&db, &p_att.id).unwrap_err();
    assert_eq!(err.code, "VAULT_CORRUPT");
    assert!(enc_path.is_file(), "校验失败不得自动删除密文文件");

    // 还原合法密文后应恢复可读
    std::fs::write(&enc_path, &orig_enc).unwrap();
    assert!(vault.read_attachment_preview(&db, &p_att.id).is_ok());

    // 2) 篡改数据库 private_notes 密文字节：解密必须报 VAULT_CORRUPT 且保留密文行
    {
        let conn = Connection::open(&db_path).unwrap();
        let mut ct: Vec<u8> = conn
            .query_row(
                "SELECT ciphertext FROM private_notes WHERE id=?1",
                rusqlite::params![p_note.id],
                |r| r.get(0),
            )
            .unwrap();
        let last = ct.len() - 1;
        ct[last] ^= 0x5A;
        conn.execute(
            "UPDATE private_notes SET ciphertext=?1 WHERE id=?2",
            rusqlite::params![ct, p_note.id],
        )
        .unwrap();
    }
    let err_note = vault.list_notes(&db, None, None, false).unwrap_err();
    assert_eq!(err_note.code, "VAULT_CORRUPT");
    let count: i64 = {
        let conn = Connection::open(&db_path).unwrap();
        conn.query_row("SELECT COUNT(*) FROM private_notes", [], |r| r.get(0))
            .unwrap()
    };
    assert_eq!(count, 1, "认证失败不得静默删除损坏的私密便签");
}

#[test]
fn v021_regenerate_recovery_key_replaces_only_recovery_slot_and_preserves_notes() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("stellajot.db");
    let db = Database::open(&db_path, dir.path()).unwrap();
    let vault = VaultService::new();

    let pass = "VaultPass#2026";
    let init = vault.init_vault(&db, pass, Some(3)).unwrap();
    let note = vault
        .create_note(&db, "REGEN_PRESERVE_BODY", Some("blue"), None)
        .unwrap();

    // 口令错误拒绝重生成
    let bad = vault.regenerate_recovery_key(&db, "WrongPass").unwrap_err();
    assert_eq!(bad.code, "VAULT_AUTH_FAILED");

    // 正确口令重生成恢复密钥：仅递增 vault_version，不删内容
    let regen = vault.regenerate_recovery_key(&db, pass).unwrap();
    assert_ne!(regen.recovery_key, init.recovery_key);
    assert_eq!(regen.status.vault_version, init.status.vault_version + 1);

    // 锁定后：旧恢复密钥失效，新恢复密钥与原口令均可解锁，正文完整
    vault.lock();
    let old_err = vault.unlock(&db, &init.recovery_key, true).unwrap_err();
    assert_eq!(old_err.code, "VAULT_AUTH_FAILED");

    vault.unlock(&db, &regen.recovery_key, true).unwrap();
    let list = vault.list_notes(&db, None, None, false).unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].id, note.id);
    assert_eq!(list[0].body, "REGEN_PRESERVE_BODY");

    vault.lock();
    vault.unlock(&db, pass, false).unwrap();
    assert!(vault.is_unlocked());
}

#[test]
fn vault_attachment_encrypted_annotations_save_read_restore_and_cleanup() {
    let dir = tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let db_path = data_dir.join("stellajot.db");
    let db = Database::open(&db_path, &data_dir).unwrap();
    let vault = VaultService::new();

    let pass = "AnnotVault#2026";
    let _init = vault.init_vault(&db, pass, Some(3)).unwrap();
    let note = vault
        .create_note(&db, "含私密标注截图的记录", Some("blue"), None)
        .unwrap();
    let orig_png = sample_png_base64();
    let att = vault
        .add_attachment_bytes(&db, Some(&note.id), None, "secret-shot.png", &orig_png)
        .unwrap();
    assert_eq!(att.version, 1);
    assert!(!att.has_annotation);
    let session = vault.preview_session(&db, &att.id).unwrap();
    assert!(vault.preview_session_active(session));
    assert!(vault.preview_session(&db, "missing").is_err());

    // 1) 保存加密标注成图与操作栈
    let ann_json = r##"{"version":1,"ops":[{"kind":"redact","color":"#111827","x":2,"y":2,"w":8,"h":8}]}"##;
    let saved = vault
        .save_attachment_annotation(&db, &att.id, 1, &orig_png, ann_json)
        .unwrap();
    assert_eq!(saved.version, 2);
    assert!(saved.has_annotation);

    // 验证磁盘上 .ann.enc 文件存在且为加密格式（以 SJPV1 开头，不含 PNG 明文魔数）
    let att_dir = data_dir.join("private_attachments");
    let ann_files: Vec<_> = std::fs::read_dir(&att_dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().ends_with(".ann.enc"))
        .collect();
    assert_eq!(ann_files.len(), 1);
    let ann_bytes = std::fs::read(ann_files[0].path()).unwrap();
    assert!(ann_bytes.starts_with(b"SJPV1"));
    assert!(!ann_bytes.windows(8).any(|w| w == b"\x89PNG\r\n\x1a\n"));

    // 2) 默认读取返回已标注成图与操作栈，prefer_original=true 返回原图
    let preview = vault
        .read_attachment_preview_with_options(&db, &att.id, false)
        .unwrap();
    assert_eq!(preview.version, 2);
    assert!(preview.has_annotation);
    let actual_ann: serde_json::Value =
        serde_json::from_str(preview.annotations_json.as_deref().unwrap()).unwrap();
    let expected_ann: serde_json::Value = serde_json::from_str(ann_json).unwrap();
    assert_eq!(actual_ann, expected_ann);

    let orig_preview = vault
        .read_attachment_preview_with_options(&db, &att.id, true)
        .unwrap();
    assert_eq!(orig_preview.version, 2);
    assert!(orig_preview.has_annotation);
    assert!(orig_preview.data_url.starts_with("data:image/png;base64,"));

    // 3) 版本冲突与锁定态必须拒绝
    let conflict = vault
        .save_attachment_annotation(&db, &att.id, 1, &orig_png, ann_json)
        .unwrap_err();
    assert_eq!(conflict.code, "VERSION_CONFLICT");

    vault.lock();
    assert!(!vault.preview_session_active(session));
    assert_eq!(vault.preview_session(&db, &att.id).unwrap_err().code, "VAULT_LOCKED");
    let locked_err = vault
        .save_attachment_annotation(&db, &att.id, 2, &orig_png, ann_json)
        .unwrap_err();
    assert_eq!(locked_err.code, "VAULT_LOCKED");

    // 4) 重新解锁后还原原图，旧 .ann.enc 文件必须清理
    vault.unlock(&db, pass, false).unwrap();
    assert!(!vault.preview_session_active(session));
    let cleared = vault.clear_attachment_annotation(&db, &att.id, 2).unwrap();
    assert_eq!(cleared.version, 3);
    assert!(!cleared.has_annotation);
    let remaining_ann: usize = std::fs::read_dir(&att_dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().ends_with(".ann.enc"))
        .count();
    assert_eq!(remaining_ann, 0);

    // 5) 再次保存标注后删除附件，原图与标注密文文件必须一并清理
    let saved2 = vault
        .save_attachment_annotation(&db, &att.id, 3, &orig_png, ann_json)
        .unwrap();
    assert_eq!(saved2.version, 4);
    vault.delete_attachment(&db, &att.id).unwrap();
    let remaining_all: usize = std::fs::read_dir(&att_dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .count();
    assert_eq!(remaining_all, 0);
}

#[test]
fn vault_blind_write_works_while_locked_and_reading_still_requires_unlock() {
    let dir = tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let db_path = data_dir.join("stellajot.db");
    let db = Database::open(&db_path, &data_dir).unwrap();
    let vault = VaultService::new();

    // 1) 未初始化时免解锁写入必须明确拒绝
    let uninit_err = vault
        .quick_create_note(&db, "未初始化私密内容", None, &[])
        .unwrap_err();
    assert_eq!(uninit_err.code, "VAULT_NOT_INITIALIZED");

    // 2) 初始化后立即锁定：can_blind_write 应为 true，且锁定态可直接加密写入文本 + 截图
    let pass = "QuickBlind#2026";
    let _init = vault.init_vault(&db, pass, Some(3)).unwrap();
    vault.lock();
    let locked_status = vault.status(&db).unwrap();
    assert!(locked_status.initialized);
    assert!(!locked_status.unlocked);
    assert!(locked_status.can_blind_write);

    let secret_body = "锁定时快捷写入的私密正文_XYZ_987654";
    let png_b64 = sample_png_base64();
    let quick_res = vault
        .quick_create_note(
            &db,
            secret_body,
            Some("purple"),
            &[stellajot_lib::vault::VaultQuickAttachmentInput {
                file_name: "blind-shot.png".to_string(),
                base64_data: png_b64.clone(),
            }],
        )
        .unwrap();
    assert!(quick_res.sealed);
    // 写入后私密空间必须仍然处于锁定状态，读取严格被拒绝
    assert!(!vault.is_unlocked());
    assert_eq!(
        vault.list_notes(&db, None, None, false).unwrap_err().code,
        "VAULT_LOCKED"
    );

    // 验证磁盘密文与 SQLite 中无明文泄漏，且使用 SJPS1 封印头
    let db_raw = std::fs::read(&db_path).unwrap();
    assert!(!db_raw.windows(secret_body.len()).any(|w| w == secret_body.as_bytes()));
    let att_dir = data_dir.join("private_attachments");
    let enc_files: Vec<_> = std::fs::read_dir(&att_dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .collect();
    assert_eq!(enc_files.len(), 1);
    let enc_bytes = std::fs::read(enc_files[0].path()).unwrap();
    assert!(enc_bytes.starts_with(b"SJPS1"));
    assert!(!enc_bytes.windows(8).any(|w| w == b"\x89PNG\r\n\x1a\n"));

    // 3) 解锁后可正常读取、预览附件、编辑与删除
    vault.unlock(&db, pass, false).unwrap();
    let notes = vault.list_notes(&db, None, None, false).unwrap();
    assert_eq!(notes.len(), 1);
    assert_eq!(notes[0].id, quick_res.id);
    assert_eq!(notes[0].body, secret_body);
    assert_eq!(notes[0].color, "purple");
    assert_eq!(notes[0].attachments.len(), 1);
    assert_eq!(notes[0].attachments[0].original_name, "blind-shot.png");

    let preview = vault
        .read_attachment_preview(&db, &notes[0].attachments[0].id)
        .unwrap();
    assert_eq!(preview.data_url, png_b64);

    // 4) 模拟升级前的旧库（kdf_params_json 无 sealPubkey）：锁定态拒绝，解锁一次自动补齐后即可免解锁写入
    vault.lock();
    {
        let raw_conn = rusqlite::Connection::open(&db_path).unwrap();
        raw_conn
            .execute(
                "UPDATE private_vault_meta SET kdf_params_json='{\"mKib\":19456,\"tCost\":2,\"pCost\":1}' WHERE singleton=1",
                [],
            )
            .unwrap();
    }
    assert!(!vault.status(&db).unwrap().can_blind_write);
    assert_eq!(
        vault
            .quick_create_note(&db, "旧库未补公钥", None, &[])
            .unwrap_err()
            .code,
        "VAULT_BLIND_WRITE_UNAVAILABLE"
    );
    vault.unlock(&db, pass, false).unwrap();
    vault.lock();
    assert!(vault.status(&db).unwrap().can_blind_write);
    let upgraded_write = vault
        .quick_create_note(&db, "自动补齐公钥后的免解锁写入", None, &[])
        .unwrap();
    assert!(upgraded_write.sealed);
    vault.unlock(&db, pass, false).unwrap();
    let all_notes = vault.list_notes(&db, None, None, false).unwrap();
    assert_eq!(all_notes.len(), 2);
    assert!(all_notes.iter().any(|n| n.body == "自动补齐公钥后的免解锁写入"));
}

/// 审计回归 P0-1 & P0-2：私密图片涂鸦标注文件（*.ann.enc）完整纳入加密备份与跨机恢复，且路径遍历 rel_path 被安全边界拒绝。
#[test]
fn audit_p0_private_annotated_backup_roundtrip_and_safe_rel_path() {
    use stellajot_core::storage::resolve_safe_rel_path;

    let dir = tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let db = Database::open(data_dir.join("stellajot.db"), &data_dir).unwrap();
    let vault = VaultService::new();
    let pass = "AuditAnn#2026!";
    vault.init_vault(&db, pass, Some(3)).unwrap();

    let note = vault.create_note(&db, "带标注私密图", None, None).unwrap();
    let att = vault
        .add_attachment_bytes(&db, Some(&note.id), None, "secret.png", &sample_png_base64())
        .unwrap();
    let annotated_png = sample_png_base64();
    let updated = vault
        .save_attachment_annotation(
            &db,
            &att.id,
            att.version,
            &annotated_png,
            r#"[{"kind":"redact","x":0,"y":0,"w":1,"h":1}]"#,
        )
        .unwrap();
    assert!(updated.has_annotation);

    let backup_root = dir.path().join("backups");
    let report = db.create_backup(Some(&backup_root)).unwrap();
    {
        let zr = ZipReader::open(std::fs::File::open(&report.backup_dir).unwrap()).unwrap();
        let names = zr.entry_names().to_vec();
        assert!(
            names.iter().any(|n| n == &format!("private_attachments/{}.enc", att.id)),
            "backup must include original encrypted attachment"
        );
        assert!(
            names
                .iter()
                .any(|n| n.starts_with("private_attachments/") && n.ends_with(".ann.enc")),
            "backup must include annotated encrypted attachment (*.ann.enc)"
        );
    }

    let restored_dir = dir.path().join("restored");
    Database::restore_backup(&report.backup_dir, &restored_dir).unwrap();
    let db2 = Database::open(restored_dir.join("stellajot.db"), &restored_dir).unwrap();
    let vault2 = VaultService::new();
    vault2.unlock(&db2, pass, false).unwrap();
    let preview = vault2.read_attachment_preview(&db2, &att.id).unwrap();
    assert!(preview.has_annotation);
    assert!(preview.data_url.starts_with("data:image/png;base64,"));

    // 清除标注在普通解锁态与盲写记录上均能正常工作
    let cleared = vault2
        .clear_attachment_annotation(&db2, &att.id, updated.version)
        .unwrap();
    assert!(!cleared.has_annotation);

    // P0-2：路径安全边界拒绝 .. / 反斜杠 / 驱动器号 / 控制字符
    assert!(resolve_safe_rel_path(&data_dir, "../escape.txt").is_err());
    assert!(resolve_safe_rel_path(&data_dir, "attachments/../../evil.bin").is_err());
    assert!(resolve_safe_rel_path(&data_dir, r"attachments\foo.png").is_err());
    assert!(resolve_safe_rel_path(&data_dir, "C:evil.txt").is_err());
    assert!(resolve_safe_rel_path(&data_dir, "/abs/path.txt").is_err());
    assert!(resolve_safe_rel_path(&data_dir, "attachments/ok.png").is_ok());
}
