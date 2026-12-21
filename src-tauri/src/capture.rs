//! Windows local snip. The frozen desktop lives only in a GDI bitmap on
//! the selection thread. Only the selected pixels cross the IPC boundary.
use crate::{
    error::{ApiError, Result},
    util::base64_encode,
};
use std::{
    mem::size_of,
    ptr::{null, null_mut},
};
use windows_sys::{
    core::w,
    Win32::{
        Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM},
        Graphics::{Dwm::DwmFlush, Gdi::*},
        System::LibraryLoader::GetModuleHandleW,
        UI::{
            Input::KeyboardAndMouse::{ReleaseCapture, SetCapture, SetFocus},
            WindowsAndMessaging::*,
        },
    },
};

fn region(start: (i32, i32), end: (i32, i32), width: i32, height: i32) -> RECT {
    let (x, y) = start;
    let (u, v) = end;
    RECT {
        left: x.min(u).clamp(0, width),
        right: x.max(u).clamp(0, width),
        top: y.min(v).clamp(0, height),
        bottom: y.max(v).clamp(0, height),
    }
}

struct Frame {
    dc: HDC,
    bitmap: HBITMAP,
    previous: HGDIOBJ,
    pixels: *mut u8,
    width: i32,
    height: i32,
    start: Option<(i32, i32)>,
    rect: RECT,
    done: bool,
    accepted: bool,
}
impl Drop for Frame {
    fn drop(&mut self) {
        unsafe {
            SelectObject(self.dc, self.previous);
            DeleteObject(self.bitmap);
            DeleteDC(self.dc);
        }
    }
}

impl Frame {
    unsafe fn freeze(x: i32, y: i32, width: i32, height: i32) -> Result<Self> {
        if !(1..=32767).contains(&width)
            || !(1..=32767).contains(&height)
            || i64::from(width) * i64::from(height) > 64_000_000
        {
            return Err(ApiError::internal("屏幕范围过大，请打开本地图片"));
        }
        let info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as _,
                biWidth: width,
                biHeight: -height,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB,
                ..Default::default()
            },
            ..Default::default()
        };
        let screen = GetDC(null_mut());
        if screen.is_null() {
            return Err(ApiError::internal("无法读取桌面"));
        }
        let dc = CreateCompatibleDC(screen);
        let mut bits = null_mut();
        let bitmap = CreateDIBSection(screen, &info, DIB_RGB_COLORS, &mut bits, null_mut(), 0);
        let previous = SelectObject(dc, bitmap);
        let frame = Frame {
            dc,
            bitmap,
            previous,
            pixels: bits.cast(),
            width,
            height,
            start: None,
            rect: RECT::default(),
            done: false,
            accepted: false,
        };
        let ok = !bits.is_null()
            && !previous.is_null()
            && BitBlt(dc, 0, 0, width, height, screen, x, y, SRCCOPY | CAPTUREBLT) != 0;
        ReleaseDC(null_mut(), screen);
        if !ok {
            return Err(ApiError::internal("截图失败，请重试或打开本地图片"));
        }
        Ok(frame)
    }
    unsafe fn draw(&self, hwnd: HWND) {
        let mut ps = PAINTSTRUCT::default();
        let dst = BeginPaint(hwnd, &mut ps);
        let (w, h) = (self.width, self.height);
        PatBlt(dst, 0, 0, w, h, BLACKNESS);
        AlphaBlend(
            dst,
            0,
            0,
            w,
            h,
            self.dc,
            0,
            0,
            w,
            h,
            BLENDFUNCTION {
                BlendOp: AC_SRC_OVER as u8,
                BlendFlags: 0,
                SourceConstantAlpha: 158,
                AlphaFormat: 0,
            },
        );
        if self.start.is_some() {
            let r = &self.rect;
            BitBlt(
                dst,
                r.left,
                r.top,
                r.right - r.left,
                r.bottom - r.top,
                self.dc,
                r.left,
                r.top,
                SRCCOPY,
            );
            FrameRect(dst, r, GetStockObject(WHITE_BRUSH));
        } else {
            SetBkMode(dst, TRANSPARENT as i32);
            SetTextColor(dst, 0xffffff);
            let hint: Vec<u16> = "拖动框选文字    ·    Esc 或右键取消"
                .encode_utf16()
                .collect();
            let mut area = RECT {
                left: 0,
                top: 36,
                right: w,
                bottom: h,
            };
            DrawTextW(
                dst,
                hint.as_ptr(),
                hint.len() as i32,
                &mut area,
                DT_CENTER | DT_SINGLELINE,
            );
        }
        EndPaint(hwnd, &ps);
    }
    unsafe fn encode(&self) -> Result<String> {
        GdiFlush();
        let r = self.rect;
        let width = (r.right - r.left) as usize;
        let height = (r.bottom - r.top) as usize;
        if width * height > 16_000_000 {
            return Err(ApiError::internal("选区过大，请缩小截图区域"));
        }
        let mut rgb = Vec::with_capacity(width * height * 3);
        for y in r.top..r.bottom {
            let offset = ((y * self.width + r.left) * 4) as usize;
            let row = std::slice::from_raw_parts(self.pixels.add(offset), width * 4);
            for p in row.chunks_exact(4) {
                rgb.extend_from_slice(&[p[2], p[1], p[0]])
            }
        }
        let mut bytes = Vec::new();
        let mut encoder = png::Encoder::new(&mut bytes, width as u32, height as u32);
        encoder.set_color(png::ColorType::Rgb);
        encoder.set_compression(png::Compression::Fast);
        encoder
            .write_header()
            .and_then(|mut writer| writer.write_image_data(&rgb))
            .map_err(|e| ApiError::internal(e.to_string()))?;
        Ok(format!("data:image/png;base64,{}", base64_encode(&bytes)))
    }
}

// The window and its stack-owned Frame never leave this thread. Use raw
// pointer accesses across Win32 calls because focus/capture can re-enter.
unsafe extern "system" fn procedure(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut Frame;
    if ptr.is_null() {
        return DefWindowProcW(hwnd, msg, wp, lp);
    }
    let pos = (lp as i16 as i32, (lp >> 16) as i16 as i32);
    match msg {
        WM_PAINT => (*ptr).draw(hwnd),
        WM_CLOSE | WM_KILLFOCUS | WM_RBUTTONDOWN => {
            (*ptr).done = true;
            // Focus can be lost via a sent message while GetMessage is blocked.
            PostMessageW(hwnd, WM_NULL, 0, 0);
        }
        WM_KEYDOWN if wp == 27 => (*ptr).done = true,
        WM_LBUTTONDOWN => {
            (*ptr).start = Some(pos);
            SetCapture(hwnd);
        }
        WM_MOUSEMOVE | WM_LBUTTONUP => {
            if let Some(start) = (*ptr).start {
                let rect = region(start, pos, (*ptr).width, (*ptr).height);
                (*ptr).rect = rect;
                if msg == WM_LBUTTONUP {
                    ReleaseCapture();
                    if rect.right - rect.left >= 3 && rect.bottom - rect.top >= 3 {
                        (*ptr).accepted = true;
                        (*ptr).done = true;
                    } else {
                        (*ptr).start = None
                    }
                }
                InvalidateRect(hwnd, null(), 0);
            }
        }
        _ => return DefWindowProcW(hwnd, msg, wp, lp),
    }
    0
}

pub fn select() -> Result<Option<String>> {
    unsafe {
        DwmFlush();
        let x = GetSystemMetrics(SM_XVIRTUALSCREEN);
        let y = GetSystemMetrics(SM_YVIRTUALSCREEN);
        let width = GetSystemMetrics(SM_CXVIRTUALSCREEN);
        let height = GetSystemMetrics(SM_CYVIRTUALSCREEN);
        let mut frame = Frame::freeze(x, y, width, height)?;
        let instance = GetModuleHandleW(null());
        let class = w!("StellaJotRegionPicker");
        let wc = WNDCLASSW {
            hInstance: instance,
            lpszClassName: class,
            lpfnWndProc: Some(procedure),
            hCursor: LoadCursorW(null_mut(), IDC_CROSS),
            ..Default::default()
        };
        if RegisterClassW(&wc) == 0 {
            return Err(ApiError::internal("无法初始化截图工具"));
        }
        let hwnd = CreateWindowExW(
            WS_EX_TOOLWINDOW | WS_EX_TOPMOST,
            class,
            w!("星便签 · 框选文字"),
            WS_POPUP,
            x,
            y,
            width,
            height,
            null_mut(),
            null_mut(),
            instance,
            null(),
        );
        if hwnd.is_null() {
            UnregisterClassW(class, instance);
            return Err(ApiError::internal("无法显示截图选区"));
        }
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, &mut frame as *mut Frame as isize);
        ShowWindow(hwnd, SW_SHOW);
        SetForegroundWindow(hwnd);
        SetFocus(hwnd);
        let mut msg = MSG::default();
        while !frame.done && GetMessageW(&mut msg, null_mut(), 0, 0) > 0 {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
        DestroyWindow(hwnd);
        UnregisterClassW(class, instance);
        if frame.accepted {
            frame.encode().map(Some)
        } else {
            Ok(None)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn synthetic_selection_crops_bgra_and_emits_rgb_png() {
        // A synthetic top-down DIB keeps this test independent of desktop content.
        let mut pixels = [0u8; 4 * 4 * 4];
        pixels[24..28].copy_from_slice(&[50, 100, 200, 0]);
        let frame = std::mem::ManuallyDrop::new(Frame {
            dc: null_mut(),
            bitmap: null_mut(),
            previous: null_mut(),
            pixels: pixels.as_mut_ptr(),
            width: 4,
            height: 4,
            start: None,
            rect: region((2, 1), (4, 3), 4, 4),
            done: true,
            accepted: true,
        });
        let url = unsafe { frame.encode().unwrap() };
        let png = crate::util::base64_decode(url.strip_prefix("data:image/png;base64,").unwrap()).unwrap();
        let mut decoder = png::Decoder::new(std::io::Cursor::new(png)).read_info().unwrap();
        let mut data = [0; 12];
        let output = decoder.next_frame(&mut data).unwrap();
        assert_eq!((output.width, output.height), (2, 2));
        assert_eq!(data, [200, 100, 50, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    }

    #[test]
    fn reversed_drag_is_clipped_to_bitmap() {
        let rect = region((450, 99), (-5, 4), 400, 90);
        assert_eq!(
            (rect.left, rect.top, rect.right, rect.bottom),
            (0, 4, 400, 90)
        );
    }
}
