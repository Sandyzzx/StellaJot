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

/// 受控原生文件/文件夹选择器（Win32 GetOpenFileNameW / SHBrowseForFolderW，不放宽前端权限，§3.4）。
/// `kind`: `"zip"` 选择单文件备份 ZIP；`"dir"` 选择旧版 `backup-*` 文件夹。
pub fn pick_backup_path(kind: &str) -> Result<Option<String>> {
    match kind {
        "zip" | "dir" => pick_backup_path_platform(kind),
        other => Err(ApiError::validation(format!("未知选择类型：{other}"))),
    }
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
    let decoder = png::Decoder::new(Cursor::new(png_bytes));
    let mut reader = decoder
        .read_info()
        .map_err(|e| ApiError::validation(format!("PNG 解析失败：{e}")))?;
    let mut raw = vec![0u8; reader.output_buffer_size().unwrap_or(0)];
    let info = reader
        .next_frame(&mut raw)
        .map_err(|e| ApiError::validation(format!("PNG 解码失败：{e}")))?;
    let width = info.width as usize;
    let height = info.height as usize;
    if width == 0 || height == 0 || width > 16384 || height > 16384 {
        return Err(ApiError::validation("图片尺寸超出剪贴板允许范围"));
    }
    let bytes = &raw[..info.buffer_size()];
    let mut rgba = vec![0u8; width * height * 4];
    match info.color_type {
        png::ColorType::Rgba => {
            let len = rgba.len();
            if bytes.len() >= len {
                rgba.copy_from_slice(&bytes[..len]);
            }
        }
        png::ColorType::Rgb => {
            for i in 0..(width * height) {
                rgba[i * 4] = bytes[i * 3];
                rgba[i * 4 + 1] = bytes[i * 3 + 1];
                rgba[i * 4 + 2] = bytes[i * 3 + 2];
                rgba[i * 4 + 3] = 255;
            }
        }
        png::ColorType::Grayscale => {
            for i in 0..(width * height) {
                let g = bytes[i];
                rgba[i * 4] = g;
                rgba[i * 4 + 1] = g;
                rgba[i * 4 + 2] = g;
                rgba[i * 4 + 3] = 255;
            }
        }
        png::ColorType::GrayscaleAlpha => {
            for i in 0..(width * height) {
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
fn pick_backup_path_platform(kind: &str) -> Result<Option<String>> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;

    if kind == "zip" {
        use windows_sys::Win32::UI::Controls::Dialogs::{
            GetOpenFileNameW, OFN_FILEMUSTEXIST, OFN_NOCHANGEDIR, OFN_PATHMUSTEXIST,
            OPENFILENAMEW,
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
    } else {
        use windows_sys::Win32::System::Com::{
            CoInitializeEx, CoTaskMemFree, CoUninitialize, COINIT_APARTMENTTHREADED,
        };
        use windows_sys::Win32::UI::Shell::{
            SHBrowseForFolderW, SHGetPathFromIDListW, BIF_NEWDIALOGSTYLE, BIF_RETURNONLYFSDIRS,
            BROWSEINFOW,
        };
        let title: Vec<u16> = "选择旧版星便签备份文件夹\0".encode_utf16().collect();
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
}

#[cfg(not(windows))]
fn pick_backup_path_platform(_kind: &str) -> Result<Option<String>> {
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
