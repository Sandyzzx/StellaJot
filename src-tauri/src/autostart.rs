//! 登录 Windows 时启动：HKCU Run 项读写、便携路径变化检测与命令构造。
//!
//! 仅真实命令调用会触碰当前用户注册表；单元测试只覆盖纯函数，不修改用户启动配置。

use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::error::{ApiError, Result};

pub const AUTOSTART_ARG: &str = "--autostart";
pub const AUTOSTART_VALUE_NAME: &str = "StellaJot";
pub const AUTOSTART_RUN_SUBKEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutostartStatus {
    pub enabled: bool,
    pub supported: bool,
    pub current_exe: String,
    pub registered_command: Option<String>,
    pub registered_exe: Option<String>,
    pub path_mismatch: bool,
    pub message: String,
}

/// 生成写进 HKCU Run 的命令：带引号的可执行文件路径 + `--autostart`。
pub fn build_autostart_command(exe: &Path) -> String {
    format!("\"{}\" {AUTOSTART_ARG}", exe.display())
}

/// 从 Run 值解析可执行文件路径（支持带引号含空格路径与未加引号的简单路径）。
pub fn parse_registered_exe(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(rest) = trimmed.strip_prefix('"') {
        let end = rest.find('"')?;
        let path = &rest[..end];
        return (!path.trim().is_empty()).then(|| path.to_string());
    }
    let mut parts = trimmed.split_whitespace();
    let first = parts.next()?;
    // 未加引号且路径带空格时，若末尾是 --autostart，则把前面的全部视作路径。
    if trimmed.ends_with(AUTOSTART_ARG) {
        let without_arg = trimmed[..trimmed.len() - AUTOSTART_ARG.len()].trim();
        if !without_arg.is_empty() {
            return Some(without_arg.trim_matches('"').to_string());
        }
    }
    Some(first.to_string())
}

/// 判断已注册项是否与当前运行程序不一致（便携版被移动/改名后启动项失效）。
pub fn is_path_mismatch(current_exe: &Path, registered_command: Option<&str>) -> bool {
    let Some(command) = registered_command else {
        return false;
    };
    let Some(registered_exe) = parse_registered_exe(command) else {
        return true;
    };
    let parse_path = |value: &str| {
        std::fs::canonicalize(value)
            .map(|path| path.to_string_lossy().to_lowercase())
            .unwrap_or_else(|_| value.trim().replace('/', "\\").to_lowercase())
    };
    parse_path(&registered_exe) != parse_path(&current_exe.to_string_lossy())
}

pub fn current_exe_path() -> Result<String> {
    std::env::current_exe()
        .map(|path| path.to_string_lossy().to_string())
        .map_err(|error| ApiError::internal(format!("无法确定当前程序路径：{error}")))
}

/// `--autostart` 登录静默启动：显示拉手、不抢焦点。
pub fn launched_from_autostart() -> bool {
    std::env::args().any(|arg| arg == AUTOSTART_ARG)
}

impl AutostartStatus {
    fn build(current_exe: String, registered_command: Option<String>, supported: bool) -> Self {
        let registered_exe = registered_command
            .as_deref()
            .and_then(parse_registered_exe);
        let path_mismatch = is_path_mismatch(Path::new(&current_exe), registered_command.as_deref());
        let enabled = registered_command.is_some();
        let message = if !supported {
            "当前系统不支持登录启动设置".to_string()
        } else if path_mismatch {
            "启动项指向旧程序路径，已失效；请点击重新绑定".to_string()
        } else if enabled {
            "登录 Windows 时静默在右侧显示拉手，不抢焦点".to_string()
        } else {
            "默认关闭；开启后登录时静默出现右侧拉手".to_string()
        };
        Self {
            enabled,
            supported,
            current_exe,
            registered_command,
            registered_exe,
            path_mismatch,
            message,
        }
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS};
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegDeleteValueW, RegGetValueW, RegOpenKeyExW, RegSetValueExW, HKEY,
        HKEY_CURRENT_USER, KEY_QUERY_VALUE, KEY_SET_VALUE, REG_SZ, RRF_RT_REG_SZ,
    };

    fn wide(value: &str) -> Vec<u16> {
        OsStr::new(value)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    pub fn query_command() -> Result<Option<String>> {
        let subkey = wide(AUTOSTART_RUN_SUBKEY);
        let value_name = wide(AUTOSTART_VALUE_NAME);
        let mut size: u32 = 0;
        let status = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                subkey.as_ptr(),
                value_name.as_ptr(),
                RRF_RT_REG_SZ,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &mut size,
            )
        };
        if status == ERROR_FILE_NOT_FOUND {
            return Ok(None);
        }
        if status != ERROR_SUCCESS {
            return Err(ApiError::internal(format!("读取登录启动项失败（代码 {status}）")));
        }
        if size == 0 {
            return Ok(None);
        }
        let mut buffer = vec![0u16; (size as usize).div_ceil(2) + 1];
        let mut read_size = (buffer.len() * 2) as u32;
        let status = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                subkey.as_ptr(),
                value_name.as_ptr(),
                RRF_RT_REG_SZ,
                std::ptr::null_mut(),
                buffer.as_mut_ptr().cast(),
                &mut read_size,
            )
        };
        if status == ERROR_FILE_NOT_FOUND {
            return Ok(None);
        }
        if status != ERROR_SUCCESS {
            return Err(ApiError::internal(format!("读取登录启动项失败（代码 {status}）")));
        }
        let len = buffer
            .iter()
            .position(|unit| *unit == 0)
            .unwrap_or(buffer.len());
        let text = String::from_utf16_lossy(&buffer[..len]);
        if text.trim().is_empty() {
            Ok(None)
        } else {
            Ok(Some(text))
        }
    }

    pub fn write_command(command: &str) -> Result<()> {
        let subkey = wide(AUTOSTART_RUN_SUBKEY);
        let mut key: HKEY = std::ptr::null_mut();
        let status = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                subkey.as_ptr(),
                0,
                KEY_SET_VALUE | KEY_QUERY_VALUE,
                &mut key,
            )
        };
        if status != ERROR_SUCCESS {
            return Err(ApiError::internal(format!("打开启动项注册表失败（代码 {status}）")));
        }
        let value_name = wide(AUTOSTART_VALUE_NAME);
        let data = wide(command);
        let bytes = unsafe {
            std::slice::from_raw_parts(data.as_ptr().cast::<u8>(), data.len() * 2)
        };
        let status = unsafe {
            RegSetValueExW(
                key,
                value_name.as_ptr(),
                0,
                REG_SZ,
                bytes.as_ptr(),
                bytes.len() as u32,
            )
        };
        unsafe {
            RegCloseKey(key);
        }
        if status != ERROR_SUCCESS {
            return Err(ApiError::internal(format!("写入登录启动项失败（代码 {status}）")));
        }
        Ok(())
    }

    pub fn delete_command() -> Result<()> {
        let subkey = wide(AUTOSTART_RUN_SUBKEY);
        let mut key: HKEY = std::ptr::null_mut();
        let status = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                subkey.as_ptr(),
                0,
                KEY_SET_VALUE,
                &mut key,
            )
        };
        if status != ERROR_SUCCESS {
            return Err(ApiError::internal(format!("打开启动项注册表失败（代码 {status}）")));
        }
        let value_name = wide(AUTOSTART_VALUE_NAME);
        let status = unsafe { RegDeleteValueW(key, value_name.as_ptr()) };
        unsafe {
            RegCloseKey(key);
        }
        if status == ERROR_SUCCESS || status == ERROR_FILE_NOT_FOUND {
            Ok(())
        } else {
            Err(ApiError::internal(format!("移除登录启动项失败（代码 {status}）")))
        }
    }

    pub fn is_supported() -> bool {
        true
    }
}

#[cfg(not(windows))]
mod platform {
    use super::*;
    pub fn query_command() -> Result<Option<String>> {
        Ok(None)
    }
    pub fn write_command(_command: &str) -> Result<()> {
        Err(ApiError::validation("当前系统不支持登录 Windows 时启动"))
    }
    pub fn delete_command() -> Result<()> {
        Ok(())
    }
    pub fn is_supported() -> bool {
        false
    }
}

pub fn get_status() -> Result<AutostartStatus> {
    let exe = current_exe_path()?;
    if !platform::is_supported() {
        return Ok(AutostartStatus::build(exe, None, false));
    }
    let registered = platform::query_command()?;
    Ok(AutostartStatus::build(exe, registered, true))
}

/// 开启：写入当前程序路径；若已有旧路径启动项则覆盖绑定（便携版重新绑定）。
pub fn set_enabled(enabled: bool) -> Result<AutostartStatus> {
    if !platform::is_supported() {
        return Err(ApiError::validation("当前系统不支持登录 Windows 时启动"));
    }
    if enabled {
        let exe = current_exe_path()?;
        platform::write_command(&build_autostart_command(Path::new(&exe)))?;
    } else {
        platform::delete_command()?;
    }
    get_status()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn autostart_command_quotes_exe_with_spaces_and_parses_back() {
        let exe = Path::new(r"D:\My Apps\Stella Jot\stellajot.exe");
        let command = build_autostart_command(exe);
        assert_eq!(command, "\"D:\\My Apps\\Stella Jot\\stellajot.exe\" --autostart");
        assert_eq!(
            parse_registered_exe(&command).as_deref(),
            Some(r"D:\My Apps\Stella Jot\stellajot.exe")
        );
        assert!(is_path_mismatch(exe, Some(&command)) == false || cfg!(not(windows)));
    }

    #[test]
    fn path_mismatch_flags_old_portable_location() {
        let current = Path::new(r"D:\StellaJotNew\stellajot.exe");
        let old = "\"D:\\StellaJotOld\\stellajot.exe\" --autostart";
        assert!(is_path_mismatch(current, Some(old)));
        assert!(!is_path_mismatch(current, None));
        assert!(parse_registered_exe("").is_none());
    }
}
