//! v0.2 P4：独立加密私密空间（§5）。
//!
//! 密码学与隔离设计（§5.4，参考 OWASP Cryptographic Storage Cheat Sheet）：
//! - 口令与恢复密钥派生：Argon2id v0x13（`m=19456 KiB, t=2, p=1`，参数显式写入元数据，可移植且不依赖机器或 Windows 账户）；
//! - 内容与密钥封装：AES-256-GCM 认证加密 + 随机 96-bit Nonce + 强绑定 AAD（`vault_id` / 记录 ID / 版本）；
//! - 密钥分层：随机 256-bit DEK 仅以密文形式分别被口令 KEK 与恢复密钥 KEK 封装，裸密钥/口令/恢复密钥绝不落盘、不入日志、不进备份；
//! - 会话保护：解锁会话仅驻留内存（`Zeroizing<[u8; 32]>`），锁定/收边/隐藏/锁屏/退出/空闲超时立即清零并递增 `session_token` 使迟到回执失效；
//! - 彻底隔离：独立密文表与 `private_attachments/<uuid>.enc`，绝不进入普通便签、草稿、OCR、全文/向量索引、关联、主题、公开导出、普通历史或 MCP。

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use argon2::{Algorithm, Argon2, Params, Version};
use curve25519_dalek::MontgomeryPoint;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::error::{ApiError, Result};
use crate::storage::attachments::{
    decode_annotation_png, decode_base64_upload, mime_type_for_rel_path, validate_annotations_json,
};
use crate::storage::backup::backup_restore_lock;
use crate::storage::Database;
use crate::util::{base64_encode, now_ms, sha256_hex};

pub const VAULT_FORMAT_VERSION: i64 = 1;
pub const PRIVATE_ATTACHMENTS_DIR: &str = "private_attachments";
const VERIFIER_PLAINTEXT: &[u8] = b"stellajot-private-vault-verifier-v1";
const FILE_MAGIC: &[u8; 5] = b"SJPV1";
/// X25519 + SHA-256 + AES-256-GCM 匿名封印魔数（用于私密空间锁定时免解锁写入；解密严格依赖解锁后的 DEK）。
const SEALED_MAGIC: &[u8; 5] = b"SJPS1";
const MIN_PASSPHRASE_CHARS: usize = 6;
const MAX_PASSPHRASE_CHARS: usize = 256;
const MAX_PRIVATE_BODY_CHARS: usize = 50_000;
const MAX_QUICK_PRIVATE_ATTACHMENTS: usize = 12;

/// OWASP 推荐下限之上的 Argon2id 参数（19 MiB, t=2, p=1），并写入元信息保证跨版本兼容。
const DEFAULT_KDF_M_KIB: u32 = 19_456;
const DEFAULT_KDF_T_COST: u32 = 2;
const DEFAULT_KDF_P_COST: u32 = 1;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct KdfParams {
    m_kib: u32,
    t_cost: u32,
    p_cost: u32,
    /// X25519 公钥（64 字符 hex），仅用于锁定态匿名加密写入，无法用于解密任何内容。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    seal_pubkey: Option<String>,
}

impl Default for KdfParams {
    fn default() -> Self {
        Self {
            m_kib: DEFAULT_KDF_M_KIB,
            t_cost: DEFAULT_KDF_T_COST,
            p_cost: DEFAULT_KDF_P_COST,
            seal_pubkey: None,
        }
    }
}

#[derive(Debug, Clone)]
struct VaultMetaRow {
    #[allow(dead_code)]
    format_version: i64,
    vault_id: String,
    vault_version: i64,
    kdf_params: KdfParams,
    pass_salt: Vec<u8>,
    wrapped_dek_pass: Vec<u8>,
    recovery_salt: Vec<u8>,
    wrapped_dek_recovery: Vec<u8>,
    verifier_blob: Vec<u8>,
    idle_timeout_min: i64,
    reset_state: String,
}

// ---------------------------------------------------------------- DTO

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VaultStatus {
    pub initialized: bool,
    pub unlocked: bool,
    /// 是否支持不解锁直接加密写入（新初始化立即具备；旧库解锁一次后自动补齐公钥）。
    #[serde(default)]
    pub can_blind_write: bool,
    pub vault_id: Option<String>,
    pub vault_version: i64,
    pub session_token: u64,
    pub idle_timeout_min: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultQuickAttachmentInput {
    pub file_name: String,
    pub base64_data: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VaultQuickWriteResult {
    pub id: String,
    pub created_at: i64,
    /// `true` 表示锁定态使用公钥封印写入；`false` 表示已解锁态直接以 DEK 加密写入。
    pub sealed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultInitResult {
    pub status: VaultStatus,
    /// 高熵恢复密钥，仅在初始化时返回一次，绝不落盘或写入日志。
    pub recovery_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PrivateAttachmentInfo {
    pub id: String,
    pub note_id: Option<String>,
    pub draft_owner_key: Option<String>,
    pub original_name: String,
    pub mime_type: String,
    pub size_bytes: i64,
    pub created_at: i64,
    #[serde(default = "default_attachment_version")]
    pub version: i64,
    #[serde(default)]
    pub has_annotation: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PrivateNote {
    pub id: String,
    pub body: String,
    pub color: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub pinned_to_library: bool,
    #[serde(default)]
    pub tags: Vec<String>,
    pub version: i64,
    pub created_at: i64,
    pub updated_at: i64,
    pub deleted_at: Option<i64>,
    pub attachments: Vec<PrivateAttachmentInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PrivateDraft {
    pub owner_key: String,
    pub body: String,
    pub color: String,
    #[serde(default)]
    pub base_version: Option<i64>,
    pub version: i64,
    pub updated_at: i64,
    pub attachments: Vec<PrivateAttachmentInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PrivateAttachmentPreview {
    pub id: String,
    pub original_name: String,
    pub mime_type: String,
    pub data_url: String,
    #[serde(default = "default_attachment_version")]
    pub version: i64,
    #[serde(default)]
    pub has_annotation: bool,
    #[serde(default)]
    pub annotations_json: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NotePayload {
    body: String,
    color: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    pinned_to_library: bool,
    #[serde(default)]
    tags: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DraftPayload {
    body: String,
    color: String,
    #[serde(default)]
    base_version: Option<i64>,
}

fn default_attachment_version() -> i64 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AttachmentMetaPayload {
    original_name: String,
    mime_type: String,
    size_bytes: i64,
    #[serde(default = "default_attachment_version")]
    version: i64,
    #[serde(default)]
    annotated_rel_path: Option<String>,
    #[serde(default)]
    annotated_sha256: Option<String>,
    #[serde(default)]
    annotations_json: Option<String>,
}

// ---------------------------------------------------------------- 内存会话

struct UnlockedSession {
    session_token: u64,
    vault_id: String,
    dek: Zeroizing<[u8; 32]>,
    last_activity_ms: i64,
    idle_timeout_min: i64,
}

pub struct VaultService {
    session: Mutex<Option<UnlockedSession>>,
    token_seq: AtomicU64,
}

impl Default for VaultService {
    fn default() -> Self {
        Self::new()
    }
}

impl VaultService {
    pub fn new() -> Self {
        Self {
            session: Mutex::new(None),
            token_seq: AtomicU64::new(1),
        }
    }

    fn next_token(&self) -> u64 {
        self.token_seq.fetch_add(1, Ordering::SeqCst)
    }

    /// 立即锁定私密空间：释放并清零内存中的 DEK，递增会话令牌使旧回执与迟到请求全部失效（§5.2）。
    /// 返回之前是否处于解锁状态（用于决定是否广播 `vault:locked`）。
    pub fn lock(&self) -> bool {
        let mut guard = self
            .session
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let was_unlocked = guard.take().is_some();
        if was_unlocked {
            let _ = self.next_token();
        }
        was_unlocked
    }

    pub fn is_unlocked(&self) -> bool {
        let _ = self.check_idle_timeout();
        let guard = self
            .session
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.is_some()
    }

    /// 检查空闲超时；若已超时则立即锁定并清零 DEK，返回是否刚刚触发自动锁定。
    pub fn check_idle_timeout(&self) -> bool {
        let mut guard = self
            .session
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(sess) = guard.as_ref() else {
            return false;
        };
        let timeout_ms = sess.idle_timeout_min.clamp(1, 10) * 60 * 1000;
        if now_ms().saturating_sub(sess.last_activity_ms) >= timeout_ms {
            *guard = None;
            let _ = self.next_token();
            return true;
        }
        false
    }

    /// 测试辅助：模拟空闲超时或直接推进上次活动时间戳。
    pub fn set_last_activity_for_test(&self, ts_ms: i64) {
        let mut guard = self
            .session
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(sess) = guard.as_mut() {
            sess.last_activity_ms = ts_ms;
        }
    }

    fn require_unlocked(&self) -> Result<(String, Zeroizing<[u8; 32]>, u64)> {
        let _ = self.check_idle_timeout();
        let mut guard = self
            .session
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(sess) = guard.as_mut() else {
            return Err(ApiError::new(
                "VAULT_LOCKED",
                "私密空间已锁定，请先解锁后再访问。",
            ));
        };
        sess.last_activity_ms = now_ms();
        Ok((
            sess.vault_id.clone(),
            Zeroizing::new(*sess.dek),
            sess.session_token,
        ))
    }

    /// 启动自检：若上次「重置密钥并清空」在清理中途被中断（`reset_state = 'wiping'`），
    /// 启动时自动继续完成清理，绝不残留半清理状态的旧私密数据（§5.3）。
    pub fn reconcile_pending_reset(&self, db: &Database) -> Result<bool> {
        let meta = read_vault_meta(db)?;
        let Some(meta) = meta else {
            return Ok(false);
        };
        if meta.reset_state != "wiping" {
            return Ok(false);
        }
        self.lock();
        purge_vault_tables_and_files(db)?;
        Ok(true)
    }

    /// 查询私密空间状态（锁定态绝不返回私密便签条数或任何内容元数据，§5.2）。
    pub fn status(&self, db: &Database) -> Result<VaultStatus> {
        let _ = self.check_idle_timeout();
        let meta = read_vault_meta(db)?;
        let guard = self
            .session
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match meta {
            None => Ok(VaultStatus {
                initialized: false,
                unlocked: false,
                can_blind_write: false,
                vault_id: None,
                vault_version: 0,
                session_token: 0,
                idle_timeout_min: 3,
            }),
            Some(row) => {
                let unlocked = guard
                    .as_ref()
                    .map(|s| s.vault_id == row.vault_id)
                    .unwrap_or(false);
                let token = if unlocked {
                    guard.as_ref().map(|s| s.session_token).unwrap_or(0)
                } else {
                    0
                };
                let has_seal_pk = row
                    .kdf_params
                    .seal_pubkey
                    .as_deref()
                    .and_then(decode_hex_32)
                    .is_some();
                Ok(VaultStatus {
                    initialized: true,
                    unlocked,
                    can_blind_write: row.reset_state == "ready" && (unlocked || has_seal_pk),
                    vault_id: Some(row.vault_id),
                    vault_version: row.vault_version,
                    session_token: token,
                    idle_timeout_min: row.idle_timeout_min,
                })
            }
        }
    }

    /// 首次初始化独立私密空间：生成 256-bit DEK 与高熵恢复密钥，分别以 Argon2id + AES-256-GCM 封装。
    pub fn init_vault(
        &self,
        db: &Database,
        passphrase: &str,
        idle_timeout_min: Option<i64>,
    ) -> Result<VaultInitResult> {
        validate_passphrase(passphrase)?;
        let idle = validate_idle_timeout(idle_timeout_min.unwrap_or(3))?;
        if read_vault_meta(db)?.is_some() {
            return Err(ApiError::validation("私密空间已经初始化，请直接解锁"));
        }

        let vault_id = uuid::Uuid::new_v4().to_string();
        let dek = Zeroizing::new(random_bytes_32()?);
        let recovery_raw = Zeroizing::new(random_bytes_32()?);
        let recovery_key = format_recovery_key(&recovery_raw);
        let normalized_recovery = normalize_recovery_key(&recovery_key);

        let mut params = KdfParams::default();
        params.seal_pubkey = Some(encode_hex_32(&derive_seal_pubkey(&vault_id, &dek)));
        let pass_salt = random_bytes_16()?;
        let recovery_salt = random_bytes_16()?;

        let pass_kek = derive_kek(passphrase.as_bytes(), &pass_salt, &params)?;
        let rec_kek = derive_kek(normalized_recovery.as_bytes(), &recovery_salt, &params)?;

        let wrapped_dek_pass = aes_encrypt(
            &pass_kek,
            dek.as_slice(),
            format!("stellajot-vault-v1:dek:pass:{vault_id}").as_bytes(),
        )?;
        let wrapped_dek_recovery = aes_encrypt(
            &rec_kek,
            dek.as_slice(),
            format!("stellajot-vault-v1:dek:recovery:{vault_id}").as_bytes(),
        )?;
        let verifier_blob = aes_encrypt(
            &dek,
            VERIFIER_PLAINTEXT,
            format!("stellajot-vault-v1:verifier:{vault_id}").as_bytes(),
        )?;

        let params_json = serde_json::to_string(&params)?;
        let ts = now_ms();
        db.with_tx(|tx| {
            tx.execute(
                "INSERT INTO private_vault_meta(
                   singleton, format_version, vault_id, vault_version,
                   kdf_algorithm, kdf_params_json, pass_salt, wrapped_dek_pass,
                   recovery_salt, wrapped_dek_recovery, verifier_blob,
                   idle_timeout_min, reset_state, created_at, updated_at
                 ) VALUES(1, ?1, ?2, 1, 'argon2id', ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'ready', ?10, ?10)",
                params![
                    VAULT_FORMAT_VERSION,
                    vault_id,
                    params_json,
                    pass_salt.as_slice(),
                    wrapped_dek_pass,
                    recovery_salt.as_slice(),
                    wrapped_dek_recovery,
                    verifier_blob,
                    idle,
                    ts
                ],
            )?;
            Ok(())
        })?;
        std::fs::create_dir_all(db.data_dir().join(PRIVATE_ATTACHMENTS_DIR))?;

        let token = self.next_token();
        {
            let mut guard = self
                .session
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            *guard = Some(UnlockedSession {
                session_token: token,
                vault_id: vault_id.clone(),
                dek,
                last_activity_ms: now_ms(),
                idle_timeout_min: idle,
            });
        }

        Ok(VaultInitResult {
            status: self.status(db)?,
            recovery_key,
        })
    }

    /// 使用口令或恢复密钥解锁私密空间。口令错误绝不修改或清空密文数据（§3.1, §5.2）。
    pub fn unlock(&self, db: &Database, secret: &str, use_recovery_key: bool) -> Result<VaultStatus> {
        let meta = read_vault_meta(db)?
            .ok_or_else(|| ApiError::validation("私密空间尚未初始化，请先设置独立口令"))?;
        if meta.reset_state != "ready" {
            return Err(ApiError::new(
                "VAULT_RESET_PENDING",
                "上次私密空间重置尚未完成，请重新执行清理初始化。",
            ));
        }
        let dek = unwrap_dek_with_secret(&meta, secret, use_recovery_key)?;
        // 兼容升级前初始化的旧库：首次解锁时自动补写 X25519 公钥，不改动 DEK、版本号与旧密文。
        if meta
            .kdf_params
            .seal_pubkey
            .as_deref()
            .and_then(decode_hex_32)
            .is_none()
        {
            let mut upgraded = meta.kdf_params.clone();
            upgraded.seal_pubkey = Some(encode_hex_32(&derive_seal_pubkey(&meta.vault_id, &dek)));
            if let Ok(params_json) = serde_json::to_string(&upgraded) {
                let _ = db.with_tx(|tx| {
                    tx.execute(
                        "UPDATE private_vault_meta SET kdf_params_json=?1 WHERE singleton=1 AND vault_id=?2",
                        params![params_json, meta.vault_id],
                    )?;
                    Ok(())
                });
            }
        }
        let token = self.next_token();
        {
            let mut guard = self
                .session
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            *guard = Some(UnlockedSession {
                session_token: token,
                vault_id: meta.vault_id.clone(),
                dek,
                last_activity_ms: now_ms(),
                idle_timeout_min: meta.idle_timeout_min,
            });
        }
        self.status(db)
    }

    /// 验证当前口令或恢复密钥后更换口令（只更新受保护封装，旧备份仍受当时凭据保护，§5.2）。
    pub fn change_passphrase(
        &self,
        db: &Database,
        current_secret: &str,
        use_recovery_key: bool,
        new_passphrase: &str,
    ) -> Result<VaultStatus> {
        validate_passphrase(new_passphrase)?;
        let meta = read_vault_meta(db)?
            .ok_or_else(|| ApiError::validation("私密空间尚未初始化"))?;
        let dek = unwrap_dek_with_secret(&meta, current_secret, use_recovery_key)?;
        let new_salt = random_bytes_16()?;
        let mut new_params = KdfParams::default();
        new_params.seal_pubkey = Some(encode_hex_32(&derive_seal_pubkey(&meta.vault_id, &dek)));
        let new_kek = derive_kek(new_passphrase.as_bytes(), &new_salt, &new_params)?;
        let new_wrapped = aes_encrypt(
            &new_kek,
            dek.as_slice(),
            format!("stellajot-vault-v1:dek:pass:{}", meta.vault_id).as_bytes(),
        )?;
        let new_params_json = serde_json::to_string(&new_params)?;
        let ts = now_ms();
        db.with_tx(|tx| {
            let changed = tx.execute(
                "UPDATE private_vault_meta
                 SET kdf_params_json=?1, pass_salt=?2, wrapped_dek_pass=?3,
                     vault_version=vault_version+1, updated_at=?4
                 WHERE singleton=1 AND vault_id=?5 AND vault_version=?6",
                params![
                    new_params_json,
                    new_salt.as_slice(),
                    new_wrapped,
                    ts,
                    meta.vault_id,
                    meta.vault_version
                ],
            )?;
            if changed == 0 {
                return Err(ApiError::conflict(meta.vault_version));
            }
            Ok(())
        })?;
        // 用恢复密钥找回访问权限后同步保持当前解锁状态。
        let token = self.next_token();
        {
            let mut guard = self
                .session
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            *guard = Some(UnlockedSession {
                session_token: token,
                vault_id: meta.vault_id,
                dek,
                last_activity_ms: now_ms(),
                idle_timeout_min: meta.idle_timeout_min,
            });
        }
        self.status(db)
    }

    /// 验证当前独立口令后仅重封装恢复密钥槽并递增 `vault_version`（v0.2.1 §1.2）。
    /// 不改动 DEK、密文正文与旧备份凭据；旧恢复密钥对当前库立即失效，新恢复密钥仅返回一次。
    pub fn regenerate_recovery_key(
        &self,
        db: &Database,
        current_passphrase: &str,
    ) -> Result<VaultInitResult> {
        let _ = self.require_unlocked()?;
        let meta = read_vault_meta(db)?
            .ok_or_else(|| ApiError::validation("私密空间尚未初始化"))?;
        let dek = unwrap_dek_with_secret(&meta, current_passphrase, false)?;

        let recovery_raw = Zeroizing::new(random_bytes_32()?);
        let recovery_key = format_recovery_key(&recovery_raw);
        let normalized_recovery = normalize_recovery_key(&recovery_key);
        let new_recovery_salt = random_bytes_16()?;
        let rec_kek = derive_kek(
            normalized_recovery.as_bytes(),
            &new_recovery_salt,
            &meta.kdf_params,
        )?;
        let new_wrapped_recovery = aes_encrypt(
            &rec_kek,
            dek.as_slice(),
            format!("stellajot-vault-v1:dek:recovery:{}", meta.vault_id).as_bytes(),
        )?;
        let ts = now_ms();
        db.with_tx(|tx| {
            let changed = tx.execute(
                "UPDATE private_vault_meta
                 SET recovery_salt=?1, wrapped_dek_recovery=?2,
                     vault_version=vault_version+1, updated_at=?3
                 WHERE singleton=1 AND vault_id=?4 AND vault_version=?5",
                params![
                    new_recovery_salt.as_slice(),
                    new_wrapped_recovery,
                    ts,
                    meta.vault_id,
                    meta.vault_version
                ],
            )?;
            if changed == 0 {
                return Err(ApiError::conflict(meta.vault_version));
            }
            Ok(())
        })?;
        // 刷新当前解锁会话时间戳
        {
            let mut guard = self
                .session
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(sess) = guard.as_mut() {
                if sess.vault_id == meta.vault_id {
                    sess.last_activity_ms = now_ms();
                }
            }
        }
        Ok(VaultInitResult {
            status: self.status(db)?,
            recovery_key,
        })
    }

    pub fn set_idle_timeout(&self, db: &Database, minutes: i64) -> Result<VaultStatus> {
        let minutes = validate_idle_timeout(minutes)?;
        let _ = self.require_unlocked()?;
        db.with_tx(|tx| {
            tx.execute(
                "UPDATE private_vault_meta SET idle_timeout_min=?1, updated_at=?2 WHERE singleton=1",
                params![minutes, now_ms()],
            )?;
            tx.execute(
                "INSERT INTO settings(key, value_json) VALUES('vault.idle_timeout_min', ?1)
                 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
                params![minutes.to_string()],
            )?;
            Ok(())
        })?;
        {
            let mut guard = self
                .session
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(sess) = guard.as_mut() {
                sess.idle_timeout_min = minutes;
                sess.last_activity_ms = now_ms();
            }
        }
        self.status(db)
    }

    /// 重置密钥并清空本机私密空间（§5.3）：
    /// - 与备份/恢复互斥；
    /// - 无需旧口令或恢复密钥即可在双次确认后执行；
    /// - 核对 `expected_vault_id` 与 `expected_vault_version`，变化时停止并要求重新确认；
    /// - 先落盘 `reset_state='wiping'` 保证中断可恢复，仅清空私密表与 `private_attachments/`，
    ///   绝不触碰普通记录、已有备份或用户另存的文件。
    pub fn reset_and_wipe(
        &self,
        db: &Database,
        expected_vault_id: &str,
        expected_vault_version: i64,
    ) -> Result<VaultStatus> {
        let _guard = backup_restore_lock()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        self.lock();
        let meta = read_vault_meta(db)?
            .ok_or_else(|| ApiError::not_found("当前没有已初始化的私密空间"))?;
        if meta.vault_id != expected_vault_id || meta.vault_version != expected_vault_version {
            return Err(ApiError::new(
                "VERSION_CONFLICT",
                "私密空间状态已发生变化，请重新确认后再执行重置。",
            ));
        }

        // 先持久化重置进度标记，若清理中途崩溃，下次启动会继续完成清理（§5.3）。
        db.with_tx(|tx| {
            tx.execute(
                "UPDATE private_vault_meta SET reset_state='wiping', updated_at=?1 WHERE singleton=1",
                params![now_ms()],
            )?;
            Ok(())
        })?;

        purge_vault_tables_and_files(db)?;
        self.status(db)
    }

    // ---------------------------------------------------------------- 私密便签 CRUD & 内存搜索

    pub fn list_notes(
        &self,
        db: &Database,
        query: Option<&str>,
        color: Option<&str>,
        include_trash: bool,
    ) -> Result<Vec<PrivateNote>> {
        let (vault_id, dek, _) = self.require_unlocked()?;
        let rows: Vec<(String, Vec<u8>, i64, i64, i64, Option<i64>)> = db.with_conn(|conn| {
            let sql = if include_trash {
                "SELECT id, ciphertext, version, created_at, updated_at, deleted_at
                 FROM private_notes WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC, id"
            } else {
                "SELECT id, ciphertext, version, created_at, updated_at, deleted_at
                 FROM private_notes WHERE deleted_at IS NULL ORDER BY updated_at DESC, created_at DESC, id"
            };
            let mut stmt = conn.prepare(sql)?;
            let mapped = stmt.query_map([], |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                ))
            })?;
            Ok(mapped.collect::<rusqlite::Result<Vec<_>>>()?)
        })?;

        let needle = query
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(|v| v.to_lowercase());
        let color_filter = color
            .map(str::trim)
            .filter(|v| !v.is_empty() && *v != "all");

        let mut results = Vec::new();
        for (id, ciphertext, version, created_at, updated_at, deleted_at) in rows {
            let payload: NotePayload = decrypt_vault_json(
                &vault_id,
                &dek,
                &ciphertext,
                &note_aad(&vault_id, &id, version),
                "私密便签密文损坏或认证失败",
            )?;
            if let Some(cf) = color_filter {
                if payload.color != cf {
                    continue;
                }
            }
            let attachments = list_decrypted_attachments(db, &vault_id, &dek, Some(&id), None)?;
            if let Some(ref q) = needle {
                let body_match = payload.body.to_lowercase().contains(q);
                let att_match = attachments
                    .iter()
                    .any(|a| a.original_name.to_lowercase().contains(q));
                if !body_match && !att_match {
                    continue;
                }
            }
            results.push(PrivateNote {
                id,
                body: payload.body,
                color: payload.color,
                title: payload.title,
                pinned_to_library: payload.pinned_to_library,
                tags: payload.tags,
                version,
                created_at,
                updated_at,
                deleted_at,
                attachments,
            });
        }
        Ok(results)
    }

    pub fn create_note(
        &self,
        db: &Database,
        body: &str,
        color: Option<&str>,
        draft_owner_key: Option<&str>,
    ) -> Result<PrivateNote> {
        let (vault_id, dek, _) = self.require_unlocked()?;
        let body = body.trim().to_string();
        let has_draft_attachments = if let Some(owner) = draft_owner_key.filter(|v| !v.trim().is_empty()) {
            db.with_conn(|conn| {
                let cnt: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM private_attachments WHERE draft_owner_key=?1 AND deleted_at IS NULL",
                    params![owner],
                    |r| r.get(0),
                )?;
                Ok(cnt > 0)
            })?
        } else {
            false
        };
        if body.is_empty() && !has_draft_attachments {
            return Err(ApiError::validation("请输入私密内容或添加图片后再保存"));
        }
        if body.chars().count() > MAX_PRIVATE_BODY_CHARS {
            return Err(ApiError::validation("私密便签正文超出长度上限"));
        }
        let color = sanitize_color(color.unwrap_or("none"));
        let id = uuid::Uuid::new_v4().to_string();
        let version = 1i64;
        let ts = now_ms();
        let payload = NotePayload {
            body: body.clone(),
            color: color.clone(),
            title: String::new(),
            pinned_to_library: false,
            tags: Vec::new(),
        };
        let ciphertext = encrypt_json(&dek, &payload, &note_aad(&vault_id, &id, version))?;

        let draft_key = draft_owner_key
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_string);

        db.with_tx(|tx| {
            tx.execute(
                "INSERT INTO private_notes(id, ciphertext, version, created_at, updated_at, deleted_at)
                 VALUES(?1, ?2, ?3, ?4, ?4, NULL)",
                params![id, ciphertext, version, ts],
            )?;
            if let Some(ref owner) = draft_key {
                tx.execute(
                    "UPDATE private_attachments SET note_id=?1, draft_owner_key=NULL
                     WHERE draft_owner_key=?2 AND deleted_at IS NULL",
                    params![id, owner],
                )?;
                tx.execute(
                    "DELETE FROM private_drafts WHERE owner_key=?1",
                    params![owner],
                )?;
            }
            Ok(())
        })?;

        let attachments = list_decrypted_attachments(db, &vault_id, &dek, Some(&id), None)?;
        Ok(PrivateNote {
            id,
            body,
            color,
            title: String::new(),
            pinned_to_library: false,
            tags: Vec::new(),
            version,
            created_at: ts,
            updated_at: ts,
            deleted_at: None,
            attachments,
        })
    }

    /// 快捷写入私密便签（含可选图片附件）：
    /// - 已解锁：直接使用当前会话 DEK 加密落库；
    /// - 已锁定：使用 X25519 公钥匿名封印（`SJPS1`）写入，绝不解锁会话、绝不读取或回显既有私密内容；
    /// - 读取/查看/检索/编辑/删除仍严格要求先解锁私密空间。
    pub fn quick_create_note(
        &self,
        db: &Database,
        body: &str,
        color: Option<&str>,
        attachments: &[VaultQuickAttachmentInput],
    ) -> Result<VaultQuickWriteResult> {
        let body = body.trim().to_string();
        if body.is_empty() && attachments.is_empty() {
            return Err(ApiError::validation("请输入私密内容或添加图片后再保存"));
        }
        if body.chars().count() > MAX_PRIVATE_BODY_CHARS {
            return Err(ApiError::validation("私密便签正文超出长度上限"));
        }
        if attachments.len() > MAX_QUICK_PRIVATE_ATTACHMENTS {
            return Err(ApiError::validation(format!(
                "单次最多附带 {MAX_QUICK_PRIVATE_ATTACHMENTS} 张私密图片"
            )));
        }

        let _ = self.check_idle_timeout();
        let meta = read_vault_meta(db)?.ok_or_else(|| {
            ApiError::new(
                "VAULT_NOT_INITIALIZED",
                "私密空间尚未开启，请先在主面板「私密」页设置独立口令",
            )
        })?;
        if meta.reset_state != "ready" {
            return Err(ApiError::new(
                "VAULT_RESET_PENDING",
                "上次私密空间重置尚未完成，请先在主面板完成清理初始化",
            ));
        }

        let unlocked_dek: Option<Zeroizing<[u8; 32]>> = {
            let mut guard = self
                .session
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(sess) = guard.as_mut() {
                if sess.vault_id == meta.vault_id {
                    sess.last_activity_ms = now_ms();
                    Some(Zeroizing::new(*sess.dek))
                } else {
                    None
                }
            } else {
                None
            }
        };

        let sealed_pk: Option<[u8; 32]> = if unlocked_dek.is_some() {
            None
        } else {
            let pk = meta
                .kdf_params
                .seal_pubkey
                .as_deref()
                .and_then(decode_hex_32)
                .ok_or_else(|| {
                    ApiError::new(
                        "VAULT_BLIND_WRITE_UNAVAILABLE",
                        "请先在主面板解锁一次私密空间以启用免解锁写入",
                    )
                })?;
            Some(pk)
        };

        let _guard = backup_restore_lock()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        let color = sanitize_color(color.unwrap_or("none"));
        let note_id = uuid::Uuid::new_v4().to_string();
        let version = 1i64;
        let ts = now_ms();
        let payload = NotePayload {
            body,
            color,
            title: String::new(),
            pinned_to_library: false,
            tags: Vec::new(),
        };
        let note_aad_bytes = note_aad(&meta.vault_id, &note_id, version);
        let note_ciphertext = if let Some(ref dek) = unlocked_dek {
            encrypt_json(dek, &payload, &note_aad_bytes)?
        } else {
            let pk = sealed_pk.expect("sealed_pk verified above");
            seal_encrypt_json(&meta.vault_id, &pk, &payload, &note_aad_bytes)?
        };

        struct PreparedAttachment {
            id: String,
            rel_path: String,
            abs_path: PathBuf,
            meta_ciphertext: Vec<u8>,
            ciphertext_sha256: String,
            ciphertext_bytes: i64,
        }

        let mut prepared: Vec<PreparedAttachment> = Vec::with_capacity(attachments.len());
        let dir = db.data_dir().join(PRIVATE_ATTACHMENTS_DIR);
        if !attachments.is_empty() {
            std::fs::create_dir_all(&dir)?;
        }

        for item in attachments {
            let (raw_bytes, ext) = decode_base64_upload(&item.file_name, &item.base64_data)?;
            let mime_type = mime_type_for_rel_path(&format!("image.{ext}")).to_string();
            if !mime_type.starts_with("image/") {
                return Err(ApiError::validation("私密空间首版仅支持加密图片附件"));
            }
            let att_id = uuid::Uuid::new_v4().to_string();
            let rel_path = format!("{PRIVATE_ATTACHMENTS_DIR}/{att_id}.enc");
            let blob_aad = attachment_blob_aad(&meta.vault_id, &att_id);
            let file_bytes = if let Some(ref dek) = unlocked_dek {
                let encrypted_blob = encrypt_blob(dek, &raw_bytes, &blob_aad)?;
                let mut out = Vec::with_capacity(FILE_MAGIC.len() + encrypted_blob.len());
                out.extend_from_slice(FILE_MAGIC);
                out.extend_from_slice(&encrypted_blob);
                out
            } else {
                let pk = sealed_pk.expect("sealed_pk verified above");
                seal_encrypt(&meta.vault_id, &pk, &raw_bytes, &blob_aad)?
            };
            let ciphertext_sha256 = sha256_hex(&file_bytes);
            let ciphertext_bytes = file_bytes.len() as i64;
            let clean_name = item
                .file_name
                .rsplit(['/', '\\'])
                .next()
                .unwrap_or("image.png")
                .chars()
                .take(120)
                .collect::<String>();
            let meta_payload = AttachmentMetaPayload {
                original_name: if clean_name.is_empty() {
                    "image.png".to_string()
                } else {
                    clean_name
                },
                mime_type,
                size_bytes: raw_bytes.len() as i64,
                version: 1,
                annotated_rel_path: None,
                annotated_sha256: None,
                annotations_json: None,
            };
            let meta_aad = attachment_meta_aad(&meta.vault_id, &att_id);
            let meta_ciphertext = if let Some(ref dek) = unlocked_dek {
                encrypt_json(dek, &meta_payload, &meta_aad)?
            } else {
                let pk = sealed_pk.expect("sealed_pk verified above");
                seal_encrypt_json(&meta.vault_id, &pk, &meta_payload, &meta_aad)?
            };

            let target = dir.join(format!("{att_id}.enc"));
            let tmp = dir.join(format!(".{att_id}.part"));
            if let Err(err) = std::fs::write(&tmp, &file_bytes)
                .and_then(|_| std::fs::rename(&tmp, &target))
            {
                let _ = std::fs::remove_file(&tmp);
                for prev in &prepared {
                    let _ = std::fs::remove_file(&prev.abs_path);
                }
                return Err(ApiError::storage(err));
            }
            prepared.push(PreparedAttachment {
                id: att_id,
                rel_path,
                abs_path: target,
                meta_ciphertext,
                ciphertext_sha256,
                ciphertext_bytes,
            });
        }

        let insert_res = db.with_tx(|tx| {
            tx.execute(
                "INSERT INTO private_notes(id, ciphertext, version, created_at, updated_at, deleted_at)
                 VALUES(?1, ?2, ?3, ?4, ?4, NULL)",
                params![note_id, note_ciphertext, version, ts],
            )?;
            for att in &prepared {
                tx.execute(
                    "INSERT INTO private_attachments(
                       id, note_id, draft_owner_key, rel_path, meta_ciphertext,
                       ciphertext_sha256, ciphertext_bytes, created_at, deleted_at
                     ) VALUES(?1, ?2, NULL, ?3, ?4, ?5, ?6, ?7, NULL)",
                    params![
                        att.id,
                        note_id,
                        att.rel_path,
                        att.meta_ciphertext,
                        att.ciphertext_sha256,
                        att.ciphertext_bytes,
                        ts
                    ],
                )?;
            }
            Ok(())
        });
        if let Err(err) = insert_res {
            for att in &prepared {
                let _ = std::fs::remove_file(&att.abs_path);
            }
            return Err(err);
        }

        Ok(VaultQuickWriteResult {
            id: note_id,
            created_at: ts,
            sealed: unlocked_dek.is_none(),
        })
    }

    pub fn update_note(
        &self,
        db: &Database,
        note_id: &str,
        base_version: i64,
        body: &str,
        color: Option<&str>,
        draft_owner_key: Option<&str>,
    ) -> Result<PrivateNote> {
        let (vault_id, dek, _) = self.require_unlocked()?;
        let body = body.trim().to_string();
        if body.chars().count() > MAX_PRIVATE_BODY_CHARS {
            return Err(ApiError::validation("私密便签正文超出长度上限"));
        }
        let (current_version, created_at, deleted_at): (i64, i64, Option<i64>) = db
            .with_conn(|conn| {
                conn.query_row(
                    "SELECT version, created_at, deleted_at FROM private_notes WHERE id=?1",
                    params![note_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()
                .map_err(ApiError::from)
            })?
            .ok_or_else(|| ApiError::not_found("私密便签不存在"))?;
        if deleted_at.is_some() {
            return Err(ApiError::not_found("私密便签已在私密回收站"));
        }
        if current_version != base_version {
            return Err(ApiError::conflict(current_version));
        }

        let next_ver = current_version.saturating_add(1);
        let color = sanitize_color(color.unwrap_or("none"));
        let ts = now_ms();
        let payload = NotePayload {
            body: body.clone(),
            color: color.clone(),
            title: String::new(),
            pinned_to_library: false,
            tags: Vec::new(),
        };
        let ciphertext = encrypt_json(&dek, &payload, &note_aad(&vault_id, note_id, next_ver))?;
        let draft_key = draft_owner_key
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_string);

        db.with_tx(|tx| {
            let changed = tx.execute(
                "UPDATE private_notes SET ciphertext=?1, version=?2, updated_at=?3
                 WHERE id=?4 AND version=?5 AND deleted_at IS NULL",
                params![ciphertext, next_ver, ts, note_id, base_version],
            )?;
            if changed == 0 {
                return Err(ApiError::conflict(current_version));
            }
            if let Some(ref owner) = draft_key {
                tx.execute(
                    "UPDATE private_attachments SET note_id=?1, draft_owner_key=NULL
                     WHERE draft_owner_key=?2 AND deleted_at IS NULL",
                    params![note_id, owner],
                )?;
                tx.execute(
                    "DELETE FROM private_drafts WHERE owner_key=?1",
                    params![owner],
                )?;
            }
            Ok(())
        })?;

        let attachments = list_decrypted_attachments(db, &vault_id, &dek, Some(note_id), None)?;
        Ok(PrivateNote {
            id: note_id.to_string(),
            body,
            color,
            title: String::new(),
            pinned_to_library: false,
            tags: Vec::new(),
            version: next_ver,
            created_at,
            updated_at: ts,
            deleted_at: None,
            attachments,
        })
    }

    pub fn delete_note(&self, db: &Database, note_id: &str, base_version: i64) -> Result<bool> {
        let (vault_id, dek, _) = self.require_unlocked()?;
        let ts = now_ms();
        db.with_tx(|tx| {
            let row: Option<(Vec<u8>, i64, Option<i64>)> = tx
                .query_row(
                    "SELECT ciphertext, version, deleted_at FROM private_notes WHERE id=?1",
                    params![note_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()?;
            let Some((old_ct, ver, del)) = row else {
                return Err(ApiError::not_found("私密便签不存在"));
            };
            if del.is_some() {
                return Ok(true);
            }
            if ver != base_version {
                return Err(ApiError::conflict(ver));
            }
            let payload: NotePayload = decrypt_vault_json(
                &vault_id,
                &dek,
                &old_ct,
                &note_aad(&vault_id, note_id, ver),
                "私密便签密文损坏或认证失败",
            )?;
            let next_ver = ver.saturating_add(1);
            let new_ct = encrypt_json(&dek, &payload, &note_aad(&vault_id, note_id, next_ver))?;
            tx.execute(
                "UPDATE private_notes SET ciphertext=?1, deleted_at=?2, version=?3, updated_at=?2 WHERE id=?4",
                params![new_ct, ts, next_ver, note_id],
            )?;
            tx.execute(
                "UPDATE private_attachments SET deleted_at=?1 WHERE note_id=?2 AND deleted_at IS NULL",
                params![ts, note_id],
            )?;
            Ok(true)
        })
    }

    pub fn restore_note(&self, db: &Database, note_id: &str) -> Result<bool> {
        let (vault_id, dek, _) = self.require_unlocked()?;
        let ts = now_ms();
        db.with_tx(|tx| {
            let row: Option<(Vec<u8>, i64)> = tx
                .query_row(
                    "SELECT ciphertext, version FROM private_notes WHERE id=?1 AND deleted_at IS NOT NULL",
                    params![note_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            let Some((old_ct, ver)) = row else {
                return Err(ApiError::not_found("私密回收站中未找到该便签"));
            };
            let payload: NotePayload = decrypt_vault_json(
                &vault_id,
                &dek,
                &old_ct,
                &note_aad(&vault_id, note_id, ver),
                "私密便签密文损坏或认证失败",
            )?;
            let next_ver = ver.saturating_add(1);
            let new_ct = encrypt_json(&dek, &payload, &note_aad(&vault_id, note_id, next_ver))?;
            tx.execute(
                "UPDATE private_notes SET ciphertext=?1, deleted_at=NULL, version=?2, updated_at=?3
                 WHERE id=?4 AND deleted_at IS NOT NULL",
                params![new_ct, next_ver, ts, note_id],
            )?;
            tx.execute(
                "UPDATE private_attachments SET deleted_at=NULL WHERE note_id=?1",
                params![note_id],
            )?;
            Ok(true)
        })
    }

    pub fn purge_trash(&self, db: &Database) -> Result<i64> {
        let (vault_id, dek, _) = self.require_unlocked()?;
        let mut removed_rel_paths: Vec<String> = Vec::new();
        let purged = db.with_tx(|tx| {
            {
                let mut stmt = tx.prepare(
                    "SELECT id, rel_path, meta_ciphertext FROM private_attachments
                     WHERE deleted_at IS NOT NULL OR note_id IN (SELECT id FROM private_notes WHERE deleted_at IS NOT NULL)",
                )?;
                let rows = stmt.query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, Vec<u8>>(2)?,
                    ))
                })?;
                for row in rows {
                    let (id, rel, meta_ct) = row?;
                    removed_rel_paths.push(rel);
                    if let Ok(meta) = decrypt_vault_json::<AttachmentMetaPayload>(
                        &vault_id,
                        &dek,
                        &meta_ct,
                        &attachment_meta_aad(&vault_id, &id),
                        "",
                    ) {
                        if let Some(ann_rel) = meta.annotated_rel_path {
                            removed_rel_paths.push(ann_rel);
                        }
                    }
                }
            }
            tx.execute(
                "DELETE FROM private_attachments
                 WHERE deleted_at IS NOT NULL OR note_id IN (SELECT id FROM private_notes WHERE deleted_at IS NOT NULL)",
                [],
            )?;
            let notes = tx.execute("DELETE FROM private_notes WHERE deleted_at IS NOT NULL", [])?;
            Ok(notes as i64)
        })?;
        for rel in removed_rel_paths {
            if let Ok(abs) = private_attachment_abs(db.data_dir(), &rel) {
                if abs.is_file() {
                    let _ = std::fs::remove_file(abs);
                }
            }
        }
        Ok(purged)
    }

    // ---------------------------------------------------------------- 加密草稿（绝不写普通 drafts/localStorage）

    pub fn save_draft(
        &self,
        db: &Database,
        owner_key: &str,
        body: &str,
        color: Option<&str>,
    ) -> Result<PrivateDraft> {
        self.save_draft_with_base(db, owner_key, body, color, None)
    }

    pub fn save_draft_with_base(
        &self,
        db: &Database,
        owner_key: &str,
        body: &str,
        color: Option<&str>,
        base_version: Option<i64>,
    ) -> Result<PrivateDraft> {
        let (vault_id, dek, _) = self.require_unlocked()?;
        let owner_key = owner_key.trim();
        if owner_key.is_empty() || owner_key.len() > 120 {
            return Err(ApiError::validation("私密草稿标识无效"));
        }
        if body.chars().count() > MAX_PRIVATE_BODY_CHARS {
            return Err(ApiError::validation("私密草稿过长"));
        }
        let color = sanitize_color(color.unwrap_or("none"));
        let ts = now_ms();
        let existing_ver: i64 = db.with_conn(|conn| {
            Ok(conn
                .query_row(
                    "SELECT version FROM private_drafts WHERE owner_key=?1",
                    params![owner_key],
                    |r| r.get(0),
                )
                .optional()?
                .unwrap_or(0))
        })?;
        let next_ver = existing_ver.saturating_add(1);
        let payload = DraftPayload {
            body: body.to_string(),
            color: color.clone(),
            base_version,
        };
        let ciphertext = encrypt_json(&dek, &payload, &draft_aad(&vault_id, owner_key, next_ver))?;
        db.with_tx(|tx| {
            tx.execute(
                "INSERT INTO private_drafts(owner_key, ciphertext, version, updated_at)
                 VALUES(?1, ?2, ?3, ?4)
                 ON CONFLICT(owner_key) DO UPDATE SET
                   ciphertext=excluded.ciphertext, version=excluded.version, updated_at=excluded.updated_at",
                params![owner_key, ciphertext, next_ver, ts],
            )?;
            Ok(())
        })?;
        let attachments = list_decrypted_attachments(db, &vault_id, &dek, None, Some(owner_key))?;
        Ok(PrivateDraft {
            owner_key: owner_key.to_string(),
            body: body.to_string(),
            color,
            base_version,
            version: next_ver,
            updated_at: ts,
            attachments,
        })
    }

    pub fn get_draft(&self, db: &Database, owner_key: &str) -> Result<Option<PrivateDraft>> {
        let (vault_id, dek, _) = self.require_unlocked()?;
        let row: Option<(Vec<u8>, i64, i64)> = db.with_conn(|conn| {
            Ok(conn
                .query_row(
                    "SELECT ciphertext, version, updated_at FROM private_drafts WHERE owner_key=?1",
                    params![owner_key],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()?)
        })?;
        let Some((ciphertext, version, updated_at)) = row else {
            return Ok(None);
        };
        let payload: DraftPayload = decrypt_json(
            &dek,
            &ciphertext,
            &draft_aad(&vault_id, owner_key, version),
            "私密草稿密文损坏或认证失败",
        )?;
        let attachments = list_decrypted_attachments(db, &vault_id, &dek, None, Some(owner_key))?;
        Ok(Some(PrivateDraft {
            owner_key: owner_key.to_string(),
            body: payload.body,
            color: payload.color,
            base_version: payload.base_version,
            version,
            updated_at,
            attachments,
        }))
    }

    pub fn delete_draft(&self, db: &Database, owner_key: &str) -> Result<bool> {
        let (vault_id, dek, _) = self.require_unlocked()?;
        let mut removed_files = Vec::new();
        db.with_tx(|tx| {
            {
                let mut stmt = tx.prepare(
                    "SELECT id, rel_path, meta_ciphertext FROM private_attachments WHERE draft_owner_key=?1",
                )?;
                let rows = stmt.query_map(params![owner_key], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, Vec<u8>>(2)?,
                    ))
                })?;
                for row in rows {
                    let (id, rel, meta_ct) = row?;
                    removed_files.push(rel);
                    if let Ok(meta) = decrypt_vault_json::<AttachmentMetaPayload>(
                        &vault_id,
                        &dek,
                        &meta_ct,
                        &attachment_meta_aad(&vault_id, &id),
                        "",
                    ) {
                        if let Some(ann_rel) = meta.annotated_rel_path {
                            removed_files.push(ann_rel);
                        }
                    }
                }
            }
            tx.execute(
                "DELETE FROM private_attachments WHERE draft_owner_key=?1",
                params![owner_key],
            )?;
            tx.execute("DELETE FROM private_drafts WHERE owner_key=?1", params![owner_key])?;
            Ok(())
        })?;
        for rel in removed_files {
            if let Ok(abs) = private_attachment_abs(db.data_dir(), &rel) {
                if abs.is_file() {
                    let _ = std::fs::remove_file(abs);
                }
            }
        }
        Ok(true)
    }

    // ---------------------------------------------------------------- 加密图片附件（不走 OCR / 普通附件表）

    pub fn add_attachment_bytes(
        &self,
        db: &Database,
        note_id: Option<&str>,
        draft_owner_key: Option<&str>,
        file_name: &str,
        base64_data: &str,
    ) -> Result<PrivateAttachmentInfo> {
        let (vault_id, dek, _) = self.require_unlocked()?;
        let note_id = note_id.map(str::trim).filter(|v| !v.is_empty());
        let draft_owner_key = draft_owner_key.map(str::trim).filter(|v| !v.is_empty());
        if note_id.is_some() == draft_owner_key.is_some() {
            return Err(ApiError::validation("私密附件必须归属于单条私密便签或私密草稿"));
        }
        let (raw_bytes, ext) = decode_base64_upload(file_name, base64_data)?;
        let mime_type = mime_type_for_rel_path(&format!("image.{ext}")).to_string();
        if !mime_type.starts_with("image/") {
            return Err(ApiError::validation("私密空间首版仅支持加密图片附件"));
        }

        // 若绑定草稿且草稿行尚不存在，自动建立空加密草稿占位（不触碰普通草稿）。
        if let Some(owner) = draft_owner_key {
            let exists: bool = db.with_conn(|conn| {
                Ok(conn
                    .query_row(
                        "SELECT 1 FROM private_drafts WHERE owner_key=?1",
                        params![owner],
                        |r| r.get::<_, i64>(0),
                    )
                    .optional()?
                    .is_some())
            })?;
            if !exists {
                let _ = self.save_draft(db, owner, "", Some("none"))?;
            }
        }

        let att_id = uuid::Uuid::new_v4().to_string();
        let rel_path = format!("{PRIVATE_ATTACHMENTS_DIR}/{att_id}.enc");
        let encrypted_blob = encrypt_blob(
            &dek,
            &raw_bytes,
            &attachment_blob_aad(&vault_id, &att_id),
        )?;
        let mut file_bytes = Vec::with_capacity(FILE_MAGIC.len() + encrypted_blob.len());
        file_bytes.extend_from_slice(FILE_MAGIC);
        file_bytes.extend_from_slice(&encrypted_blob);
        let ciphertext_sha256 = sha256_hex(&file_bytes);
        let ciphertext_bytes = file_bytes.len() as i64;

        let clean_name = file_name
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or("image.png")
            .chars()
            .take(120)
            .collect::<String>();
        let meta_payload = AttachmentMetaPayload {
            original_name: clean_name.clone(),
            mime_type: mime_type.clone(),
            size_bytes: raw_bytes.len() as i64,
            version: 1,
            annotated_rel_path: None,
            annotated_sha256: None,
            annotations_json: None,
        };
        let meta_ciphertext = encrypt_json(
            &dek,
            &meta_payload,
            &attachment_meta_aad(&vault_id, &att_id),
        )?;

        let dir = db.data_dir().join(PRIVATE_ATTACHMENTS_DIR);
        std::fs::create_dir_all(&dir)?;
        let target = dir.join(format!("{att_id}.enc"));
        let tmp = dir.join(format!(".{att_id}.part"));
        std::fs::write(&tmp, &file_bytes)?;
        if let Err(err) = std::fs::rename(&tmp, &target) {
            let _ = std::fs::remove_file(&tmp);
            return Err(ApiError::storage(err));
        }

        let ts = now_ms();
        let insert_res = db.with_tx(|tx| {
            tx.execute(
                "INSERT INTO private_attachments(
                   id, note_id, draft_owner_key, rel_path, meta_ciphertext,
                   ciphertext_sha256, ciphertext_bytes, created_at, deleted_at
                 ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL)",
                params![
                    att_id,
                    note_id,
                    draft_owner_key,
                    rel_path,
                    meta_ciphertext,
                    ciphertext_sha256,
                    ciphertext_bytes,
                    ts
                ],
            )?;
            Ok(())
        });
        if let Err(err) = insert_res {
            let _ = std::fs::remove_file(&target);
            return Err(err);
        }

        Ok(PrivateAttachmentInfo {
            id: att_id,
            note_id: note_id.map(str::to_string),
            draft_owner_key: draft_owner_key.map(str::to_string),
            original_name: clean_name,
            mime_type,
            size_bytes: raw_bytes.len() as i64,
            created_at: ts,
            version: 1,
            has_annotation: false,
        })
    }

    /// 窗口创建只验证附件归属和会话。完整密文由预览窗读取一次。
    pub fn preview_session(&self, db: &Database, attachment_id: &str) -> Result<u64> {
        let (_, _, token) = self.require_unlocked()?;
        let exists: bool = db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM private_attachments WHERE id=?1 AND deleted_at IS NULL)",
                params![attachment_id],
                |row| row.get(0),
            )?)
        })?;
        if !exists {
            return Err(ApiError::not_found("私密附件不存在或已删除"));
        }
        Ok(token)
    }

    pub fn preview_session_active(&self, token: u64) -> bool {
        self.session.lock().unwrap_or_else(|p| p.into_inner())
            .as_ref().is_some_and(|s| s.session_token == token)
    }

    pub fn read_attachment_preview(
        &self,
        db: &Database,
        attachment_id: &str,
    ) -> Result<PrivateAttachmentPreview> {
        self.read_attachment_preview_with_options(db, attachment_id, false)
    }

    /// 返回当前已解锁私密会话的短时随机令牌（供鸿蒙 `__media/vault` 二进制流绑定会话，锁定瞬间失效）。
    pub fn current_session_token(&self) -> Option<u64> {
        let guard = self.session.lock().ok()?;
        guard.as_ref().map(|s| s.session_token)
    }

    /// 零 Base64 私密附件解密字节流（用于鸿蒙 `WebSchemeHandler /__media/vault/<id>`）。
    /// 必须携带当前活跃会话令牌；锁定或令牌不匹配立即拒绝。
    pub fn read_attachment_bytes(
        &self,
        db: &Database,
        attachment_id: &str,
        prefer_original: bool,
        expected_token: Option<u64>,
    ) -> Result<(String, Vec<u8>)> {
        let (vault_id, dek, token) = self.require_unlocked()?;
        if let Some(expected) = expected_token {
            if expected != token {
                return Err(ApiError::new("VAULT_LOCKED", "私密媒体令牌已失效"));
            }
        }
        let row: (String, Vec<u8>, String, Option<i64>) = db
            .with_conn(|conn| {
                conn.query_row(
                    "SELECT rel_path, meta_ciphertext, ciphertext_sha256, deleted_at
                     FROM private_attachments WHERE id=?1",
                    params![attachment_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )
                .optional()
                .map_err(ApiError::from)
            })?
            .ok_or_else(|| ApiError::not_found("私密附件不存在"))?;
        let (rel_path, meta_ct, expected_sha, deleted_at) = row;
        if deleted_at.is_some() {
            return Err(ApiError::not_found("私密附件已在回收站"));
        }
        let meta: AttachmentMetaPayload = decrypt_vault_json(
            &vault_id,
            &dek,
            &meta_ct,
            &attachment_meta_aad(&vault_id, attachment_id),
            "私密附件元信息损坏",
        )?;
        let has_annotation = meta.annotated_rel_path.is_some();
        let (target_rel, target_sha, target_mime, target_aad) =
            if has_annotation && !prefer_original {
                let ann_rel = meta
                    .annotated_rel_path
                    .as_deref()
                    .ok_or_else(|| ApiError::new("VAULT_CORRUPT", "私密标注成图引用缺失"))?;
                let ann_sha = meta
                    .annotated_sha256
                    .as_deref()
                    .ok_or_else(|| ApiError::new("VAULT_CORRUPT", "私密标注成图校验和缺失"))?;
                (
                    ann_rel.to_string(),
                    ann_sha.to_string(),
                    "image/png".to_string(),
                    attachment_annotated_blob_aad(&vault_id, attachment_id, ann_rel),
                )
            } else {
                (
                    rel_path,
                    expected_sha,
                    meta.mime_type.clone(),
                    attachment_blob_aad(&vault_id, attachment_id),
                )
            };
        let abs = private_attachment_abs(db.data_dir(), &target_rel)?;
        let file_bytes = std::fs::read(&abs)
            .map_err(|_| ApiError::not_found("私密附件密文文件缺失"))?;
        if sha256_hex(&file_bytes) != target_sha {
            return Err(ApiError::new("VAULT_CORRUPT", "私密附件密文校验失败，文件可能已损坏"));
        }
        let plain = if file_bytes.len() >= FILE_MAGIC.len() + 12
            && &file_bytes[..FILE_MAGIC.len()] == FILE_MAGIC
        {
            decrypt_blob(&dek, &file_bytes[FILE_MAGIC.len()..], &target_aad, "私密附件解密失败")?
        } else if file_bytes.len() >= SEALED_MAGIC.len() + 32 + 12 + 16
            && &file_bytes[..SEALED_MAGIC.len()] == SEALED_MAGIC
        {
            seal_decrypt(&vault_id, &dek, &file_bytes, &target_aad, "私密附件解密失败")?
        } else {
            return Err(ApiError::new("VAULT_CORRUPT", "私密附件格式无效"));
        };
        if !self.preview_session_active(token) {
            return Err(ApiError::new("VAULT_LOCKED", "私密会话已失效"));
        }
        Ok((target_mime, plain))
    }

    /// 读取加密图片预览：默认优先解密返回已保存标注成图；若 `prefer_original=true` 返回加密原图。
    /// 若受保护的加密标注成图缺失或密文损坏，绝不回退泄露未遮挡原图。
    pub fn read_attachment_preview_with_options(
        &self,
        db: &Database,
        attachment_id: &str,
        prefer_original: bool,
    ) -> Result<PrivateAttachmentPreview> {
        let (vault_id, dek, token) = self.require_unlocked()?;
        let row: (String, Vec<u8>, String, Option<i64>) = db
            .with_conn(|conn| {
                conn.query_row(
                    "SELECT rel_path, meta_ciphertext, ciphertext_sha256, deleted_at
                     FROM private_attachments WHERE id=?1",
                    params![attachment_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )
                .optional()
                .map_err(ApiError::from)
            })?
            .ok_or_else(|| ApiError::not_found("私密附件不存在"))?;
        let (rel_path, meta_ct, expected_sha, deleted_at) = row;
        if deleted_at.is_some() {
            return Err(ApiError::not_found("私密附件已在回收站"));
        }
        let meta: AttachmentMetaPayload = decrypt_vault_json(
            &vault_id,
            &dek,
            &meta_ct,
            &attachment_meta_aad(&vault_id, attachment_id),
            "私密附件元信息损坏",
        )?;
        let has_annotation = meta.annotated_rel_path.is_some();
        let (target_rel, target_sha, target_mime, target_aad) =
            if has_annotation && !prefer_original {
                let ann_rel = meta
                    .annotated_rel_path
                    .as_deref()
                    .ok_or_else(|| ApiError::new("VAULT_CORRUPT", "私密标注成图引用缺失"))?;
                let ann_sha = meta
                    .annotated_sha256
                    .as_deref()
                    .ok_or_else(|| ApiError::new("VAULT_CORRUPT", "私密标注成图校验和缺失"))?;
                (
                    ann_rel.to_string(),
                    ann_sha.to_string(),
                    "image/png".to_string(),
                    attachment_annotated_blob_aad(&vault_id, attachment_id, ann_rel),
                )
            } else {
                (
                    rel_path,
                    expected_sha,
                    meta.mime_type.clone(),
                    attachment_blob_aad(&vault_id, attachment_id),
                )
            };

        let abs = private_attachment_abs(db.data_dir(), &target_rel)?;
        let file_bytes = std::fs::read(&abs)
            .map_err(|_| ApiError::not_found("私密附件密文文件缺失"))?;
        if sha256_hex(&file_bytes) != target_sha {
            return Err(ApiError::new("VAULT_CORRUPT", "私密附件密文校验失败，文件可能已损坏"));
        }
        let plain = if file_bytes.len() >= FILE_MAGIC.len() + 12
            && &file_bytes[..FILE_MAGIC.len()] == FILE_MAGIC
        {
            decrypt_blob(
                &dek,
                &file_bytes[FILE_MAGIC.len()..],
                &target_aad,
                "私密附件解密失败",
            )?
        } else if file_bytes.len() >= SEALED_MAGIC.len() + 32 + 12 + 16
            && &file_bytes[..SEALED_MAGIC.len()] == SEALED_MAGIC
        {
            seal_decrypt(
                &vault_id,
                &dek,
                &file_bytes,
                &target_aad,
                "私密附件解密失败",
            )?
        } else {
            return Err(ApiError::new("VAULT_CORRUPT", "私密附件格式无效"));
        };
        let data_url = format!("data:{};base64,{}", target_mime, base64_encode(&plain));
        if !self.preview_session_active(token) {
            return Err(ApiError::new("VAULT_LOCKED", "私密会话已失效"));
        }
        Ok(PrivateAttachmentPreview {
            id: attachment_id.to_string(),
            original_name: meta.original_name,
            mime_type: target_mime,
            data_url,
            version: meta.version,
            has_annotation,
            annotations_json: meta.annotations_json,
        })
    }

    /// 保存私密截图标注：成图 PNG 与操作栈均以当前 DEK 加密落盘，绝不修改加密原图文件。
    pub fn save_attachment_annotation(
        &self,
        db: &Database,
        attachment_id: &str,
        base_version: i64,
        png_base64: &str,
        annotations_json: &str,
    ) -> Result<PrivateAttachmentInfo> {
        let (vault_id, dek, _) = self.require_unlocked()?;
        let png_bytes = decode_annotation_png(png_base64)?;
        let normalized_json = validate_annotations_json(annotations_json)?;

        let row: (Option<String>, Option<String>, Vec<u8>, i64, Option<i64>) = db
            .with_conn(|conn| {
                conn.query_row(
                    "SELECT note_id, draft_owner_key, meta_ciphertext, created_at, deleted_at
                     FROM private_attachments WHERE id=?1",
                    params![attachment_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
                )
                .optional()
                .map_err(ApiError::from)
            })?
            .ok_or_else(|| ApiError::not_found("私密附件不存在"))?;
        let (note_id, draft_owner_key, meta_ct, created_at, deleted_at) = row;
        if deleted_at.is_some() {
            return Err(ApiError::not_found("私密附件已在回收站，不能保存标注"));
        }
        let prev_meta: AttachmentMetaPayload = decrypt_vault_json(
            &vault_id,
            &dek,
            &meta_ct,
            &attachment_meta_aad(&vault_id, attachment_id),
            "私密附件元信息损坏",
        )?;
        if prev_meta.version != base_version {
            return Err(ApiError::conflict(prev_meta.version));
        }

        let ann_id = uuid::Uuid::new_v4().to_string();
        let new_ann_rel = format!("{PRIVATE_ATTACHMENTS_DIR}/{ann_id}.ann.enc");
        let encrypted_blob = encrypt_blob(
            &dek,
            &png_bytes,
            &attachment_annotated_blob_aad(&vault_id, attachment_id, &new_ann_rel),
        )?;
        let mut file_bytes = Vec::with_capacity(FILE_MAGIC.len() + encrypted_blob.len());
        file_bytes.extend_from_slice(FILE_MAGIC);
        file_bytes.extend_from_slice(&encrypted_blob);
        let new_ann_sha = sha256_hex(&file_bytes);

        let dir = db.data_dir().join(PRIVATE_ATTACHMENTS_DIR);
        std::fs::create_dir_all(&dir)?;
        let target = dir.join(format!("{ann_id}.ann.enc"));
        let tmp = dir.join(format!(".{ann_id}.ann.part"));
        std::fs::write(&tmp, &file_bytes)?;
        if let Err(err) = std::fs::rename(&tmp, &target) {
            let _ = std::fs::remove_file(&tmp);
            return Err(ApiError::storage(err));
        }

        let next_version = prev_meta.version + 1;
        let new_ann_bytes = file_bytes.len() as i64;
        let next_meta = AttachmentMetaPayload {
            original_name: prev_meta.original_name.clone(),
            mime_type: prev_meta.mime_type.clone(),
            size_bytes: prev_meta.size_bytes,
            version: next_version,
            annotated_rel_path: Some(new_ann_rel.clone()),
            annotated_sha256: Some(new_ann_sha.clone()),
            annotations_json: Some(normalized_json),
        };
        let next_meta_ct = encrypt_json(
            &dek,
            &next_meta,
            &attachment_meta_aad(&vault_id, attachment_id),
        )?;

        let update_res = db.with_tx(|tx| {
            let cur_row: Option<(Vec<u8>, Option<i64>)> = tx
                .query_row(
                    "SELECT meta_ciphertext, deleted_at FROM private_attachments WHERE id=?1",
                    params![attachment_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            let Some((cur_ct, cur_deleted)) = cur_row else {
                return Err(ApiError::not_found("私密附件不存在"));
            };
            if cur_deleted.is_some() {
                return Err(ApiError::not_found("私密附件已在回收站，不能保存标注"));
            }
            let cur_meta: AttachmentMetaPayload = decrypt_vault_json(
                &vault_id,
                &dek,
                &cur_ct,
                &attachment_meta_aad(&vault_id, attachment_id),
                "私密附件元信息损坏",
            )?;
            if cur_meta.version != base_version {
                return Err(ApiError::conflict(cur_meta.version));
            }
            tx.execute(
                "UPDATE private_attachments
                 SET meta_ciphertext=?1, annotated_rel_path=?2, annotated_ciphertext_sha256=?3, annotated_ciphertext_bytes=?4
                 WHERE id=?5",
                params![next_meta_ct, new_ann_rel, new_ann_sha, new_ann_bytes, attachment_id],
            )?;
            Ok(cur_meta.annotated_rel_path)
        });

        match update_res {
            Ok(old_ann_rel) => {
                if let Some(old_rel) = old_ann_rel {
                    if let Ok(old_abs) = private_attachment_abs(db.data_dir(), &old_rel) {
                        if old_abs.is_file() {
                            let _ = std::fs::remove_file(old_abs);
                        }
                    }
                }
                Ok(PrivateAttachmentInfo {
                    id: attachment_id.to_string(),
                    note_id,
                    draft_owner_key,
                    original_name: next_meta.original_name,
                    mime_type: next_meta.mime_type,
                    size_bytes: next_meta.size_bytes,
                    created_at,
                    version: next_version,
                    has_annotation: true,
                })
            }
            Err(err) => {
                let _ = std::fs::remove_file(&target);
                Err(err)
            }
        }
    }

    /// 还原私密截图为加密原图：清除加密标注成图与操作栈引用并删除旧标注密文文件。
    pub fn clear_attachment_annotation(
        &self,
        db: &Database,
        attachment_id: &str,
        base_version: i64,
    ) -> Result<PrivateAttachmentInfo> {
        let (vault_id, dek, _) = self.require_unlocked()?;
        let (info, old_ann_rel) = db.with_tx(|tx| {
            let row: Option<(Option<String>, Option<String>, Vec<u8>, i64, Option<i64>)> = tx
                .query_row(
                    "SELECT note_id, draft_owner_key, meta_ciphertext, created_at, deleted_at
                     FROM private_attachments WHERE id=?1",
                    params![attachment_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
                )
                .optional()?;
            let Some((note_id, draft_owner_key, meta_ct, created_at, deleted_at)) = row else {
                return Err(ApiError::not_found("私密附件不存在"));
            };
            if deleted_at.is_some() {
                return Err(ApiError::not_found("私密附件已在回收站"));
            }
            let prev_meta: AttachmentMetaPayload = decrypt_vault_json(
                &vault_id,
                &dek,
                &meta_ct,
                &attachment_meta_aad(&vault_id, attachment_id),
                "私密附件元信息损坏",
            )?;
            if prev_meta.version != base_version {
                return Err(ApiError::conflict(prev_meta.version));
            }
            let next_version = prev_meta.version + 1;
            let next_meta = AttachmentMetaPayload {
                original_name: prev_meta.original_name.clone(),
                mime_type: prev_meta.mime_type.clone(),
                size_bytes: prev_meta.size_bytes,
                version: next_version,
                annotated_rel_path: None,
                annotated_sha256: None,
                annotations_json: None,
            };
            let next_meta_ct = encrypt_json(
                &dek,
                &next_meta,
                &attachment_meta_aad(&vault_id, attachment_id),
            )?;
            tx.execute(
                "UPDATE private_attachments
                 SET meta_ciphertext=?1, annotated_rel_path=NULL, annotated_ciphertext_sha256=NULL, annotated_ciphertext_bytes=NULL
                 WHERE id=?2",
                params![next_meta_ct, attachment_id],
            )?;
            Ok((
                PrivateAttachmentInfo {
                    id: attachment_id.to_string(),
                    note_id,
                    draft_owner_key,
                    original_name: next_meta.original_name,
                    mime_type: next_meta.mime_type,
                    size_bytes: next_meta.size_bytes,
                    created_at,
                    version: next_version,
                    has_annotation: false,
                },
                prev_meta.annotated_rel_path,
            ))
        })?;
        if let Some(old_rel) = old_ann_rel {
            if let Ok(old_abs) = private_attachment_abs(db.data_dir(), &old_rel) {
                if old_abs.is_file() {
                    let _ = std::fs::remove_file(old_abs);
                }
            }
        }
        Ok(info)
    }

    pub fn delete_attachment(&self, db: &Database, attachment_id: &str) -> Result<bool> {
        let (vault_id, dek, _) = self.require_unlocked()?;
        let removed: Option<(String, Option<String>)> = db.with_tx(|tx| {
            let row: Option<(String, Vec<u8>)> = tx
                .query_row(
                    "SELECT rel_path, meta_ciphertext FROM private_attachments WHERE id=?1",
                    params![attachment_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            if let Some((rel, meta_ct)) = row {
                let ann_rel = decrypt_vault_json::<AttachmentMetaPayload>(
                    &vault_id,
                    &dek,
                    &meta_ct,
                    &attachment_meta_aad(&vault_id, attachment_id),
                    "",
                )
                .ok()
                .and_then(|m| m.annotated_rel_path);
                tx.execute(
                    "DELETE FROM private_attachments WHERE id=?1",
                    params![attachment_id],
                )?;
                Ok(Some((rel, ann_rel)))
            } else {
                Ok(None)
            }
        })?;
        if let Some((rel_path, ann_rel)) = removed {
            if let Ok(abs) = private_attachment_abs(db.data_dir(), &rel_path) {
                if abs.is_file() {
                    let _ = std::fs::remove_file(abs);
                }
            }
            if let Some(ann) = ann_rel {
                if let Ok(ann_abs) = private_attachment_abs(db.data_dir(), &ann) {
                    if ann_abs.is_file() {
                        let _ = std::fs::remove_file(ann_abs);
                    }
                }
            }
            Ok(true)
        } else {
            Err(ApiError::not_found("私密附件不存在"))
        }
    }
}

// ---------------------------------------------------------------- 内部加密与数据辅助

fn validate_passphrase(passphrase: &str) -> Result<()> {
    let chars = passphrase.chars().count();
    if chars < MIN_PASSPHRASE_CHARS {
        return Err(ApiError::validation(format!(
            "独立口令至少需要 {MIN_PASSPHRASE_CHARS} 个字符"
        )));
    }
    if chars > MAX_PASSPHRASE_CHARS {
        return Err(ApiError::validation(format!(
            "独立口令不能超过 {MAX_PASSPHRASE_CHARS} 个字符"
        )));
    }
    Ok(())
}

fn validate_idle_timeout(minutes: i64) -> Result<i64> {
    if matches!(minutes, 1 | 3 | 10) {
        Ok(minutes)
    } else {
        Err(ApiError::validation("空闲自动锁定时间仅支持 1 / 3 / 10 分钟"))
    }
}

fn sanitize_color(color: &str) -> String {
    let trimmed = color.trim();
    if trimmed.is_empty() || trimmed.len() > 24 {
        "none".to_string()
    } else {
        trimmed.to_string()
    }
}

fn random_bytes_32() -> Result<[u8; 32]> {
    let mut out = [0u8; 32];
    getrandom::getrandom(&mut out)
        .map_err(|e| ApiError::internal(format!("生成安全随机数失败：{e}")))?;
    Ok(out)
}

fn random_bytes_16() -> Result<[u8; 16]> {
    let mut out = [0u8; 16];
    getrandom::getrandom(&mut out)
        .map_err(|e| ApiError::internal(format!("生成随机盐值失败：{e}")))?;
    Ok(out)
}

fn random_nonce_12() -> Result<[u8; 12]> {
    let mut out = [0u8; 12];
    getrandom::getrandom(&mut out)
        .map_err(|e| ApiError::internal(format!("生成加密随机 Nonce 失败：{e}")))?;
    Ok(out)
}

fn format_recovery_key(bytes: &[u8; 32]) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut hex = String::with_capacity(64);
    for &b in bytes {
        hex.push(HEX[(b >> 4) as usize] as char);
        hex.push(HEX[(b & 0x0f) as usize] as char);
    }
    let mut out = String::from("SJ");
    for chunk in hex.as_bytes().chunks(8) {
        out.push('-');
        out.push_str(std::str::from_utf8(chunk).unwrap_or(""));
    }
    out
}

fn normalize_recovery_key(input: &str) -> String {
    let cleaned: String = input
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_uppercase())
        .collect();
    cleaned.strip_prefix("SJ").unwrap_or(&cleaned).to_string()
}

fn derive_kek(secret: &[u8], salt: &[u8], kdf: &KdfParams) -> Result<Zeroizing<[u8; 32]>> {
    let params = Params::new(kdf.m_kib, kdf.t_cost, kdf.p_cost, Some(32))
        .map_err(|e| ApiError::internal(format!("Argon2id 参数无效：{e}")))?;
    let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut key = Zeroizing::new([0u8; 32]);
    argon2
        .hash_password_into(secret, salt, key.as_mut())
        .map_err(|e| ApiError::internal(format!("口令派生失败：{e}")))?;
    Ok(key)
}

fn aes_encrypt(key: &[u8; 32], plaintext: &[u8], aad: &[u8]) -> Result<Vec<u8>> {
    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|_| ApiError::internal("初始化 AES-256-GCM 失败"))?;
    let nonce_bytes = random_nonce_12()?;
    let nonce = Nonce::from_slice(&nonce_bytes);
    let ct = cipher
        .encrypt(nonce, Payload { msg: plaintext, aad })
        .map_err(|_| ApiError::internal("加密失败"))?;
    let mut out = Vec::with_capacity(12 + ct.len());
    out.extend_from_slice(&nonce_bytes);
    out.extend_from_slice(&ct);
    Ok(out)
}

fn aes_decrypt(key: &[u8; 32], blob: &[u8], aad: &[u8], err_msg: &str) -> Result<Vec<u8>> {
    if blob.len() < 12 + 16 {
        return Err(ApiError::new("VAULT_AUTH_FAILED", err_msg));
    }
    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|_| ApiError::internal("初始化 AES-256-GCM 失败"))?;
    let nonce = Nonce::from_slice(&blob[..12]);
    cipher
        .decrypt(nonce, Payload { msg: &blob[12..], aad })
        .map_err(|_| ApiError::new("VAULT_AUTH_FAILED", err_msg))
}

fn encrypt_blob(key: &[u8; 32], plaintext: &[u8], aad: &[u8]) -> Result<Vec<u8>> {
    aes_encrypt(key, plaintext, aad)
}

fn decrypt_blob(key: &[u8; 32], blob: &[u8], aad: &[u8], err_msg: &str) -> Result<Vec<u8>> {
    aes_decrypt(key, blob, aad, err_msg)
}

fn encrypt_json<T: Serialize>(key: &[u8; 32], val: &T, aad: &[u8]) -> Result<Vec<u8>> {
    let raw = Zeroizing::new(serde_json::to_vec(val)?);
    aes_encrypt(key, &raw, aad)
}

fn decrypt_json<T: for<'de> Deserialize<'de>>(
    key: &[u8; 32],
    blob: &[u8],
    aad: &[u8],
    err_msg: &str,
) -> Result<T> {
    let plain = Zeroizing::new(
        aes_decrypt(key, blob, aad, err_msg)
            .map_err(|_| ApiError::new("VAULT_CORRUPT", err_msg))?,
    );
    serde_json::from_slice(&plain).map_err(|_| ApiError::new("VAULT_CORRUPT", err_msg))
}

fn encode_hex_32(bytes: &[u8; 32]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(64);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn decode_hex_32(input: &str) -> Option<[u8; 32]> {
    let bytes = input.trim().as_bytes();
    if bytes.len() != 64 {
        return None;
    }
    let hex_val = |c: u8| -> Option<u8> {
        match c {
            b'0'..=b'9' => Some(c - b'0'),
            b'a'..=b'f' => Some(c - b'a' + 10),
            b'A'..=b'F' => Some(c - b'A' + 10),
            _ => None,
        }
    };
    let mut out = [0u8; 32];
    for i in 0..32 {
        let hi = hex_val(bytes[i * 2])?;
        let lo = hex_val(bytes[i * 2 + 1])?;
        out[i] = (hi << 4) | lo;
    }
    Some(out)
}

/// 由 DEK 与 vault_id 确定性派生 X25519 私钥（仅在解锁态内存计算并立即清零，绝不落盘）。
fn derive_seal_secret(vault_id: &str, dek: &[u8; 32]) -> Zeroizing<[u8; 32]> {
    let mut hasher = Sha256::new();
    hasher.update(b"stellajot-vault-v1:seal-x25519-sk:");
    hasher.update(vault_id.as_bytes());
    hasher.update(b":");
    hasher.update(dek);
    let digest = hasher.finalize();
    let mut sk = Zeroizing::new([0u8; 32]);
    sk.copy_from_slice(&digest);
    sk
}

fn derive_seal_pubkey(vault_id: &str, dek: &[u8; 32]) -> [u8; 32] {
    let sk = derive_seal_secret(vault_id, dek);
    MontgomeryPoint::mul_base_clamped(*sk).to_bytes()
}

fn derive_seal_sym_key(
    vault_id: &str,
    eph_pk: &[u8; 32],
    recipient_pk: &[u8; 32],
    shared: &[u8; 32],
) -> Zeroizing<[u8; 32]> {
    let mut hasher = Sha256::new();
    hasher.update(b"stellajot-vault-v1:seal-key:");
    hasher.update(vault_id.as_bytes());
    hasher.update(eph_pk);
    hasher.update(recipient_pk);
    hasher.update(shared);
    let digest = hasher.finalize();
    let mut key = Zeroizing::new([0u8; 32]);
    key.copy_from_slice(&digest);
    key
}

fn seal_encrypt(
    vault_id: &str,
    recipient_pk: &[u8; 32],
    plaintext: &[u8],
    aad: &[u8],
) -> Result<Vec<u8>> {
    let eph_sk = Zeroizing::new(random_bytes_32()?);
    let eph_pk = MontgomeryPoint::mul_base_clamped(*eph_sk).to_bytes();
    let shared = Zeroizing::new(MontgomeryPoint(*recipient_pk).mul_clamped(*eph_sk).to_bytes());
    if shared.iter().all(|&b| b == 0) {
        return Err(ApiError::new("VAULT_CORRUPT", "私密空间封印公钥无效"));
    }
    let sym_key = derive_seal_sym_key(vault_id, &eph_pk, recipient_pk, &shared);
    let mut bound_aad = Vec::with_capacity(aad.len() + 5 + 32);
    bound_aad.extend_from_slice(aad);
    bound_aad.extend_from_slice(b"|eph:");
    bound_aad.extend_from_slice(&eph_pk);
    let ct = aes_encrypt(&sym_key, plaintext, &bound_aad)?;
    let mut out = Vec::with_capacity(SEALED_MAGIC.len() + 32 + ct.len());
    out.extend_from_slice(SEALED_MAGIC);
    out.extend_from_slice(&eph_pk);
    out.extend_from_slice(&ct);
    Ok(out)
}

fn seal_encrypt_json<T: Serialize>(
    vault_id: &str,
    recipient_pk: &[u8; 32],
    val: &T,
    aad: &[u8],
) -> Result<Vec<u8>> {
    let raw = serde_json::to_vec(val)?;
    seal_encrypt(vault_id, recipient_pk, &raw, aad)
}

fn seal_decrypt(
    vault_id: &str,
    dek: &[u8; 32],
    blob: &[u8],
    aad: &[u8],
    err_msg: &str,
) -> Result<Vec<u8>> {
    let header_len = SEALED_MAGIC.len() + 32;
    if blob.len() < header_len + 12 + 16 || &blob[..SEALED_MAGIC.len()] != SEALED_MAGIC {
        return Err(ApiError::new("VAULT_CORRUPT", err_msg));
    }
    let mut eph_pk = [0u8; 32];
    eph_pk.copy_from_slice(&blob[SEALED_MAGIC.len()..header_len]);
    let sk = derive_seal_secret(vault_id, dek);
    let recipient_pk = MontgomeryPoint::mul_base_clamped(*sk).to_bytes();
    let shared = Zeroizing::new(MontgomeryPoint(eph_pk).mul_clamped(*sk).to_bytes());
    if shared.iter().all(|&b| b == 0) {
        return Err(ApiError::new("VAULT_CORRUPT", err_msg));
    }
    let sym_key = derive_seal_sym_key(vault_id, &eph_pk, &recipient_pk, &shared);
    let mut bound_aad = Vec::with_capacity(aad.len() + 5 + 32);
    bound_aad.extend_from_slice(aad);
    bound_aad.extend_from_slice(b"|eph:");
    bound_aad.extend_from_slice(&eph_pk);
    aes_decrypt(&sym_key, &blob[header_len..], &bound_aad, err_msg)
        .map_err(|_| ApiError::new("VAULT_CORRUPT", err_msg))
}

/// 透明解密普通 DEK 密文或锁定态 `SJPS1` 公钥封印密文。
fn decrypt_vault_json<T: for<'de> Deserialize<'de>>(
    vault_id: &str,
    dek: &[u8; 32],
    blob: &[u8],
    aad: &[u8],
    err_msg: &str,
) -> Result<T> {
    if blob.len() >= SEALED_MAGIC.len() + 32 + 12 + 16
        && &blob[..SEALED_MAGIC.len()] == SEALED_MAGIC
    {
        if let Ok(plain) = seal_decrypt(vault_id, dek, blob, aad, err_msg) {
            return serde_json::from_slice(&plain)
                .map_err(|_| ApiError::new("VAULT_CORRUPT", err_msg));
        }
    }
    decrypt_json(dek, blob, aad, err_msg)
}

fn unwrap_dek_with_secret(
    meta: &VaultMetaRow,
    secret: &str,
    use_recovery_key: bool,
) -> Result<Zeroizing<[u8; 32]>> {
    let (kek, wrapped, aad_label) = if use_recovery_key {
        let norm = normalize_recovery_key(secret);
        if norm.len() < 16 {
            return Err(ApiError::new("VAULT_AUTH_FAILED", "恢复密钥格式无效或错误"));
        }
        let kek = derive_kek(norm.as_bytes(), &meta.recovery_salt, &meta.kdf_params)?;
        (
            kek,
            &meta.wrapped_dek_recovery,
            format!("stellajot-vault-v1:dek:recovery:{}", meta.vault_id),
        )
    } else {
        let kek = derive_kek(secret.as_bytes(), &meta.pass_salt, &meta.kdf_params)?;
        (
            kek,
            &meta.wrapped_dek_pass,
            format!("stellajot-vault-v1:dek:pass:{}", meta.vault_id),
        )
    };
    let dek_vec = Zeroizing::new(aes_decrypt(
        &kek,
        wrapped,
        aad_label.as_bytes(),
        "口令或恢复密钥错误",
    )?);
    if dek_vec.len() != 32 {
        return Err(ApiError::new("VAULT_CORRUPT", "密钥封装长度异常"));
    }
    let mut dek = Zeroizing::new([0u8; 32]);
    dek.copy_from_slice(&dek_vec);
    let verified = aes_decrypt(
        &dek,
        &meta.verifier_blob,
        format!("stellajot-vault-v1:verifier:{}", meta.vault_id).as_bytes(),
        "私密空间校验块损坏，无法解锁",
    )?;
    if verified.as_slice() != VERIFIER_PLAINTEXT {
        return Err(ApiError::new("VAULT_CORRUPT", "私密空间校验块不匹配"));
    }
    Ok(dek)
}

fn read_vault_meta(db: &Database) -> Result<Option<VaultMetaRow>> {
    db.with_conn(read_vault_meta_conn)
}

fn read_vault_meta_conn(conn: &Connection) -> Result<Option<VaultMetaRow>> {
    let row = conn
        .query_row(
            "SELECT format_version, vault_id, vault_version, kdf_params_json,
                    pass_salt, wrapped_dek_pass, recovery_salt, wrapped_dek_recovery,
                    verifier_blob, idle_timeout_min, reset_state
             FROM private_vault_meta WHERE singleton = 1",
            [],
            |r| {
                let params_json: String = r.get(3)?;
                let kdf_params: KdfParams =
                    serde_json::from_str(&params_json).unwrap_or_default();
                Ok(VaultMetaRow {
                    format_version: r.get(0)?,
                    vault_id: r.get(1)?,
                    vault_version: r.get(2)?,
                    kdf_params,
                    pass_salt: r.get(4)?,
                    wrapped_dek_pass: r.get(5)?,
                    recovery_salt: r.get(6)?,
                    wrapped_dek_recovery: r.get(7)?,
                    verifier_blob: r.get(8)?,
                    idle_timeout_min: r.get(9)?,
                    reset_state: r.get(10)?,
                })
            },
        )
        .optional()?;
    Ok(row)
}

fn purge_vault_tables_and_files(db: &Database) -> Result<()> {
    let dir = db.data_dir().join(PRIVATE_ATTACHMENTS_DIR);
    if dir.is_dir() {
        std::fs::remove_dir_all(&dir)?;
    }
    db.with_tx(|tx| {
        tx.execute("DELETE FROM private_attachments", [])?;
        tx.execute("DELETE FROM private_drafts", [])?;
        tx.execute("DELETE FROM private_notes", [])?;
        tx.execute("DELETE FROM private_vault_meta", [])?;
        Ok(())
    })?;
    Ok(())
}

fn list_decrypted_attachments(
    db: &Database,
    vault_id: &str,
    dek: &[u8; 32],
    note_id: Option<&str>,
    draft_owner_key: Option<&str>,
) -> Result<Vec<PrivateAttachmentInfo>> {
    let rows: Vec<(String, Option<String>, Option<String>, Vec<u8>, i64)> = db.with_conn(|conn| {
        let mut stmt = conn.prepare(
            "SELECT id, note_id, draft_owner_key, meta_ciphertext, created_at
             FROM private_attachments
             WHERE deleted_at IS NULL
               AND (?1 IS NULL OR note_id = ?1)
               AND (?2 IS NULL OR draft_owner_key = ?2)
             ORDER BY created_at ASC, id ASC",
        )?;
        let mapped = stmt.query_map(params![note_id, draft_owner_key], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
        })?;
        Ok(mapped.collect::<rusqlite::Result<Vec<_>>>()?)
    })?;
    let mut out = Vec::with_capacity(rows.len());
    for (id, nid, dkey, meta_ct, created_at) in rows {
        let meta: AttachmentMetaPayload = decrypt_vault_json(
            vault_id,
            dek,
            &meta_ct,
            &attachment_meta_aad(vault_id, &id),
            "私密附件元信息损坏",
        )?;
        out.push(PrivateAttachmentInfo {
            id,
            note_id: nid,
            draft_owner_key: dkey,
            original_name: meta.original_name,
            mime_type: meta.mime_type,
            size_bytes: meta.size_bytes,
            created_at,
            version: meta.version,
            has_annotation: meta.annotated_rel_path.is_some(),
        });
    }
    Ok(out)
}

fn private_attachment_abs(data_dir: &Path, rel_path: &str) -> Result<PathBuf> {
    let prefix = format!("{PRIVATE_ATTACHMENTS_DIR}/");
    let suffix = rel_path
        .strip_prefix(&prefix)
        .ok_or_else(|| ApiError::validation(format!("私密附件路径越界：{rel_path}")))?;
    let base = data_dir.join(PRIVATE_ATTACHMENTS_DIR);
    crate::storage::resolve_safe_rel_path(&base, suffix)
}

fn note_aad(vault_id: &str, note_id: &str, version: i64) -> Vec<u8> {
    format!("stellajot-vault-v1:note:{vault_id}:{note_id}:v{version}").into_bytes()
}

fn draft_aad(vault_id: &str, owner_key: &str, version: i64) -> Vec<u8> {
    format!("stellajot-vault-v1:draft:{vault_id}:{owner_key}:v{version}").into_bytes()
}

fn attachment_meta_aad(vault_id: &str, att_id: &str) -> Vec<u8> {
    format!("stellajot-vault-v1:att-meta:{vault_id}:{att_id}").into_bytes()
}

fn attachment_blob_aad(vault_id: &str, att_id: &str) -> Vec<u8> {
    format!("stellajot-vault-v1:att-blob:{vault_id}:{att_id}").into_bytes()
}

fn attachment_annotated_blob_aad(vault_id: &str, att_id: &str, ann_rel_path: &str) -> Vec<u8> {
    format!("stellajot-vault-v1:att-ann-blob:{vault_id}:{att_id}:{ann_rel_path}").into_bytes()
}
