//! Windows local snip. The frozen desktop lives only in GDI bitmaps on the
//! selection thread; only the selected pixels cross the IPC boundary.
//!
//! A.3b: create the hidden picker + two back buffers first, hide app windows
//! centrally, wait for desktop composition, capture a clean base, pre-compose
//! the first dim frame, then show once. Every move updates an off-screen
//! composite (dim + clear selection + border + hint) and paints it with one
//! BitBlt so black/white flashes and per-move alpha work never reach the screen.
//! Selected pixels are copied from the untouched base before the picker is
//! destroyed; PNG encoding happens after the caller restores app windows.
use crate::{
    error::{ApiError, Result},
    util::base64_encode,
};
use std::{
    mem::size_of,
    ptr::{null, null_mut},
    time::Duration,
};
use windows_sys::{
    core::w,
    Win32::{
        Foundation::{HMODULE, HWND, LPARAM, LRESULT, RECT, WPARAM},
        Graphics::{Dwm::DwmFlush, Gdi::*},
        System::LibraryLoader::GetModuleHandleW,
        UI::{
            Input::KeyboardAndMouse::{ReleaseCapture, SetCapture, SetFocus},
            WindowsAndMessaging::*,
        },
    },
};

const PICKER_HINT: &str = "拖动框选文字    ·    Esc 或右键取消";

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

fn hint_region(width: i32) -> RECT {
    RECT {
        left: 0,
        top: 24,
        right: width,
        bottom: 64,
    }
}

/// 选区最终像素（仅原始清晰 RGB，不含暗层/边线/提示）。编码在恢复窗口之后。
/// 截图时是否隐藏星便签自身窗口；未设置或值非法时默认隐藏。
pub fn should_hide_windows(setting: Option<bool>) -> bool {
    setting.unwrap_or(true)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CapturedPixels {
    pub width: u32,
    pub height: u32,
    pub rgb: Vec<u8>,
}

impl CapturedPixels {
    pub fn encode_png_data_url(&self) -> Result<String> {
        let width = self.width as usize;
        let height = self.height as usize;
        if width == 0 || height == 0 {
            return Err(ApiError::internal("选区为空，请重新截图"));
        }
        if width * height > 16_000_000 {
            return Err(ApiError::internal("选区过大，请缩小截图区域"));
        }
        if self.rgb.len() != width * height * 3 {
            return Err(ApiError::internal("截图像素数据不完整，请重试"));
        }
        let mut bytes = Vec::new();
        let mut encoder = png::Encoder::new(&mut bytes, self.width, self.height);
        encoder.set_color(png::ColorType::Rgb);
        encoder.set_compression(png::Compression::Fast);
        encoder
            .write_header()
            .and_then(|mut writer| writer.write_image_data(&self.rgb))
            .map_err(|e| ApiError::internal(e.to_string()))?;
        Ok(format!("data:image/png;base64,{}", base64_encode(&bytes)))
    }
}

pub struct SelectionOutcome {
    pub pixels: Option<CapturedPixels>,
    /// 选区窗显示后因用户切换应用/外部点击失去焦点：恢复时不得把用户拉回。
    pub focus_lost: bool,
}

/// 32 位自上而下 DIB + 内存 DC。
struct Surface {
    dc: HDC,
    bitmap: HBITMAP,
    previous: HGDIOBJ,
    pixels: *mut u8,
    width: i32,
}

impl Surface {
    unsafe fn new(width: i32, height: i32) -> Result<Self> {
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
        let mut bits: *mut core::ffi::c_void = null_mut();
        let bitmap = if dc.is_null() {
            null_mut()
        } else {
            CreateDIBSection(screen, &info, DIB_RGB_COLORS, &mut bits, null_mut(), 0)
        };
        ReleaseDC(null_mut(), screen);
        if dc.is_null() || bitmap.is_null() || bits.is_null() {
            if !bitmap.is_null() {
                DeleteObject(bitmap);
            }
            if !dc.is_null() {
                DeleteDC(dc);
            }
            return Err(ApiError::internal("无法创建截图绘图缓冲，请重试或打开本地图片"));
        }
        let previous = SelectObject(dc, bitmap);
        if previous.is_null() {
            DeleteObject(bitmap);
            DeleteDC(dc);
            return Err(ApiError::internal("无法选择截图绘图缓冲"));
        }
        Ok(Self {
            dc,
            bitmap,
            previous,
            pixels: bits.cast(),
            width,
        })
    }

    unsafe fn dim_region_from(&self, base: &Surface, rect: RECT) {
        let w = rect.right - rect.left;
        let h = rect.bottom - rect.top;
        if w <= 0 || h <= 0 {
            return;
        }
        // Blend against a clean black backing in memory. Otherwise shrinking
        // the selection blends over its previous bright pixels and white frame.
        PatBlt(self.dc, rect.left, rect.top, w, h, BLACKNESS);
        AlphaBlend(
            self.dc,
            rect.left,
            rect.top,
            w,
            h,
            base.dc,
            rect.left,
            rect.top,
            w,
            h,
            BLENDFUNCTION {
                BlendOp: AC_SRC_OVER as u8,
                BlendFlags: 0,
                SourceConstantAlpha: 158,
                AlphaFormat: 0,
            },
        );
    }

    unsafe fn clear_rect_from(&self, base: &Surface, rect: RECT) {
        let w = rect.right - rect.left;
        let h = rect.bottom - rect.top;
        if w <= 0 || h <= 0 {
            return;
        }
        BitBlt(
            self.dc,
            rect.left,
            rect.top,
            w,
            h,
            base.dc,
            rect.left,
            rect.top,
            SRCCOPY,
        );
    }
}

impl Drop for Surface {
    fn drop(&mut self) {
        unsafe {
            SelectObject(self.dc, self.previous);
            DeleteObject(self.bitmap);
            DeleteDC(self.dc);
        }
    }
}

struct Selection {
    hwnd: HWND,
    instance: HMODULE,
    width: i32,
    height: i32,
    origin_x: i32,
    origin_y: i32,
    base: Surface,
    composite: Surface,
    start: Option<(i32, i32)>,
    rect: RECT,
    done: bool,
    accepted: bool,
    focus_lost: bool,
    armed: bool,
    hint_visible: bool,
}

impl Selection {
    unsafe fn new(x: i32, y: i32, width: i32, height: i32) -> Result<Self> {
        if !(1..=32767).contains(&width)
            || !(1..=32767).contains(&height)
            || i64::from(width) * i64::from(height) > 64_000_000
        {
            return Err(ApiError::internal("屏幕范围过大，请打开本地图片"));
        }
        // 先准备隐藏窗口与两个内存缓冲，再隐藏其它窗口。
        let base = Surface::new(width, height)?;
        let composite = Surface::new(width, height)?;
        let instance = GetModuleHandleW(null());
        let class = w!("StellaJotRegionPicker");
        let wc = WNDCLASSW {
            hInstance: instance,
            lpszClassName: class,
            lpfnWndProc: Some(procedure),
            hCursor: LoadCursorW(null_mut(), IDC_CROSS),
            hbrBackground: null_mut(),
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
        Ok(Self {
            hwnd,
            instance,
            width,
            height,
            origin_x: x,
            origin_y: y,
            base,
            composite,
            start: None,
            rect: RECT::default(),
            done: false,
            accepted: false,
            focus_lost: false,
            armed: false,
            hint_visible: false,
        })
    }

    unsafe fn freeze_clean_desktop(&mut self) -> Result<()> {
        let screen = GetDC(null_mut());
        if screen.is_null() {
            return Err(ApiError::internal("无法读取桌面"));
        }
        let ok = BitBlt(
            self.base.dc,
            0,
            0,
            self.width,
            self.height,
            screen,
            self.origin_x,
            self.origin_y,
            SRCCOPY | CAPTUREBLT,
        );
        ReleaseDC(null_mut(), screen);
        if ok == 0 {
            return Err(ApiError::internal("截图失败，请重试或打开本地图片"));
        }
        Ok(())
    }

    unsafe fn draw_hint(&self) {
        let dc = self.composite.dc;
        SetBkMode(dc, TRANSPARENT as i32);
        SetTextColor(dc, 0xffffff);
        let hint: Vec<u16> = PICKER_HINT.encode_utf16().collect();
        let mut area = RECT {
            left: 0,
            top: 32,
            right: self.width,
            bottom: 56,
        };
        DrawTextW(
            dc,
            hint.as_ptr(),
            hint.len() as i32,
            &mut area,
            DT_CENTER | DT_SINGLELINE | DT_VCENTER,
        );
    }

    unsafe fn prepare_first_frame(&mut self) {
        let full = RECT {
            left: 0,
            top: 0,
            right: self.width,
            bottom: self.height,
        };
        self.composite.dim_region_from(&self.base, full);
        self.draw_hint();
        self.hint_visible = true;
    }

    unsafe fn clear_hint(&mut self) {
        if !self.hint_visible {
            return;
        }
        let hint = hint_region(self.width);
        self.composite.dim_region_from(&self.base, hint);
        self.hint_visible = false;
    }

    unsafe fn restore_rect_to_dim(&self, rect: RECT) {
        if rect.right > rect.left && rect.bottom > rect.top {
            self.composite.dim_region_from(&self.base, rect);
        }
    }

    unsafe fn present(&self) {
        // Let the message loop dispatch WM_PAINT after the drag handler returns.
        // UpdateWindow would re-enter procedure while Selection is mutably borrowed.
        InvalidateRect(self.hwnd, null(), 0);
    }

    unsafe fn apply_rect(&mut self, next: RECT) {
        let old = self.rect;
        if next.left == old.left
            && next.top == old.top
            && next.right == old.right
            && next.bottom == old.bottom
        {
            return;
        }
        self.restore_rect_to_dim(old);
        if next.right > next.left && next.bottom > next.top {
            self.composite.clear_rect_from(&self.base, next);
            FrameRect(self.composite.dc, &next, GetStockObject(WHITE_BRUSH));
        }
        self.rect = next;
        self.present();
    }

    unsafe fn cancel_to_hint(&mut self) {
        self.start = None;
        self.restore_rect_to_dim(self.rect);
        self.rect = RECT::default();
        if !self.hint_visible {
            let hint = hint_region(self.width);
            self.composite.dim_region_from(&self.base, hint);
            self.draw_hint();
            self.hint_visible = true;
        }
        self.present();
    }

    unsafe fn begin_drag(&mut self, pos: (i32, i32)) {
        self.start = Some(pos);
        self.rect = RECT::default();
        self.clear_hint();
        self.present();
    }

    unsafe fn finish_drag(&mut self, pos: (i32, i32)) {
        let Some(start) = self.start.take() else {
            return;
        };
        let next = region(start, pos, self.width, self.height);
        if next.right - next.left >= 3 && next.bottom - next.top >= 3 {
            self.apply_rect(next);
            self.accepted = true;
            self.done = true;
        } else {
            // 小于 3px 当作未开始选择：恢复暗底与提示，继续等待框选。
            self.apply_rect(next);
            self.cancel_to_hint();
        }
    }

    unsafe fn take_pixels(&self) -> Result<Option<CapturedPixels>> {
        if !self.accepted {
            return Ok(None);
        }
        let r = self.rect;
        let width = (r.right - r.left) as usize;
        let height = (r.bottom - r.top) as usize;
        if width == 0 || height == 0 {
            return Ok(None);
        }
        if width * height > 16_000_000 {
            return Err(ApiError::internal("选区过大，请缩小截图区域"));
        }
        GdiFlush();
        let mut rgb = Vec::with_capacity(width * height * 3);
        for y in r.top..r.bottom {
            let offset = ((y * self.base.width + r.left) * 4) as usize;
            let row = std::slice::from_raw_parts(self.base.pixels.add(offset), width * 4);
            for pixel in row.chunks_exact(4) {
                rgb.extend_from_slice(&[pixel[2], pixel[1], pixel[0]]);
            }
        }
        Ok(Some(CapturedPixels {
            width: width as u32,
            height: height as u32,
            rgb,
        }))
    }
}

impl Drop for Selection {
    fn drop(&mut self) {
        unsafe {
            SetWindowLongPtrW(self.hwnd, GWLP_USERDATA, 0);
            ReleaseCapture();
            DestroyWindow(self.hwnd);
            UnregisterClassW(w!("StellaJotRegionPicker"), self.instance);
        }
    }
}

unsafe extern "system" fn procedure(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut Selection;
    if ptr.is_null() {
        return DefWindowProcW(hwnd, msg, wp, lp);
    }
    let pos = (lp as i16 as i32, (lp >> 16) as i16 as i32);
    match msg {
        WM_ERASEBKGND => return 1,
        WM_PAINT => {
            let mut ps = PAINTSTRUCT::default();
            let dst = BeginPaint(hwnd, &mut ps);
            if !dst.is_null() {
                let sel = &*ptr;
                BitBlt(
                    dst,
                    0,
                    0,
                    sel.width,
                    sel.height,
                    sel.composite.dc,
                    0,
                    0,
                    SRCCOPY,
                );
            }
            EndPaint(hwnd, &ps);
            return 0;
        }
        WM_CLOSE | WM_RBUTTONDOWN => {
            (*ptr).done = true;
            PostMessageW(hwnd, WM_NULL, 0, 0);
        }
        WM_KILLFOCUS => {
            let sel = &mut *ptr;
            if sel.armed && !sel.done {
                sel.focus_lost = true;
                sel.done = true;
                PostMessageW(hwnd, WM_NULL, 0, 0);
            }
        }
        WM_KEYDOWN if wp == 27 => {
            (*ptr).done = true;
        }
        WM_LBUTTONDOWN => {
            (*ptr).begin_drag(pos);
            SetCapture(hwnd);
        }
        WM_CAPTURECHANGED => {
            let sel = &mut *ptr;
            // 拖动中捕获被别的窗口夺走：取消本次框选并退出，调用方恢复窗口。
            if sel.start.is_some() && !sel.done {
                sel.start = None;
                sel.rect = RECT::default();
                sel.accepted = false;
                sel.done = true;
                PostMessageW(hwnd, WM_NULL, 0, 0);
            }
        }
        WM_MOUSEMOVE => {
            let sel = &mut *ptr;
            if let Some(start) = sel.start {
                let next = region(start, pos, sel.width, sel.height);
                sel.apply_rect(next);
            }
        }
        WM_LBUTTONUP => {
            (*ptr).finish_drag(pos);
            ReleaseCapture();
        }
        _ => return DefWindowProcW(hwnd, msg, wp, lp),
    }
    0
}

/// 等待桌面合成完成，确保被隐藏窗口不再残留在干净底图里。
/// `transitions_disabled` 为真表示已对目标窗口禁用 DWM 过渡动画，隐藏即时生效；
/// 否则需退化为等待完整的隐藏淡出时长（约 250ms），再刷新合成帧。
fn wait_for_composition(transitions_disabled: bool) {
    if !transitions_disabled {
        std::thread::sleep(Duration::from_millis(320));
    }
    unsafe {
        DwmFlush();
    }
    std::thread::sleep(Duration::from_millis(20));
    unsafe {
        DwmFlush();
    }
}

/// 在隐藏窗口与绘图缓冲就绪后调用 `hide_windows`，等待合成、冻结桌面、预绘首帧，
/// 再显示选区窗口并进入消息循环。`hide_windows` 返回是否已禁用窗口过渡动画；
/// `ensure_hidden` 在抓取前复核隐藏状态。调用方必须在返回后（含错误）恢复窗口。
pub fn capture_region<F, G>(hide_windows: F, ensure_hidden: G) -> Result<SelectionOutcome>
where
    F: FnOnce() -> bool,
    G: FnOnce(),
{
    unsafe {
        let origin_x = GetSystemMetrics(SM_XVIRTUALSCREEN);
        let origin_y = GetSystemMetrics(SM_YVIRTUALSCREEN);
        let width = GetSystemMetrics(SM_CXVIRTUALSCREEN);
        let height = GetSystemMetrics(SM_CYVIRTUALSCREEN);
        let mut selection = Selection::new(origin_x, origin_y, width, height)?;
        let transitions_disabled = hide_windows();
        wait_for_composition(transitions_disabled);
        ensure_hidden();
        wait_for_composition(true);
        selection.freeze_clean_desktop()?;
        selection.prepare_first_frame();
        let ptr: *mut Selection = &mut selection;
        SetWindowLongPtrW(selection.hwnd, GWLP_USERDATA, ptr as isize);
        // Focus, capture and painting can synchronously re-enter the window proc.
        // Never hold a reference to Selection across those Win32 calls.
        let hwnd = selection.hwnd;
        ShowWindow(hwnd, SW_SHOW);
        UpdateWindow(hwnd);
        SetForegroundWindow(hwnd);
        SetFocus(hwnd);
        selection.armed = true;
        let mut msg = MSG::default();
        while !selection.done {
            let result = GetMessageW(&mut msg, null_mut(), 0, 0);
            if result <= 0 {
                break;
            }
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        selection.armed = false;
        let focus_lost = selection.focus_lost;
        SetWindowLongPtrW(selection.hwnd, GWLP_USERDATA, 0);
        let pixels = selection.take_pixels()?;
        Ok(SelectionOutcome { pixels, focus_lost })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hide_windows_defaults_to_true_and_respects_explicit_false() {
        assert!(should_hide_windows(None));
        assert!(should_hide_windows(Some(true)));
        assert!(!should_hide_windows(Some(false)));
    }

    #[test]
    fn shrinking_selection_restores_same_dim_pixels_and_keeps_original_rgb() {
        // A hidden picker and generated pixels exercise real GDI compositing
        // without ever reading or displaying the desktop.
        unsafe {
            for _ in 0..10 {
                let mut picker = Selection::new(-320, 0, 320, 96).unwrap();
                let pixels = std::slice::from_raw_parts_mut(picker.base.pixels, 320 * 96 * 4);
                for pixel in pixels.chunks_exact_mut(4) {
                    pixel.copy_from_slice(&[50, 100, 200, 0]);
                }
                picker.prepare_first_frame();
                let before = GetPixel(picker.composite.dc, 70, 80);
                assert!(before & 255 > 0 && before & 255 < 200);
                picker.begin_drag((10, 70));
                picker.apply_rect(region((10, 70), (71, 91), 320, 96));
                assert_eq!(GetPixel(picker.composite.dc, 70, 80), 0xffffff);
                picker.finish_drag((30, 84));
                assert_eq!(GetPixel(picker.composite.dc, 70, 80), before);
                assert_eq!(GetPixel(picker.composite.dc, 55, 80), before);
                let captured = picker.take_pixels().unwrap().unwrap();
                assert_eq!((captured.width, captured.height), (20, 14));
                assert!(captured.rgb.chunks_exact(3).all(|p| p == [200, 100, 50]));
            }
        }
    }

    #[test]
    fn synthetic_selection_encodes_rgb_png_without_dim_or_border() {
        let pixels = CapturedPixels {
            width: 2,
            height: 2,
            rgb: vec![200, 100, 50, 10, 20, 30, 40, 50, 60, 70, 80, 90],
        };
        let url = pixels.encode_png_data_url().unwrap();
        let png =
            crate::util::base64_decode(url.strip_prefix("data:image/png;base64,").unwrap()).unwrap();
        let mut decoder = png::Decoder::new(std::io::Cursor::new(png)).read_info().unwrap();
        let mut data = [0; 12];
        let output = decoder.next_frame(&mut data).unwrap();
        assert_eq!((output.width, output.height), (2, 2));
        assert_eq!(
            data,
            [200, 100, 50, 10, 20, 30, 40, 50, 60, 70, 80, 90]
        );
    }

    #[test]
    fn reversed_drag_is_clipped_to_bitmap() {
        let rect = region((450, 99), (-5, 4), 400, 90);
        assert_eq!(
            (rect.left, rect.top, rect.right, rect.bottom),
            (0, 4, 400, 90)
        );
    }

    #[test]
    fn hint_region_stays_within_selection_surface() {
        let hint = hint_region(320);
        assert!(hint.left >= 0 && hint.right <= 320);
        assert!(hint.top >= 0 && hint.bottom <= 96);
    }
}
