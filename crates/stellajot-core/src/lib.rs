//! 星便签 StellaJot 跨平台纯 Rust 领域核心。
//!
//! 零 `tauri`、零 `windows-sys`（默认特性下）、零 GUI 依赖，供 Windows 桌面壳
//! （`src-tauri`）与 HarmonyOS NEXT / 鸿蒙电脑 N-API 壳（`crates/stellajot-ohos-napi`）
//! 共同复用，保证存储、日程、重复提醒、离线加密私密空间、本地记忆检索与单文件 ZIP
//! 备份在全平台保持字节级一致。

pub mod context;
pub mod dispatch;
pub mod error;
pub mod mcp;
pub mod memory;
pub mod ports;
pub mod schedule;
pub mod scheduler;
pub mod storage;
pub mod util;
pub mod vault;
