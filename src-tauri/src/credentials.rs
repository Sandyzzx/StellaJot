//! 旧内置云端助手凭据的最小化状态检查与显式清理（第一阶段）。
//!
//! - 生产实现通过 `keyring` crate 访问系统凭据库（Windows 凭据管理器），
//!   服务名固定为 `com.stellajot.desktop`，账户为 `ai.api_key`。
//! - 启动与升级绝不静默删除系统凭据库中的旧 Key；仅在用户主动触发
//!   [`LegacyCredentialService::clear`] 时删除，并同时清空 `settings` 中残留的
//!   `ai.key_ref` / `ai.key_mask`。
//! - 状态检查只在本地判断条目是否存在，绝不把明文 Key 写入日志、导出、
//!   错误信息或 IPC 返回。
//! - 测试注入 [`MemoryCredentialStore`]，不触碰本机系统凭据。

use std::collections::HashMap;
use std::fmt;
use std::sync::Mutex;

use serde::Serialize;

use crate::error::{ApiError, Result};
use crate::storage::{read_setting_string, Database};

/// Windows 凭据管理器中的服务名（应用标识 `com.stellajot.desktop`）。
pub const KEYRING_SERVICE: &str = "com.stellajot.desktop";
/// 旧助手凭据条目账户名；`settings["ai.key_ref"]` 只保存该非敏感引用名。
pub const KEY_ACCOUNT: &str = "ai.api_key";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CredentialError {
    pub message: String,
}

impl CredentialError {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }

    pub fn into_api_error(self) -> ApiError {
        ApiError::new(
            "CREDENTIAL_ERROR",
            format!("系统凭据存储不可用：{}", self.message),
        )
    }
}

impl fmt::Display for CredentialError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.message)
    }
}

impl std::error::Error for CredentialError {}

/// 凭据存储抽象：生产走系统凭据库，测试走内存实现。
pub trait CredentialStore: Send + Sync {
    /// 仅判断指定账户是否存在凭据；不得在返回值、日志或错误里回显明文。
    fn contains_secret(&self, account: &str) -> std::result::Result<bool, CredentialError>;
    fn delete_secret(&self, account: &str) -> std::result::Result<(), CredentialError>;
}

/// 生产实现：操作系统原生凭据库（Windows Credential Manager）。
pub struct KeyringStore {
    service: String,
}

impl KeyringStore {
    pub fn new() -> Self {
        Self {
            service: KEYRING_SERVICE.to_string(),
        }
    }
}

impl Default for KeyringStore {
    fn default() -> Self {
        Self::new()
    }
}

fn map_keyring_error(error: keyring::Error) -> CredentialError {
    // 不回显任何密钥内容；仅返回凭据库错误类别描述。
    let message = match error {
        keyring::Error::NoDefaultStore => "系统凭据库未能初始化".to_string(),
        keyring::Error::PlatformFailure(err) => format!("平台凭据库访问失败（{err}）"),
        keyring::Error::NoStorageAccess(err) => format!("无法访问系统凭据存储（{err}）"),
        other => format!("凭据库错误：{other}"),
    };
    CredentialError::new(message)
}

impl CredentialStore for KeyringStore {
    fn contains_secret(&self, account: &str) -> std::result::Result<bool, CredentialError> {
        let entry = keyring::Entry::new(&self.service, account).map_err(map_keyring_error)?;
        match entry.get_password() {
            Ok(secret) => {
                // 立即丢弃明文；只返回是否存在非空条目。
                let present = !secret.trim().is_empty();
                drop(secret);
                Ok(present)
            }
            Err(keyring::Error::NoEntry) => Ok(false),
            Err(error) => Err(map_keyring_error(error)),
        }
    }

    fn delete_secret(&self, account: &str) -> std::result::Result<(), CredentialError> {
        let entry = keyring::Entry::new(&self.service, account).map_err(map_keyring_error)?;
        match entry.delete_credential() {
            Ok(()) => Ok(()),
            Err(keyring::Error::NoEntry) => Ok(()),
            Err(error) => Err(map_keyring_error(error)),
        }
    }
}

/// 测试/注入用内存凭据库：不落盘、不触碰系统凭据管理器。
#[derive(Default)]
pub struct MemoryCredentialStore {
    secrets: Mutex<HashMap<String, String>>,
}

impl MemoryCredentialStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// 测试预置旧凭据（模拟升级前已保存的 API Key）。
    pub fn seed(&self, account: &str, secret: &str) {
        if let Ok(mut guard) = self.secrets.lock() {
            guard.insert(account.to_string(), secret.to_string());
        }
    }

    pub fn contains(&self, account: &str) -> bool {
        self.secrets
            .lock()
            .map(|guard| guard.contains_key(account))
            .unwrap_or(false)
    }

    pub fn len(&self) -> usize {
        self.secrets
            .lock()
            .map(|guard| guard.len())
            .unwrap_or(0)
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

impl CredentialStore for MemoryCredentialStore {
    fn contains_secret(&self, account: &str) -> std::result::Result<bool, CredentialError> {
        let guard = self
            .secrets
            .lock()
            .map_err(|_| CredentialError::new("内存凭据库锁异常"))?;
        Ok(guard
            .get(account)
            .map(|value| !value.trim().is_empty())
            .unwrap_or(false))
    }

    fn delete_secret(&self, account: &str) -> std::result::Result<(), CredentialError> {
        let mut guard = self
            .secrets
            .lock()
            .map_err(|_| CredentialError::new("内存凭据库锁异常"))?;
        guard.remove(account);
        Ok(())
    }
}

/// 始终失败的凭据库，用于验证「平台不可用绝不退化为明文」。
pub struct UnavailableCredentialStore {
    reason: String,
}

impl UnavailableCredentialStore {
    pub fn new(reason: impl Into<String>) -> Self {
        Self {
            reason: reason.into(),
        }
    }
}

impl CredentialStore for UnavailableCredentialStore {
    fn contains_secret(&self, _account: &str) -> std::result::Result<bool, CredentialError> {
        Err(CredentialError::new(self.reason.clone()))
    }

    fn delete_secret(&self, _account: &str) -> std::result::Result<(), CredentialError> {
        Err(CredentialError::new(self.reason.clone()))
    }
}

/// 旧凭据状态（不含明文 Key）。`present` 为 true 时设置页才展示清理入口。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LegacyCredentialStatus {
    /// 系统凭据库服务名（Windows 凭据管理器显示名）。
    pub service: String,
    /// 系统凭据库账户名。
    pub account: String,
    /// 系统凭据库中仍存在旧 Key 条目。
    pub has_keyring_secret: bool,
    /// SQLite `settings` 仍残留 `ai.key_ref` 或 `ai.key_mask`。
    pub has_settings_residue: bool,
    /// 是否检测到任意旧凭据痕迹（两者之一）。
    pub present: bool,
    /// 读取系统凭据库失败时的非敏感错误类别说明（绝不包含明文）。
    pub keyring_error: Option<String>,
}

/// 旧凭据服务：系统凭据库 + 设置残留检查 + 显式清理。
pub struct LegacyCredentialService {
    store: std::sync::Arc<dyn CredentialStore>,
}

impl LegacyCredentialService {
    /// 生产默认：Windows 系统凭据管理器（只读检查 / 用户主动清理）。
    pub fn production() -> Self {
        Self {
            store: std::sync::Arc::new(KeyringStore::new()),
        }
    }

    /// 测试/注入构造。
    pub fn with_store(store: std::sync::Arc<dyn CredentialStore>) -> Self {
        Self { store }
    }

    /// 检查旧凭据与设置残留。只读，不删除任何内容。
    pub fn status(&self, db: &Database) -> Result<LegacyCredentialStatus> {
        let (key_ref, key_mask) = db.with_conn(|conn| {
            Ok::<_, ApiError>((
                read_setting_string(conn, "ai.key_ref", "")?,
                read_setting_string(conn, "ai.key_mask", "")?,
            ))
        })?;
        let has_settings_residue = !key_ref.trim().is_empty() || !key_mask.trim().is_empty();

        let mut accounts: Vec<String> = vec![KEY_ACCOUNT.to_string()];
        let trimmed_ref = key_ref.trim();
        if !trimmed_ref.is_empty() && trimmed_ref != KEY_ACCOUNT {
            accounts.push(trimmed_ref.to_string());
        }
        let mut has_keyring_secret = false;
        let mut keyring_error = None;
        for account in accounts {
            match self.store.contains_secret(&account) {
                Ok(true) => has_keyring_secret = true,
                Ok(false) => {}
                Err(error) => {
                    keyring_error = Some(error.message);
                    break;
                }
            }
        }
        Ok(LegacyCredentialStatus {
            service: KEYRING_SERVICE.to_string(),
            account: KEY_ACCOUNT.to_string(),
            has_keyring_secret,
            has_settings_residue,
            present: has_keyring_secret || has_settings_residue,
            keyring_error,
        })
    }

    /// 用户主动点击「清理旧凭据」：删除系统凭据库中的旧 Key，并清空
    /// `settings` 中残留的 `ai.key_ref` / `ai.key_mask`。同一 operationId 幂等。
    pub fn clear(&self, db: &Database, operation_id: &str) -> Result<LegacyCredentialStatus> {
        let op = operation_id.trim();
        if op.is_empty() {
            return Err(ApiError::validation("operationId 不能为空"));
        }
        if db.batch_id_for_operation(op)?.is_some() {
            return self.status(db);
        }
        let key_ref = db.with_conn(|conn| read_setting_string(conn, "ai.key_ref", ""))?;
        let trimmed_ref = key_ref.trim();
        // 先删除系统凭据；删除失败时保留设置残留，便于用户重试且不掩盖问题。
        self.store
            .delete_secret(KEY_ACCOUNT)
            .map_err(|error| error.into_api_error())?;
        if !trimmed_ref.is_empty() && trimmed_ref != KEY_ACCOUNT {
            self.store
                .delete_secret(trimmed_ref)
                .map_err(|error| error.into_api_error())?;
        }
        db.clear_legacy_credential_settings(op)?;
        self.status(db)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::Database;

    #[test]
    fn memory_store_tracks_presence_and_delete_without_exposing_secret() {
        let store = MemoryCredentialStore::new();
        assert!(!store.contains(KEY_ACCOUNT));
        store.seed(KEY_ACCOUNT, "sk-test-12345678");
        assert!(store.contains(KEY_ACCOUNT));
        assert!(store
            .contains_secret(KEY_ACCOUNT)
            .unwrap());
        store.delete_secret(KEY_ACCOUNT).unwrap();
        assert!(!store.contains(KEY_ACCOUNT));
        // 删除不存在的条目是幂等成功
        store.delete_secret(KEY_ACCOUNT).unwrap();

        let broken = UnavailableCredentialStore::new("平台凭据库不可用");
        let err = broken.contains_secret(KEY_ACCOUNT).unwrap_err();
        assert_eq!(err.into_api_error().code, "CREDENTIAL_ERROR");
        let err = broken.delete_secret(KEY_ACCOUNT).unwrap_err();
        assert_eq!(err.into_api_error().code, "CREDENTIAL_ERROR");
    }

    #[test]
    fn status_and_clear_handle_settings_residue_and_keyring_secret() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(dir.path().join("t.db"), dir.path()).unwrap();
        let store = std::sync::Arc::new(MemoryCredentialStore::new());
        let service = LegacyCredentialService::with_store(store.clone());

        // 全新空库：无旧凭据、无设置残留，不打扰。
        let fresh = service.status(&db).unwrap();
        assert!(!fresh.present);
        assert!(!fresh.has_keyring_secret);
        assert!(!fresh.has_settings_residue);
        assert_eq!(fresh.service, KEYRING_SERVICE);
        assert_eq!(fresh.account, KEY_ACCOUNT);

        // 模拟旧库残留引用/掩码 + 系统凭据库已有 Key。
        db.set_setting("s1", "ai.key_ref", "\"ai.api_key\"").unwrap();
        db.set_setting("s2", "ai.key_mask", "\"sk-••••1234\"").unwrap();
        store.seed(KEY_ACCOUNT, "sk-old-secret-12345678");
        let legacy = service.status(&db).unwrap();
        assert!(legacy.present);
        assert!(legacy.has_keyring_secret);
        assert!(legacy.has_settings_residue);
        assert!(legacy.keyring_error.is_none());
        // 状态检查只读：绝不静默删除旧 Key。
        assert!(store.contains(KEY_ACCOUNT));

        // 显式清理：删除系统凭据并清空设置残留。
        let cleared = service.clear(&db, "clear-op-1").unwrap();
        assert!(!cleared.present);
        assert!(!cleared.has_keyring_secret);
        assert!(!cleared.has_settings_residue);
        assert!(!store.contains(KEY_ACCOUNT));
        assert_eq!(db.get_setting_json("ai.key_ref").unwrap(), Some(serde_json::json!("")));
        assert_eq!(db.get_setting_json("ai.key_mask").unwrap(), Some(serde_json::json!("")));

        // 同一 operationId 重放保持幂等。
        let replay = service.clear(&db, "clear-op-1").unwrap();
        assert!(!replay.present);
    }

    #[test]
    fn clear_failure_keeps_settings_residue_for_retry() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(dir.path().join("t.db"), dir.path()).unwrap();
        db.set_setting("s1", "ai.key_ref", "\"ai.api_key\"").unwrap();
        let service = LegacyCredentialService::with_store(std::sync::Arc::new(
            UnavailableCredentialStore::new("平台凭据库不可用"),
        ));
        let status = service.status(&db).unwrap();
        assert!(status.has_settings_residue);
        assert!(status.keyring_error.is_some());
        let err = service.clear(&db, "clear-op-fail").unwrap_err();
        assert_eq!(err.code, "CREDENTIAL_ERROR");
        // 系统凭据删除失败时不静默清空引用，保留痕迹供用户重试。
        assert_eq!(
            db.get_setting_json("ai.key_ref").unwrap(),
            Some(serde_json::json!("ai.api_key"))
        );
    }
}
