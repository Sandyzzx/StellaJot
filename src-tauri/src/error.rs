use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fmt;

/// 结构化 IPC 错误。Tauri command 直接返回该类型，前端按 code 分支。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiError {
    pub code: String,
    pub message: String,
    pub current_version: Option<i64>,
    pub details: Option<Value>,
}

impl ApiError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            current_version: None,
            details: None,
        }
    }

    pub fn with_current_version(mut self, version: i64) -> Self {
        self.current_version = Some(version);
        self
    }

    pub fn with_details(mut self, details: Value) -> Self {
        self.details = Some(details);
        self
    }

    pub fn validation(message: impl Into<String>) -> Self {
        Self::new("VALIDATION_ERROR", message)
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new("NOT_FOUND", message)
    }

    pub fn conflict(current_version: i64) -> Self {
        Self::new(
            "VERSION_CONFLICT",
            format!("对象已被其他操作修改，当前版本为 {current_version}，请重新读取后再提交。"),
        )
        .with_current_version(current_version)
    }

    pub fn undo_conflict(message: impl Into<String>, current_version: i64) -> Self {
        Self::new("UNDO_CONFLICT", message).with_current_version(current_version)
    }

    pub fn policy_denied(message: impl Into<String>) -> Self {
        Self::new("POLICY_DENIED", message)
    }

    pub fn storage(error: impl fmt::Display) -> Self {
        Self::new("STORAGE_ERROR", error.to_string())
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::new("INTERNAL_ERROR", message)
    }
}

impl fmt::Display for ApiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "[{}] {}", self.code, self.message)
    }
}

impl std::error::Error for ApiError {}

impl From<rusqlite::Error> for ApiError {
    fn from(value: rusqlite::Error) -> Self {
        Self::storage(value)
    }
}

impl From<serde_json::Error> for ApiError {
    fn from(value: serde_json::Error) -> Self {
        Self::new("INTERNAL_ERROR", format!("JSON 处理失败：{value}"))
    }
}

impl From<std::io::Error> for ApiError {
    fn from(value: std::io::Error) -> Self {
        Self::new("STORAGE_ERROR", format!("文件操作失败：{value}"))
    }
}

impl From<uuid::Error> for ApiError {
    fn from(value: uuid::Error) -> Self {
        Self::new("INTERNAL_ERROR", format!("UUID 生成失败：{value}"))
    }
}

pub type Result<T> = std::result::Result<T, ApiError>;
