//! 系统凭据存储（WP-04 §1.1 / v1.2 §8.1）。
//!
//! - 生产默认使用 `keyring` crate 写入 Windows 凭据管理器（macOS Keychain / Secret Service 同理由 keyring 处理）。
//! - 若平台凭据库不可用：明确返回 `CREDENTIAL_ERROR`，绝不退化为明文落 SQLite / 文件 / 日志。
//! - 测试注入 [`MemoryCredentialStore`]，不触碰本机系统凭据。
//! - SQLite `settings` 只保存非敏感配置与凭据引用 `ai.key_ref` / 掩码 `ai.key_mask`。

use std::collections::HashMap;
use std::fmt;
use std::sync::Mutex;

use crate::error::{ApiError, Result};

/// Windows 凭据管理器中的服务名（应用标识 `com.stellajot.desktop`）。
pub const KEYRING_SERVICE: &str = "com.stellajot.desktop";
/// 凭据条目账户名；`settings["ai.key_ref"]` 仅保存该非敏感引用名。
pub const KEY_ACCOUNT: &str = "ai.api_key";

pub const DEFAULT_PROVIDER: &str = "deepseek";
pub const DEFAULT_BASE_URL: &str = "https://api.deepseek.com";
pub const DEFAULT_MODEL: &str = "deepseek-flash";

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
    fn set_secret(&self, account: &str, secret: &str) -> std::result::Result<(), CredentialError>;
    fn get_secret(&self, account: &str) -> std::result::Result<Option<String>, CredentialError>;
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
    fn set_secret(&self, account: &str, secret: &str) -> std::result::Result<(), CredentialError> {
        let entry = keyring::Entry::new(&self.service, account).map_err(map_keyring_error)?;
        entry.set_password(secret).map_err(map_keyring_error)
    }

    fn get_secret(&self, account: &str) -> std::result::Result<Option<String>, CredentialError> {
        let entry = keyring::Entry::new(&self.service, account).map_err(map_keyring_error)?;
        match entry.get_password() {
            Ok(secret) => Ok(Some(secret)),
            Err(keyring::Error::NoEntry) => Ok(None),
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

    pub fn contains(&self, account: &str) -> bool {
        self.secrets
            .lock()
            .map(|guard| guard.contains_key(account))
            .unwrap_or(false)
    }

    pub fn snapshot(&self) -> HashMap<String, String> {
        self.secrets
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }
}

impl CredentialStore for MemoryCredentialStore {
    fn set_secret(&self, account: &str, secret: &str) -> std::result::Result<(), CredentialError> {
        let mut guard = self
            .secrets
            .lock()
            .map_err(|_| CredentialError::new("内存凭据库锁异常"))?;
        guard.insert(account.to_string(), secret.to_string());
        Ok(())
    }

    fn get_secret(&self, account: &str) -> std::result::Result<Option<String>, CredentialError> {
        let guard = self
            .secrets
            .lock()
            .map_err(|_| CredentialError::new("内存凭据库锁异常"))?;
        Ok(guard.get(account).cloned())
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
    fn set_secret(&self, _account: &str, _secret: &str) -> std::result::Result<(), CredentialError> {
        Err(CredentialError::new(self.reason.clone()))
    }

    fn get_secret(&self, _account: &str) -> std::result::Result<Option<String>, CredentialError> {
        Err(CredentialError::new(self.reason.clone()))
    }

    fn delete_secret(&self, _account: &str) -> std::result::Result<(), CredentialError> {
        Err(CredentialError::new(self.reason.clone()))
    }
}

/// 只暴露前缀与尾 4 位的掩码；短 Key 完全不显示任何字符。
pub fn mask_api_key(key: &str) -> String {
    let trimmed = key.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 4 {
        return "••••".to_string();
    }
    let tail: String = chars[chars.len() - 4..].iter().collect();
    if trimmed.starts_with("sk-") {
        format!("sk-••••{tail}")
    } else {
        format!("••••{tail}")
    }
}

/// 校验服务商标识：默认 `deepseek`，允许小写字母/数字/连字符/下划线（≤ 32）。
pub fn normalize_provider(provider: &str) -> Result<String> {
    let trimmed = provider.trim().to_ascii_lowercase();
    if trimmed.is_empty() {
        return Ok(DEFAULT_PROVIDER.to_string());
    }
    if trimmed.len() > 32
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
    {
        return Err(ApiError::validation(
            "服务商标识只能包含小写字母、数字、连字符或下划线（最多 32 字符）",
        ));
    }
    Ok(trimmed)
}

/// 校验并规范化 Base URL：仅允许 http/https、必须含主机；拒绝内嵌用户名/密码。
pub fn validate_base_url(base_url: &str) -> Result<String> {
    let trimmed = base_url.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err(ApiError::validation("Base URL 不能为空"));
    }
    if trimmed.len() > 300 {
        return Err(ApiError::validation("Base URL 过长（最多 300 字符）"));
    }
    let parsed = reqwest::Url::parse(trimmed)
        .map_err(|_| ApiError::validation("Base URL 不是合法的 http(s) 地址"))?;
    match parsed.scheme() {
        "http" | "https" => {}
        _ => return Err(ApiError::validation("Base URL 仅支持 http 或 https")),
    }
    if parsed.host_str().map(str::is_empty).unwrap_or(true) {
        return Err(ApiError::validation("Base URL 缺少主机名"));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(ApiError::validation("Base URL 不能内嵌用户名或密码"));
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err(ApiError::validation("Base URL 不能包含查询参数或片段"));
    }
    Ok(trimmed.to_string())
}

pub fn validate_model(model: &str) -> Result<String> {
    let trimmed = model.trim();
    if trimmed.is_empty() {
        return Err(ApiError::validation("模型名不能为空"));
    }
    if trimmed.chars().count() > 128 {
        return Err(ApiError::validation("模型名过长（最多 128 字符）"));
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err(ApiError::validation("模型名包含非法控制字符"));
    }
    Ok(trimmed.to_string())
}

pub fn validate_api_key(key: &str) -> Result<()> {
    let trimmed = key.trim();
    if trimmed.len() < 8 {
        return Err(ApiError::validation("API Key 过短（至少 8 个字符）"));
    }
    if trimmed.len() > 512 {
        return Err(ApiError::validation("API Key 过长（最多 512 字符）"));
    }
    if trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(ApiError::validation("API Key 不能包含空白或控制字符"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mask_hides_key_body_and_short_keys_fully() {
        assert_eq!(mask_api_key("sk-1234567890abcd1234"), "sk-••••1234");
        assert_eq!(mask_api_key("abcdefghijkl"), "••••ijkl");
        assert_eq!(mask_api_key("abcd"), "••••");
        assert_eq!(mask_api_key(""), "");
    }

    #[test]
    fn url_and_key_validation_rejects_unsafe_values() {
        assert_eq!(
            validate_base_url("https://api.deepseek.com/").unwrap(),
            "https://api.deepseek.com"
        );
        assert_eq!(
            validate_base_url("http://127.0.0.1:8080").unwrap(),
            "http://127.0.0.1:8080"
        );
        assert!(validate_base_url("file:///etc/passwd").is_err());
        assert!(validate_base_url("https://user:pass@example.com").is_err());
        assert!(validate_base_url("https://example.com/?a=1").is_err());
        assert!(validate_base_url("not a url").is_err());
        assert!(validate_api_key("short").is_err());
        assert!(validate_api_key("sk-valid-key-123456").is_ok());
        assert!(validate_api_key("sk-has space-123456").is_err());
    }

    #[test]
    fn memory_store_roundtrip_and_unavailable_store_errors() {
        let store = MemoryCredentialStore::new();
        assert_eq!(store.get_secret("ai.api_key").unwrap(), None);
        store.set_secret("ai.api_key", "sk-test-12345678").unwrap();
        assert_eq!(
            store.get_secret("ai.api_key").unwrap().as_deref(),
            Some("sk-test-12345678")
        );
        store.delete_secret("ai.api_key").unwrap();
        assert_eq!(store.get_secret("ai.api_key").unwrap(), None);
        // 删除不存在的条目是幂等成功
        store.delete_secret("ai.api_key").unwrap();

        let broken = UnavailableCredentialStore::new("平台凭据库不可用");
        let err = broken
            .set_secret("ai.api_key", "sk-test-12345678")
            .unwrap_err();
        assert_eq!(err.into_api_error().code, "CREDENTIAL_ERROR");
        let err = broken.get_secret("ai.api_key").unwrap_err();
        assert_eq!(err.into_api_error().code, "CREDENTIAL_ERROR");
    }
}
