use std::path::Path;

use crate::error::{ApiError, Result};
use crate::storage::attachments::decode_annotation_png;

/// 把合成后的扁平 PNG 写入系统剪贴板（1:1 原分辨率，同时提供 CF_DIB 与 PNG 格式）。
/// 绝不读取或回退到磁盘上的未遮挡原图（§2.1, §2.2）。
pub fn copy_png_to_clipboard(png_base64: &str) -> Result<bool> {
    let png_bytes = decode_annotation_png(png_base64)?;
    copy_png_bytes_platform(&png_bytes)?;
    Ok(true)
}

/// 受控原生单文件备份 ZIP 选择器（Win32 GetOpenFileNameW，不放宽前端权限，§3.4）。
pub fn pick_backup_path(kind: &str) -> Result<Option<String>> {
    match kind {
        "zip" => pick_backup_zip_platform(),
        other => Err(ApiError::validation(format!("不支持的备份选择类型：{other}"))),
    }
}

/// 受控原生文件夹选择器（Win32 SHBrowseForFolderW，使用调用方传入的明确标题）。
pub fn pick_directory(title: &str) -> Result<Option<String>> {
    pick_directory_platform(title)
}

/// 受控原生本地音频文件选择器（支持 wav/m4a/mp3/aac/flac/ogg/webm/wma，供 128 MiB 流式导入与本地转文字）。
pub fn pick_audio_path() -> Result<Option<String>> {
    pick_audio_path_platform()
}

/// 探测当前进程是否以 MSIX / Microsoft Store 打包身份运行。
/// 编译开启 `msix-store` 特性时恒返回 `true`；否则通过 Win32 `GetCurrentPackageFullName` 动态探测。
pub fn is_msix_packaged() -> bool {
    if cfg!(feature = "msix-store") {
        return true;
    }
    is_msix_packaged_platform()
}

/// 在系统文件管理器中定位并高亮指定文件或打开指定目录（§3.1）。
pub fn open_in_explorer(path: &Path) -> Result<bool> {
    if !path.exists() {
        return Err(ApiError::not_found(format!(
            "路径不存在：{}",
            path.display()
        )));
    }
    open_in_explorer_platform(path)?;
    Ok(true)
}

/// 严格校验用户主动打开的外部网页链接：仅允许 `http://` / `https://` 与合法主机名，
/// 拒绝本地路径、UNC、其他协议、控制字符与非法地址（v0.3.0 §4.4）。
pub fn validate_external_url(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 4096 {
        return Err(ApiError::validation("无效的网页地址"));
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(ApiError::validation("网页地址包含不允许的空白或控制字符"));
    }
    let lower = trimmed.to_ascii_lowercase();
    let rest = if lower.starts_with("https://") {
        &trimmed[8..]
    } else if lower.starts_with("http://") {
        &trimmed[7..]
    } else {
        return Err(ApiError::validation("仅允许打开 http:// 或 https:// 网页地址"));
    };
    let authority_end = rest
        .find(|c| matches!(c, '/' | '?' | '#'))
        .unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    if authority.is_empty() || authority.contains('\\') || authority.contains('@') {
        return Err(ApiError::validation("网页地址主机部分无效"));
    }
    let (host, port_opt) = if authority.starts_with('[') {
        let Some(end_bracket) = authority.find(']') else {
            return Err(ApiError::validation("IPv6 主机格式无效"));
        };
        let host_part = &authority[1..end_bracket];
        let after = &authority[end_bracket + 1..];
        let port = if after.is_empty() {
            None
        } else if let Some(p) = after.strip_prefix(':') {
            Some(p)
        } else {
            return Err(ApiError::validation("网页地址端口格式无效"));
        };
        (host_part, port)
    } else if let Some((h, p)) = authority.rsplit_once(':') {
        (h, Some(p))
    } else {
        (authority, None)
    };
    if host.is_empty()
        || host.starts_with('.')
        || host.ends_with('.')
        || host.contains("..")
        || !host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':'))
    {
        return Err(ApiError::validation("网页地址主机名无效"));
    }
    if let Some(port) = port_opt {
        if port.is_empty() || port.parse::<u16>().is_err() {
            return Err(ApiError::validation("网页地址端口号无效"));
        }
    }
    Ok(trimmed.to_string())
}

/// 通过系统默认浏览器打开经校验的 http/https 链接。
pub fn open_external_url(raw: &str) -> Result<bool> {
    let valid = validate_external_url(raw)?;
    open_external_url_platform(&valid)?;
    Ok(true)
}

#[cfg(windows)]
fn copy_png_bytes_platform(png_bytes: &[u8]) -> Result<()> {
    use std::io::Cursor;
    use windows_sys::Win32::Foundation::GlobalFree;
    use windows_sys::Win32::Graphics::Gdi::{BITMAPINFOHEADER, BI_RGB};
    use windows_sys::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
    };
    use windows_sys::Win32::System::Memory::{
        GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE,
    };

    const CF_DIB: u32 = 8;

    // 解码 PNG 得到 RGBA 像素，用于构造兼容性最广的 CF_DIB（微信、QQ、Word、画图均支持）。
    let mut decoder = png::Decoder::new(Cursor::new(png_bytes));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder
        .read_info()
        .map_err(|e| ApiError::validation(format!("PNG 解析失败：{e}")))?;
    let info_pre = reader.info();
    let pre_w = info_pre.width as usize;
    let pre_h = info_pre.height as usize;
    const MAX_CLIPBOARD_PIXELS: usize = 16_000_000; // 16 MP (~64 MiB RGBA)
    if pre_w == 0
        || pre_h == 0
        || pre_w > 16384
        || pre_h > 16384
        || pre_w.saturating_mul(pre_h) > MAX_CLIPBOARD_PIXELS
    {
        return Err(ApiError::validation("图片像素尺寸超出剪贴板允许范围（上限 1600 万像素）"));
    }
    let out_size = reader
        .output_buffer_size()
        .filter(|&sz| sz > 0 && sz <= MAX_CLIPBOARD_PIXELS * 4)
        .ok_or_else(|| ApiError::validation("PNG 输出缓冲区大小超出限制"))?;
    let mut raw = vec![0u8; out_size];
    let info = reader
        .next_frame(&mut raw)
        .map_err(|e| ApiError::validation(format!("PNG 解码失败：{e}")))?;
    let width = info.width as usize;
    let height = info.height as usize;
    if width == 0
        || height == 0
        || width > 16384
        || height > 16384
        || width.saturating_mul(height) > MAX_CLIPBOARD_PIXELS
    {
        return Err(ApiError::validation("图片尺寸超出剪贴板允许范围"));
    }
    let pixels = width * height;
    let bytes = &raw[..info.buffer_size().min(raw.len())];
    let mut rgba = vec![0u8; pixels * 4];
    match info.color_type {
        png::ColorType::Rgba => {
            if bytes.len() < pixels * 4 {
                return Err(ApiError::validation("PNG 像素数据不完整"));
            }
            rgba.copy_from_slice(&bytes[..pixels * 4]);
        }
        png::ColorType::Rgb => {
            if bytes.len() < pixels * 3 {
                return Err(ApiError::validation("PNG 像素数据不完整"));
            }
            for i in 0..pixels {
                rgba[i * 4] = bytes[i * 3];
                rgba[i * 4 + 1] = bytes[i * 3 + 1];
                rgba[i * 4 + 2] = bytes[i * 3 + 2];
                rgba[i * 4 + 3] = 255;
            }
        }
        png::ColorType::Grayscale => {
            if bytes.len() < pixels {
                return Err(ApiError::validation("PNG 像素数据不完整"));
            }
            for i in 0..pixels {
                let g = bytes[i];
                rgba[i * 4] = g;
                rgba[i * 4 + 1] = g;
                rgba[i * 4 + 2] = g;
                rgba[i * 4 + 3] = 255;
            }
        }
        png::ColorType::GrayscaleAlpha => {
            if bytes.len() < pixels * 2 {
                return Err(ApiError::validation("PNG 像素数据不完整"));
            }
            for i in 0..pixels {
                let g = bytes[i * 2];
                rgba[i * 4] = g;
                rgba[i * 4 + 1] = g;
                rgba[i * 4 + 2] = g;
                rgba[i * 4 + 3] = bytes[i * 2 + 1];
            }
        }
        _ => {
            return Err(ApiError::validation("不支持的 PNG 像素格式"));
        }
    }

    // 构造 32-bit bottom-up BGRA BITMAPINFOHEADER + 像素（白底预混，防止无 Alpha 宿主显示黑底）。
    let header_size = std::mem::size_of::<BITMAPINFOHEADER>();
    let pixel_bytes = width * height * 4;
    let mut dib = vec![0u8; header_size + pixel_bytes];
    let header = BITMAPINFOHEADER {
        biSize: header_size as u32,
        biWidth: width as i32,
        biHeight: height as i32, // bottom-up
        biPlanes: 1,
        biBitCount: 32,
        biCompression: BI_RGB,
        biSizeImage: pixel_bytes as u32,
        biXPelsPerMeter: 0,
        biYPelsPerMeter: 0,
        biClrUsed: 0,
        biClrImportant: 0,
    };
    unsafe {
        std::ptr::copy_nonoverlapping(
            (&header as *const BITMAPINFOHEADER) as *const u8,
            dib.as_mut_ptr(),
            header_size,
        );
    }
    let pixels_out = &mut dib[header_size..];
    for y in 0..height {
        let src_row = (height - 1 - y) * width * 4;
        let dst_row = y * width * 4;
        for x in 0..width {
            let s = src_row + x * 4;
            let d = dst_row + x * 4;
            let r = rgba[s] as u32;
            let g = rgba[s + 1] as u32;
            let b = rgba[s + 2] as u32;
            let a = rgba[s + 3] as u32;
            let blend = |c: u32| -> u8 { ((c * a + 255 * (255 - a) + 127) / 255) as u8 };
            pixels_out[d] = blend(b);
            pixels_out[d + 1] = blend(g);
            pixels_out[d + 2] = blend(r);
            pixels_out[d + 3] = 255;
        }
    }

    unsafe fn alloc_global(data: &[u8]) -> Result<*mut core::ffi::c_void> {
        let hmem = GlobalAlloc(GMEM_MOVEABLE, data.len());
        if hmem.is_null() {
            return Err(ApiError::internal("分配剪贴板全局内存失败"));
        }
        let ptr = GlobalLock(hmem) as *mut u8;
        if ptr.is_null() {
            GlobalFree(hmem);
            return Err(ApiError::internal("锁定剪贴板全局内存失败"));
        }
        std::ptr::copy_nonoverlapping(data.as_ptr(), ptr, data.len());
        GlobalUnlock(hmem);
        Ok(hmem)
    }

    unsafe {
        if OpenClipboard(std::ptr::null_mut()) == 0 {
            return Err(ApiError::internal("无法打开系统剪贴板，请稍后重试"));
        }
        if EmptyClipboard() == 0 {
            CloseClipboard();
            return Err(ApiError::internal("清空系统剪贴板失败"));
        }

        let dib_mem = match alloc_global(&dib) {
            Ok(mem) => mem,
            Err(err) => {
                CloseClipboard();
                return Err(err);
            }
        };
        if SetClipboardData(CF_DIB, dib_mem).is_null() {
            GlobalFree(dib_mem);
            CloseClipboard();
            return Err(ApiError::internal("写入剪贴板位图失败"));
        }

        // 同时注册并写入原始 PNG 格式，支持保留透明通道的现代应用。
        let png_fmt_name: Vec<u16> = "PNG\0".encode_utf16().collect();
        let png_fmt = RegisterClipboardFormatW(png_fmt_name.as_ptr());
        if png_fmt != 0 {
            if let Ok(png_mem) = alloc_global(png_bytes) {
                if SetClipboardData(png_fmt, png_mem).is_null() {
                    GlobalFree(png_mem);
                }
            }
        }
        CloseClipboard();
    }
    Ok(())
}

#[cfg(not(windows))]
fn copy_png_bytes_platform(_png_bytes: &[u8]) -> Result<()> {
    Err(ApiError::internal("当前平台暂不支持原生图片剪贴板写入"))
}

#[cfg(windows)]
fn pick_backup_zip_platform() -> Result<Option<String>> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::UI::Controls::Dialogs::{
        GetOpenFileNameW, OFN_FILEMUSTEXIST, OFN_NOCHANGEDIR, OFN_PATHMUSTEXIST, OPENFILENAMEW,
    };
    let mut filter: Vec<u16> = "星便签备份 (*.zip)\0*.zip\0所有文件 (*.*)\0*.*\0\0"
        .encode_utf16()
        .collect();
    let title: Vec<u16> = "选择星便签备份 ZIP\0".encode_utf16().collect();
    let mut buf = vec![0u16; 4096];
    let mut ofn: OPENFILENAMEW = unsafe { std::mem::zeroed() };
    ofn.lStructSize = std::mem::size_of::<OPENFILENAMEW>() as u32;
    ofn.lpstrFilter = filter.as_mut_ptr();
    ofn.nFilterIndex = 1;
    ofn.lpstrFile = buf.as_mut_ptr();
    ofn.nMaxFile = buf.len() as u32;
    ofn.lpstrTitle = title.as_ptr();
    ofn.Flags = OFN_FILEMUSTEXIST | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR;
    let ok = unsafe { GetOpenFileNameW(&mut ofn) };
    if ok == 0 {
        return Ok(None);
    }
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    let path = OsString::from_wide(&buf[..end]).to_string_lossy().to_string();
    if path.trim().is_empty() {
        Ok(None)
    } else {
        Ok(Some(path))
    }
}

#[cfg(windows)]
fn pick_directory_platform(dialog_title: &str) -> Result<Option<String>> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::System::Com::{
        CoInitializeEx, CoTaskMemFree, CoUninitialize, COINIT_APARTMENTTHREADED,
    };
    use windows_sys::Win32::UI::Shell::{
        SHBrowseForFolderW, SHGetPathFromIDListW, BIF_NEWDIALOGSTYLE, BIF_RETURNONLYFSDIRS,
        BROWSEINFOW,
    };
    let title_str = if dialog_title.trim().is_empty() {
        "选择文件夹"
    } else {
        dialog_title
    };
    let title: Vec<u16> = format!("{title_str}\0").encode_utf16().collect();
    let mut display = vec![0u16; 260];
    let mut bi: BROWSEINFOW = unsafe { std::mem::zeroed() };
    bi.pszDisplayName = display.as_mut_ptr();
    bi.lpszTitle = title.as_ptr();
    bi.ulFlags = BIF_RETURNONLYFSDIRS | BIF_NEWDIALOGSTYLE;

    unsafe {
        let co_hr = CoInitializeEx(std::ptr::null(), COINIT_APARTMENTTHREADED as u32);
        let pidl = SHBrowseForFolderW(&mut bi);
        let mut result = None;
        if !pidl.is_null() {
            let mut out_buf = vec![0u16; 4096];
            if SHGetPathFromIDListW(pidl, out_buf.as_mut_ptr()) != 0 {
                let end = out_buf.iter().position(|&c| c == 0).unwrap_or(out_buf.len());
                let path = OsString::from_wide(&out_buf[..end])
                    .to_string_lossy()
                    .to_string();
                if !path.trim().is_empty() {
                    result = Some(path);
                }
            }
            CoTaskMemFree(pidl as *const core::ffi::c_void);
        }
        if co_hr >= 0 {
            CoUninitialize();
        }
        Ok(result)
    }
}

#[cfg(not(windows))]
fn pick_backup_zip_platform() -> Result<Option<String>> {
    Ok(None)
}

#[cfg(not(windows))]
fn pick_directory_platform(_dialog_title: &str) -> Result<Option<String>> {
    Ok(None)
}

#[cfg(windows)]
fn open_in_explorer_platform(path: &Path) -> Result<()> {
    let mut cmd = std::process::Command::new("explorer.exe");
    if path.is_file() {
        cmd.arg(format!("/select,{}", path.display()));
    } else {
        cmd.arg(path);
    }
    cmd.spawn()
        .map_err(|e| ApiError::internal(format!("打开资源管理器失败：{e}")))?;
    Ok(())
}

#[cfg(not(windows))]
fn open_in_explorer_platform(_path: &Path) -> Result<()> {
    Ok(())
}

#[cfg(windows)]
fn open_external_url_platform(url: &str) -> Result<()> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let verb: Vec<u16> = OsStr::new("open").encode_wide().chain(Some(0)).collect();
    let target: Vec<u16> = OsStr::new(url).encode_wide().chain(Some(0)).collect();
    // SAFETY: verb 与 target 均为 NUL 结尾 UTF-16 缓冲区，ShellExecuteW 仅同步读取。
    let rc = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            verb.as_ptr(),
            target.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    if (rc as isize) <= 32 {
        return Err(ApiError::internal(format!(
            "无法调用系统默认浏览器打开链接（错误码 {}）",
            rc as isize
        )));
    }
    Ok(())
}

#[cfg(not(windows))]
fn open_external_url_platform(_url: &str) -> Result<()> {
    Ok(())
}

#[cfg(windows)]
fn pick_audio_path_platform() -> Result<Option<String>> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::UI::Controls::Dialogs::{
        GetOpenFileNameW, OFN_FILEMUSTEXIST, OFN_NOCHANGEDIR, OFN_PATHMUSTEXIST, OPENFILENAMEW,
    };

    let mut filter: Vec<u16> =
        "音频文件 (*.wav;*.m4a;*.mp3;*.aac;*.flac;*.ogg;*.webm;*.wma)\0*.wav;*.m4a;*.mp3;*.aac;*.flac;*.ogg;*.webm;*.wma\0所有文件 (*.*)\0*.*\0\0"
            .encode_utf16()
            .collect();
    let title: Vec<u16> = "选择本地音频文件（最大 128 MiB）\0".encode_utf16().collect();
    let mut buf = vec![0u16; 4096];
    let mut ofn: OPENFILENAMEW = unsafe { std::mem::zeroed() };
    ofn.lStructSize = std::mem::size_of::<OPENFILENAMEW>() as u32;
    ofn.lpstrFilter = filter.as_mut_ptr();
    ofn.nFilterIndex = 1;
    ofn.lpstrFile = buf.as_mut_ptr();
    ofn.nMaxFile = buf.len() as u32;
    ofn.lpstrTitle = title.as_ptr();
    ofn.Flags = OFN_FILEMUSTEXIST | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR;
    let ok = unsafe { GetOpenFileNameW(&mut ofn) };
    if ok == 0 {
        return Ok(None);
    }
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    let path = OsString::from_wide(&buf[..end]).to_string_lossy().to_string();
    if path.trim().is_empty() {
        Ok(None)
    } else {
        Ok(Some(path))
    }
}

#[cfg(not(windows))]
fn pick_audio_path_platform() -> Result<Option<String>> {
    Ok(None)
}

#[cfg(windows)]
fn is_msix_packaged_platform() -> bool {
    use windows_sys::Win32::Foundation::ERROR_INSUFFICIENT_BUFFER;
    use windows_sys::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};

    type GetCurrentPackageFullNameFn = unsafe extern "system" fn(*mut u32, *mut u16) -> i32;

    let kernel32: Vec<u16> = "kernel32.dll\0".encode_utf16().collect();
    unsafe {
        let module = GetModuleHandleW(kernel32.as_ptr());
        if module.is_null() {
            return false;
        }
        let proc = GetProcAddress(module, b"GetCurrentPackageFullName\0".as_ptr());
        let Some(func) = proc else {
            return false;
        };
        let get_pkg: GetCurrentPackageFullNameFn = std::mem::transmute(func);
        let mut len: u32 = 0;
        let rc = get_pkg(&mut len, std::ptr::null_mut());
        rc == ERROR_INSUFFICIENT_BUFFER as i32 && len > 0
    }
}

#[cfg(not(windows))]
fn is_msix_packaged_platform() -> bool {
    false
}

/// 解析 MSIX / Microsoft Store 打包态的系统沙盒数据目录：
/// `%LOCALAPPDATA%\Packages\<PackageFamilyName>\LocalState`。
/// 非打包进程（或无法取得包族名）返回 `None`，由调用方回退到通用数据目录。
pub fn msix_local_state_dir() -> Option<std::path::PathBuf> {
    let pfn = current_package_family_name()?;
    let local_app_data = std::env::var_os("LOCALAPPDATA").filter(|value| !value.is_empty())?;
    Some(msix_local_state_path(Path::new(&local_app_data), &pfn))
}

fn msix_local_state_path(local_app_data: &Path, package_family_name: &str) -> std::path::PathBuf {
    local_app_data
        .join("Packages")
        .join(package_family_name)
        .join("LocalState")
}

#[cfg(windows)]
fn current_package_family_name() -> Option<String> {
    use windows_sys::Win32::Foundation::ERROR_INSUFFICIENT_BUFFER;
    use windows_sys::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};

    type GetCurrentPackageFamilyNameFn = unsafe extern "system" fn(*mut u32, *mut u16) -> u32;

    let kernel32: Vec<u16> = "kernel32.dll\0".encode_utf16().collect();
    unsafe {
        let module = GetModuleHandleW(kernel32.as_ptr());
        if module.is_null() {
            return None;
        }
        let proc = GetProcAddress(module, b"GetCurrentPackageFamilyName\0".as_ptr())?;
        let get_pfn: GetCurrentPackageFamilyNameFn = std::mem::transmute(proc);
        let mut len: u32 = 0;
        let rc = get_pfn(&mut len, std::ptr::null_mut());
        if rc != ERROR_INSUFFICIENT_BUFFER || len == 0 {
            return None;
        }
        let mut buf = vec![0u16; len as usize];
        let mut cap = len;
        let rc = get_pfn(&mut cap, buf.as_mut_ptr());
        if rc != 0 {
            return None;
        }
        let end = buf.iter().position(|&unit| unit == 0).unwrap_or(buf.len());
        if end == 0 {
            return None;
        }
        String::from_utf16(&buf[..end])
            .ok()
            .filter(|name| !name.trim().is_empty())
    }
}

#[cfg(not(windows))]
fn current_package_family_name() -> Option<String> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn msix_local_state_path_matches_store_sandbox_layout() {
        let local = Path::new(r"C:\Users\demo\AppData\Local");
        assert_eq!(
            msix_local_state_path(local, "Sandyzzx.StellaJot_abc123"),
            local.join("Packages").join("Sandyzzx.StellaJot_abc123").join("LocalState")
        );
    }
}
