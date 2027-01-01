//! 桌面窗口壳：多窗口路由、单一系统托盘、全局快捷键、多屏几何自愈与窗口状态持久化。
//!
//! 纯函数 `clamp_geometry_to_work_area` 独立于 Tauri 运行时，可在单元测试中直接覆盖
//! 原屏正常、副屏拔出回主屏、负坐标与超宽超界等场景。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, PhysicalPosition, PhysicalSize,
    WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};

use crate::error::{ApiError, Result};
use crate::storage::Database;
use crate::util::now_ms;
use crate::AppState;

// ---------------------------------------------------------------- 纯几何模型与限幅

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkArea {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorDescriptor {
    pub id: String,
    #[serde(default)]
    pub name: Option<String>,
    pub work_area: WorkArea,
    #[serde(default)]
    pub is_primary: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowGeometry {
    pub monitor_id: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClampedGeometry {
    pub monitor_id: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub adjusted: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoredWindow {
    pub label: String,
    pub geometry: ClampedGeometry,
}

// ---------------------------------------------------------------- 右侧停靠与缩边（WP-06）

/// 主面板右侧停靠默认宽度（逻辑像素，默认 320，窄侧栏 320–520，拉宽至 ≥ 760 自动切入双栏宽窗，上限 1280）。
pub const MAIN_DOCK_WIDTH: f64 = 320.0;
/// 主面板展开宽度合法区间。
pub const MAIN_DOCK_MIN_WIDTH: f64 = 320.0;
pub const MAIN_DOCK_MAX_WIDTH: f64 = 1280.0;
/// 桌面宽窗模式触发阈值（逻辑像素，≥ 760 显示左侧 62px 导航栏与双栏笔记台）。
pub const MAIN_DOCK_WIDE_THRESHOLD: f64 = 760.0;
/// 一键切换宽窗时的默认宽度（逻辑像素）。
pub const MAIN_DOCK_WIDE_DEFAULT_WIDTH: f64 = 920.0;
/// 主面板默认高度（逻辑像素；停靠时高度取显示器工作区高度）。
pub const MAIN_DOCK_DEFAULT_HEIGHT: f64 = 780.0;
/// 缩边拉手条窗口宽度（逻辑像素；可见拉手 6px，命中区 12px）。
pub const DOCK_COLLAPSED_WIDTH: f64 = 12.0;
/// 缩边拉手条高度（逻辑像素）。
pub const DOCK_COLLAPSED_HEIGHT: f64 = 96.0;
/// 缩边拉手条宽度合法区间。
pub const DOCK_COLLAPSED_MIN_WIDTH: f64 = 12.0;
pub const DOCK_COLLAPSED_MAX_WIDTH: f64 = 16.0;
/// 新用户默认拉手距工作区顶部的偏移（逻辑像素），96 高时止于约 180。
pub const DOCK_HANDLE_DEFAULT_OFFSET: f64 = 84.0;
/// 兼容旧调用：已有手动位置按比例保存，不再作为新用户默认值。
pub const DOCK_HANDLE_DEFAULT_FRACTION: f64 = 1.0 / 3.0;

/// 快捷浮窗初始与最小尺寸（逻辑像素）：A.1 默认 440×96。
pub const QUICK_BAR_DEFAULT_WIDTH: f64 = 440.0;
pub const QUICK_BAR_DEFAULT_HEIGHT: f64 = 96.0;
pub const QUICK_BAR_MIN_WIDTH: f64 = 320.0;
pub const QUICK_BAR_MIN_HEIGHT: f64 = 96.0;
/// 快捷浮窗自动高度上限（实际还会被当前工作区高度限制）。
pub const QUICK_BAR_MAX_HEIGHT: f64 = 900.0;

/// 独立提醒小窗尺寸与边距（逻辑像素）。
pub const REMINDER_WINDOW_WIDTH: f64 = 308.0;
pub const REMINDER_WINDOW_HEIGHT: f64 = 140.0;
pub const REMINDER_WINDOW_EXPANDED_HEIGHT: f64 = 360.0;
pub const REMINDER_WINDOW_MARGIN: f64 = 16.0;

/// 提醒窗是否处于展开列表状态（用于重排/多屏自愈）。
static REMINDER_WINDOW_EXPANDED: AtomicBool = AtomicBool::new(false);

/// 主面板当前是否处于右侧缩边拉手态。
static MAIN_DOCK_COLLAPSED: AtomicBool = AtomicBool::new(false);
/// 正在以程序方式调整主面板几何：期间忽略 Moved/Resized 持久化，避免把缩边几何写进 window_states。
static MAIN_DOCK_LAYOUT_BUSY: AtomicBool = AtomicBool::new(false);

/// 主面板支持吸附收起的三条屏幕边缘（上 / 左 / 右；右上角收起按钮固定吸附右侧）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DockEdge {
    Right,
    Left,
    Top,
}

impl DockEdge {
    pub fn as_str(self) -> &'static str {
        match self {
            DockEdge::Right => "right",
            DockEdge::Left => "left",
            DockEdge::Top => "top",
        }
    }

    pub fn from_str_opt(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "right" => Some(DockEdge::Right),
            "left" => Some(DockEdge::Left),
            "top" => Some(DockEdge::Top),
            _ => None,
        }
    }
}

fn dock_edge_state() -> &'static Mutex<DockEdge> {
    static EDGE: OnceLock<Mutex<DockEdge>> = OnceLock::new();
    EDGE.get_or_init(|| Mutex::new(DockEdge::Right))
}

pub fn current_dock_edge() -> DockEdge {
    *dock_edge_state()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn set_current_dock_edge(edge: DockEdge) {
    let mut guard = dock_edge_state()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    *guard = edge;
}

/// 窗口几何持久化节流表（模块级，销毁窗口时回收键防泄漏）。
fn last_persist_map() -> &'static Mutex<HashMap<String, Instant>> {
    static LAST_PERSIST: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();
    LAST_PERSIST.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 当前主面板是否处于收边状态（供空闲调度线程按需降频）。
pub fn dock_is_collapsed_flag() -> bool {
    MAIN_DOCK_COLLAPSED.load(Ordering::SeqCst)
}

#[derive(Debug, Clone)]
struct HandlePositionsCache {
    by_monitor: HashMap<String, f64>,
    fallback: Option<f64>,
}

fn handle_positions_cache() -> &'static Mutex<Option<HandlePositionsCache>> {
    static CACHE: OnceLock<Mutex<Option<HandlePositionsCache>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

fn invalidate_handle_positions_cache() {
    let mut guard = handle_positions_cache()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    *guard = None;
}

/// 展开后记录的初始位置，防止刚展开就因为停在边缘触发拖拽吸附收起。
fn dock_expanded_origin() -> &'static Mutex<Option<(f64, f64)>> {
    static ORIGIN: OnceLock<Mutex<Option<(f64, f64)>>> = OnceLock::new();
    ORIGIN.get_or_init(|| Mutex::new(None))
}

static DOCK_SNAP_SEQ: AtomicU64 = AtomicU64::new(0);
const DOCK_SNAP_THRESHOLD_PX: f64 = 12.0;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Copy)]
struct DockRemembered {
    width: f64,
    height: f64,
    top_x: Option<f64>,
}

fn dock_remembered() -> &'static Mutex<Option<DockRemembered>> {
    static REMEMBERED: OnceLock<Mutex<Option<DockRemembered>>> = OnceLock::new();
    REMEMBERED.get_or_init(|| Mutex::new(None))
}

/// 右侧停靠矩形：紧贴工作区右边缘，高占满工作区高度。
pub fn dock_right_rect(work: &WorkArea, width: f64) -> DockRect {
    dock_rect_for_edge(work, DockEdge::Right, width, work.height, None)
}

/// 按目标吸附边缘计算展开矩形：左/右占满工作区高度；顶部紧贴上边缘并保留水平锚点与合理高度。
pub fn dock_rect_for_edge(
    work: &WorkArea,
    edge: DockEdge,
    width: f64,
    height: f64,
    anchor_x: Option<f64>,
) -> DockRect {
    let work_w = work.width.max(1.0);
    let work_h = work.height.max(1.0);
    let w = if width.is_finite() {
        width.clamp(1.0, work_w)
    } else {
        MAIN_DOCK_WIDTH.min(work_w)
    };
    match edge {
        DockEdge::Right => DockRect {
            x: work.x + work_w - w,
            y: work.y,
            width: w,
            height: work_h,
        },
        DockEdge::Left => DockRect {
            x: work.x,
            y: work.y,
            width: w,
            height: work_h,
        },
        DockEdge::Top => {
            let h = if height.is_finite() && height >= 360.0 {
                height.min(work_h)
            } else {
                MAIN_DOCK_DEFAULT_HEIGHT.min(work_h)
            };
            let max_x = work.x + (work_w - w).max(0.0);
            let default_x = work.x + ((work_w - w) * 0.5).max(0.0);
            let x = anchor_x
                .filter(|v| v.is_finite())
                .unwrap_or(default_x)
                .clamp(work.x, max_x);
            DockRect {
                x,
                y: work.y,
                width: w,
                height: h,
            }
        }
    }
}

/// 展开后的停靠矩形：宽恢复为记住的展开宽度（默认 320，限幅到工作区），按当前边缘摆放。
pub fn dock_expand_rect(work: &WorkArea, remembered_width: Option<f64>) -> DockRect {
    dock_expand_rect_for_edge(work, DockEdge::Right, remembered_width, None, None)
}

pub fn dock_expand_rect_for_edge(
    work: &WorkArea,
    edge: DockEdge,
    remembered_width: Option<f64>,
    remembered_height: Option<f64>,
    anchor_x: Option<f64>,
) -> DockRect {
    let work_w = work.width.max(1.0);
    let work_h = work.height.max(1.0);
    let preferred = remembered_width
        .filter(|width| width.is_finite() && *width > DOCK_COLLAPSED_MAX_WIDTH)
        .unwrap_or(MAIN_DOCK_WIDTH);
    let min_width = MAIN_DOCK_MIN_WIDTH.min(work_w);
    let max_width = MAIN_DOCK_MAX_WIDTH.max(min_width).min(work_w);
    let width = preferred.clamp(min_width, max_width);
    let height = remembered_height
        .filter(|h| h.is_finite() && *h >= 360.0)
        .unwrap_or(MAIN_DOCK_DEFAULT_HEIGHT.min(work_h));
    dock_rect_for_edge(work, edge, width, height, anchor_x)
}

/// 缩边拉手条矩形（兼容右侧默认接口）。
pub fn dock_collapsed_rect(work: &WorkArea) -> DockRect {
    dock_collapsed_rect_for_edge(work, DockEdge::Right, None)
}

/// 按上/左/右边缘计算缩边拉手条矩形：
/// - 左/右：12×96 竖向拉手；
/// - 上：96×12 横向拉手，贴工作区顶边。
pub fn dock_collapsed_rect_for_edge(
    work: &WorkArea,
    edge: DockEdge,
    anchor_pos: Option<f64>,
) -> DockRect {
    let work_w = work.width.max(1.0);
    let work_h = work.height.max(1.0);
    let thickness = DOCK_COLLAPSED_WIDTH
        .clamp(DOCK_COLLAPSED_MIN_WIDTH, DOCK_COLLAPSED_MAX_WIDTH);
    match edge {
        DockEdge::Right => {
            let width = thickness.min(work_w);
            let height = DOCK_COLLAPSED_HEIGHT.min(work_h);
            let max_y = work.y + (work_h - height).max(0.0);
            let y = anchor_pos
                .filter(|v| v.is_finite())
                .unwrap_or(work.y + DOCK_HANDLE_DEFAULT_OFFSET)
                .clamp(work.y, max_y);
            DockRect {
                x: work.x + work_w - width,
                y,
                width,
                height,
            }
        }
        DockEdge::Left => {
            let width = thickness.min(work_w);
            let height = DOCK_COLLAPSED_HEIGHT.min(work_h);
            let max_y = work.y + (work_h - height).max(0.0);
            let y = anchor_pos
                .filter(|v| v.is_finite())
                .unwrap_or(work.y + DOCK_HANDLE_DEFAULT_OFFSET)
                .clamp(work.y, max_y);
            DockRect {
                x: work.x,
                y,
                width,
                height,
            }
        }
        DockEdge::Top => {
            let width = DOCK_COLLAPSED_HEIGHT.min(work_w);
            let height = thickness.min(work_h);
            let max_x = work.x + (work_w - width).max(0.0);
            let default_x = work.x + ((work_w - width) * 0.5).max(0.0);
            let x = anchor_pos
                .filter(|v| v.is_finite())
                .unwrap_or(default_x)
                .clamp(work.x, max_x);
            DockRect {
                x,
                y: work.y,
                width,
                height,
            }
        }
    }
}

/// 根据拖动松手后的窗口矩形（及可选指针位置）判断是否贴近上/左/右边缘。
pub fn detect_snap_edge(
    win: &DockRect,
    work: &WorkArea,
    threshold: f64,
    cursor: Option<(f64, f64)>,
) -> Option<DockEdge> {
    let near_left = win.x <= work.x + threshold;
    let near_right = win.x + win.width >= work.x + work.width - threshold;
    let near_top = win.y <= work.y + threshold;
    if let Some((cx, cy)) = cursor {
        if cy <= work.y + threshold && cx > work.x + threshold && cx < work.x + work.width - threshold && !near_left && !near_right {
            return Some(DockEdge::Top);
        }
    }
    if near_left {
        return Some(DockEdge::Left);
    }
    if near_right {
        return Some(DockEdge::Right);
    }
    if near_top {
        return Some(DockEdge::Top);
    }
    None
}

/// 主面板尺寸（逻辑像素）是否处于缩边拉手态（支持左右竖条与顶部横条）。
pub fn is_collapsed_dock_width(width_logical: f64) -> bool {
    width_logical.is_finite() && width_logical > 0.0 && width_logical <= DOCK_COLLAPSED_MAX_WIDTH + 2.0
}

pub fn is_collapsed_dock_size(width_logical: f64, height_logical: f64) -> bool {
    is_collapsed_dock_width(width_logical)
        || (height_logical.is_finite()
            && height_logical > 0.0
            && height_logical <= DOCK_COLLAPSED_MAX_WIDTH + 2.0)
}

/// 启动时主面板摆放：
/// - `window_states` 中存在有效历史几何（有限且宽高 ≥ 100 逻辑像素）→ 按多屏安全 Clamp 恢复；
/// - 否则默认停靠到主显示器（或首个可用屏）工作区最右侧：宽 320、高占满工作区。
pub fn dock_initial_geometry(
    stored: Option<&WindowGeometry>,
    monitors: &[MonitorDescriptor],
    primary: Option<&MonitorDescriptor>,
) -> ClampedGeometry {
    if let Some(geometry) = stored.filter(|geometry| {
        geometry.x.is_finite()
            && geometry.y.is_finite()
            && geometry.width.is_finite()
            && geometry.height.is_finite()
            && geometry.width >= 100.0
            && geometry.height >= 100.0
    }) {
        return clamp_geometry_to_work_area(geometry, monitors, primary);
    }
    let target = primary
        .filter(|primary| {
            monitors.is_empty() || monitors.iter().any(|monitor| monitor.id == primary.id)
        })
        .or_else(|| monitors.iter().find(|monitor| monitor.is_primary))
        .or_else(|| monitors.first());
    let Some(target) = target else {
        return ClampedGeometry {
            monitor_id: "unknown".to_string(),
            x: 0.0,
            y: 0.0,
            width: MAIN_DOCK_WIDTH,
            height: MAIN_DOCK_DEFAULT_HEIGHT,
            adjusted: true,
        };
    };
    let rect = dock_right_rect(&target.work_area, MAIN_DOCK_WIDTH);
    ClampedGeometry {
        monitor_id: target.id.clone(),
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        adjusted: true,
    }
}

pub const DEFAULT_QUICK_BAR_SHORTCUT: &str = "Alt+Space";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShortcutStatus {
    pub accelerator: String,
    pub registered: bool,
    pub error: Option<String>,
    pub hint: String,
}

impl Default for ShortcutStatus {
    fn default() -> Self {
        Self {
            accelerator: DEFAULT_QUICK_BAR_SHORTCUT.to_string(),
            registered: false,
            error: None,
            hint: "默认 Alt+Space 唤起快捷浮窗；若未能启用，可改用托盘菜单「新建便签」，或在设置中修改。"
                .to_string(),
        }
    }
}

/// 校验并规范化全局热键组合（v0.3.0 §4.1）：
/// - 至少包含 Ctrl 或 Alt 之一，可附加 Shift，再加一个普通主按键；
/// - 拒绝单独修饰键、Shift+字母（无 Ctrl/Alt）、Win/Super/Meta 组合、Esc 与不支持的键。
pub fn normalize_quick_bar_shortcut(raw: &str) -> crate::error::Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(crate::error::ApiError::validation("热键组合不能为空"));
    }
    let mut has_ctrl = false;
    let mut has_alt = false;
    let mut has_shift = false;
    let mut main_key: Option<String> = None;

    for part in trimmed.split('+').map(str::trim).filter(|s| !s.is_empty()) {
        let lower = part.to_ascii_lowercase();
        match lower.as_str() {
            "ctrl" | "control" => has_ctrl = true,
            "alt" | "option" => has_alt = true,
            "shift" => has_shift = true,
            "win" | "super" | "meta" | "cmd" | "command" | "commandorcontrol" => {
                return Err(crate::error::ApiError::validation(
                    "不支持使用 Win / Meta 系统组合键",
                ));
            }
            "esc" | "escape" => {
                return Err(crate::error::ApiError::validation(
                    "Esc 保留用于取消录制，不能设为全局热键",
                ));
            }
            _ => {
                if main_key.is_some() {
                    return Err(crate::error::ApiError::validation(
                        "热键组合只能包含一个普通按键",
                    ));
                }
                let canonical = canonical_main_key(part).ok_or_else(|| {
                    crate::error::ApiError::validation(format!("不支持该按键作为全局热键：{part}"))
                })?;
                main_key = Some(canonical);
            }
        }
    }

    let Some(key) = main_key else {
        return Err(crate::error::ApiError::validation(
            "请同时按下一个普通按键，不能仅使用修饰键",
        ));
    };
    if !has_ctrl && !has_alt {
        return Err(crate::error::ApiError::validation(
            "热键组合必须至少包含 Ctrl 或 Alt 之一",
        ));
    }

    let mut parts: Vec<&str> = Vec::new();
    if has_ctrl {
        parts.push("Ctrl");
    }
    if has_alt {
        parts.push("Alt");
    }
    if has_shift {
        parts.push("Shift");
    }
    parts.push(&key);
    Ok(parts.join("+"))
}

fn canonical_main_key(token: &str) -> Option<String> {
    let trimmed = token.trim();
    if trimmed.len() == 1 {
        let ch = trimmed.chars().next()?;
        if ch.is_ascii_alphabetic() {
            return Some(ch.to_ascii_uppercase().to_string());
        }
        if ch.is_ascii_digit() {
            return Some(ch.to_string());
        }
        return match ch {
            '`' => Some("Backquote".to_string()),
            '-' => Some("Minus".to_string()),
            '=' => Some("Equal".to_string()),
            '[' => Some("BracketLeft".to_string()),
            ']' => Some("BracketRight".to_string()),
            ';' => Some("Semicolon".to_string()),
            '\'' => Some("Quote".to_string()),
            ',' => Some("Comma".to_string()),
            '.' => Some("Period".to_string()),
            '/' => Some("Slash".to_string()),
            '\\' => Some("Backslash".to_string()),
            _ => None,
        };
    }
    let lower = trimmed.to_ascii_lowercase();
    if let Some(num_str) = lower.strip_prefix('f') {
        if let Ok(n) = num_str.parse::<u8>() {
            if (1..=12).contains(&n) {
                return Some(format!("F{n}"));
            }
        }
    }
    match lower.as_str() {
        "space" | "spacebar" => Some("Space".to_string()),
        "tab" => Some("Tab".to_string()),
        "enter" | "return" => Some("Enter".to_string()),
        "backspace" => Some("Backspace".to_string()),
        "insert" => Some("Insert".to_string()),
        "delete" | "del" => Some("Delete".to_string()),
        "home" => Some("Home".to_string()),
        "end" => Some("End".to_string()),
        "pageup" => Some("PageUp".to_string()),
        "pagedown" => Some("PageDown".to_string()),
        "up" | "arrowup" => Some("Up".to_string()),
        "down" | "arrowdown" => Some("Down".to_string()),
        "left" | "arrowleft" => Some("Left".to_string()),
        "right" | "arrowright" => Some("Right".to_string()),
        "backquote" => Some("Backquote".to_string()),
        "minus" => Some("Minus".to_string()),
        "equal" => Some("Equal".to_string()),
        "bracketleft" => Some("BracketLeft".to_string()),
        "bracketright" => Some("BracketRight".to_string()),
        "semicolon" => Some("Semicolon".to_string()),
        "quote" => Some("Quote".to_string()),
        "comma" => Some("Comma".to_string()),
        "period" => Some("Period".to_string()),
        "slash" => Some("Slash".to_string()),
        "backslash" => Some("Backslash".to_string()),
        _ => None,
    }
}

/// 串行原子切换全局热键（带完整失败回退，纯逻辑供桌面与单测共用，v0.3.0 §4.1）：
/// 1. 校验并规范化新组合键；
/// 2. 先注册新键；失败则保留旧键与旧偏好；
/// 3. 注销旧键；失败则注销新键并回退旧状态；
/// 4. 持久化偏好；失败则恢复旧注册并撤销新注册，若回退也失败则如实反馈失效状态。
pub fn switch_quick_bar_shortcut_with_ops<FReg, FUnreg, FSave>(
    current: &ShortcutStatus,
    desired_raw: &str,
    mut register_fn: FReg,
    mut unregister_fn: FUnreg,
    mut persist_fn: FSave,
) -> (ShortcutStatus, Option<String>)
where
    FReg: FnMut(&str) -> std::result::Result<(), String>,
    FUnreg: FnMut(&str) -> std::result::Result<(), String>,
    FSave: FnMut(&str) -> std::result::Result<(), String>,
{
    let next_accel = match normalize_quick_bar_shortcut(desired_raw) {
        Ok(value) => value,
        Err(err) => {
            let mut stayed = current.clone();
            stayed.error = Some(err.message);
            let active = if current.registered {
                Some(current.accelerator.clone())
            } else {
                None
            };
            return (stayed, active);
        }
    };

    // 规范化后与当前已生效热键相同：确保偏好落盘并直接返回成功。
    if current.registered && current.accelerator.eq_ignore_ascii_case(&next_accel) {
        if let Err(err) = persist_fn(&next_accel) {
            let mut stayed = current.clone();
            stayed.error = Some(format!("保存热键偏好失败：{err}"));
            return (stayed, Some(current.accelerator.clone()));
        }
        return (
            ShortcutStatus {
                accelerator: next_accel.clone(),
                registered: true,
                error: None,
                hint: format!("当前使用 {next_accel} 唤起快捷浮窗；可在设置中随时修改。"),
            },
            Some(next_accel),
        );
    }

    // Step 1: 先注册新键
    if let Err(err) = register_fn(&next_accel) {
        let mut stayed = current.clone();
        stayed.error = Some(format!(
            "{next_accel} 注册失败（{err}）。已保留原有设置，请换一个组合键重试。"
        ));
        let active = if current.registered {
            Some(current.accelerator.clone())
        } else {
            None
        };
        return (stayed, active);
    }

    // Step 2: 若之前有已注册旧键且不同于新键，则注销旧键
    let had_old = current.registered && !current.accelerator.eq_ignore_ascii_case(&next_accel);
    if had_old {
        if let Err(err) = unregister_fn(&current.accelerator) {
            // 回退：注销刚刚注册的新键，保留旧键与旧偏好
            let rollback_ok = unregister_fn(&next_accel).is_ok();
            let mut stayed = current.clone();
            stayed.registered = rollback_ok && current.registered;
            stayed.error = Some(if rollback_ok {
                format!("注销旧热键 {} 失败（{err}），已回退保留原热键。", current.accelerator)
            } else {
                format!(
                    "注销旧热键 {} 失败且回退撤销 {} 失败（{err}），请重启应用或使用托盘菜单「新建便签」。",
                    current.accelerator, next_accel
                )
            });
            let active = if stayed.registered {
                Some(stayed.accelerator.clone())
            } else {
                None
            };
            return (stayed, active);
        }
    }

    // Step 3: 持久化偏好
    if let Err(err) = persist_fn(&next_accel) {
        let _ = unregister_fn(&next_accel);
        let restored_old = if had_old {
            register_fn(&current.accelerator).is_ok()
        } else {
            false
        };
        let mut stayed = current.clone();
        stayed.registered = restored_old;
        stayed.error = Some(if restored_old {
            format!("保存热键偏好失败（{err}），已恢复原有热键 {}。", current.accelerator)
        } else if had_old {
            format!(
                "保存热键偏好失败（{err}），且恢复旧热键 {} 失败。请重试或改用托盘菜单「新建便签」。",
                current.accelerator
            )
        } else {
            format!("保存热键偏好失败（{err}），新热键未启用。请重试或改用托盘菜单「新建便签」。")
        });
        let active = if stayed.registered {
            Some(stayed.accelerator.clone())
        } else {
            None
        };
        return (stayed, active);
    }

    (
        ShortcutStatus {
            accelerator: next_accel.clone(),
            registered: true,
            error: None,
            hint: format!("当前使用 {next_accel} 唤起快捷浮窗；可在设置中随时修改。"),
        },
        Some(next_accel),
    )
}

/// 把窗口几何安全限幅到显示器可用工作区。
///
/// - 优先保留原显示器（`geometry.monitor_id` 仍存在时）；
/// - 原显示器已拔出/不可用时回退到主显示器（无主屏信息则回退到第一个可用屏）并居中；
/// - 窗口尺寸超过工作区时收缩到工作区大小，位置越界时夹回工作区，负坐标屏幕按工作区
///   绝对坐标处理（例如左侧副屏 `x=-1920` 内的合法位置保持不变）。
pub fn clamp_geometry_to_work_area(
    geometry: &WindowGeometry,
    available_monitors: &[MonitorDescriptor],
    primary_monitor: Option<&MonitorDescriptor>,
) -> ClampedGeometry {
    let original = available_monitors
        .iter()
        .find(|monitor| monitor.id == geometry.monitor_id);
    let fallback = original.is_none();
    let target: Option<&MonitorDescriptor> = match original {
        Some(monitor) => Some(monitor),
        None => primary_monitor
            .filter(|primary| {
                available_monitors.is_empty()
                    || available_monitors
                        .iter()
                        .any(|monitor| monitor.id == primary.id)
            })
            .or_else(|| available_monitors.iter().find(|monitor| monitor.is_primary))
            .or_else(|| available_monitors.first()),
    };
    let Some(target) = target else {
        return ClampedGeometry {
            monitor_id: geometry.monitor_id.clone(),
            x: geometry.x,
            y: geometry.y,
            width: geometry.width,
            height: geometry.height,
            adjusted: false,
        };
    };

    let area = target.work_area;
    let area_w = area.width.max(1.0);
    let area_h = area.height.max(1.0);
    let width = geometry.width.max(1.0).min(area_w);
    let height = geometry.height.max(1.0).min(area_h);
    let (x, y) = if fallback {
        (
            area.x + ((area_w - width) / 2.0),
            area.y + ((area_h - height) / 2.0),
        )
    } else {
        let max_x = area.x + (area_w - width);
        let max_y = area.y + (area_h - height);
        (geometry.x.clamp(area.x, max_x), geometry.y.clamp(area.y, max_y))
    };
    let adjusted = fallback
        || target.id != geometry.monitor_id
        || (x - geometry.x).abs() > f64::EPSILON
        || (y - geometry.y).abs() > f64::EPSILON
        || (width - geometry.width).abs() > f64::EPSILON
        || (height - geometry.height).abs() > f64::EPSILON;
    ClampedGeometry {
        monitor_id: target.id.clone(),
        x,
        y,
        width,
        height,
        adjusted,
    }
}

// 窗口状态持久化（save_window_state / get_window_state / list_window_states）
// 已迁入跨平台内核 crates/stellajot-core/src/storage/mod.rs。

// ---------------------------------------------------------------- 显示器与运行时辅助

fn monitor_id_of(monitor: &tauri::Monitor) -> String {
    if let Some(name) = monitor.name() {
        if !name.trim().is_empty() {
            return name.clone();
        }
    }
    let position = monitor.position();
    format!("monitor-{}-{}", position.x, position.y)
}

fn work_area_of(monitor: &tauri::Monitor) -> WorkArea {
    let scale = monitor.scale_factor().max(0.1);
    let work_area = monitor.work_area();
    WorkArea {
        x: work_area.position.x as f64 / scale,
        y: work_area.position.y as f64 / scale,
        width: work_area.size.width as f64 / scale,
        height: work_area.size.height as f64 / scale,
    }
}

pub fn monitor_descriptor(monitor: &tauri::Monitor) -> MonitorDescriptor {
    MonitorDescriptor {
        id: monitor_id_of(monitor),
        name: monitor.name().cloned(),
        work_area: work_area_of(monitor),
        is_primary: false,
    }
}

pub fn monitor_descriptors(app: &AppHandle) -> (Vec<MonitorDescriptor>, Option<MonitorDescriptor>) {
    let primary = app.primary_monitor().ok().flatten();
    let primary_id = primary.as_ref().map(monitor_id_of);
    let mut list = Vec::new();
    if let Ok(monitors) = app.available_monitors() {
        for monitor in monitors.iter() {
            let mut descriptor = monitor_descriptor(monitor);
            descriptor.is_primary = primary_id.as_deref() == Some(descriptor.id.as_str());
            list.push(descriptor);
        }
    }
    let mut primary_descriptor = primary.as_ref().map(|monitor| {
        let mut descriptor = monitor_descriptor(monitor);
        descriptor.is_primary = true;
        descriptor
    });
    if primary_descriptor.is_none() {
        primary_descriptor = list.iter().find(|monitor| monitor.is_primary).cloned();
    }
    if list.is_empty() {
        if let Some(primary) = &primary_descriptor {
            list.push(primary.clone());
        }
    }
    (list, primary_descriptor)
}

fn current_monitor_id(window: &WebviewWindow) -> Option<String> {
    window
        .current_monitor()
        .ok()
        .flatten()
        .map(|monitor| monitor_id_of(&monitor))
}

fn logical_geometry_of(window: &WebviewWindow, monitor_id: Option<String>) -> WindowGeometry {
    let scale = window.scale_factor().unwrap_or(1.0).max(0.1);
    let position = window.outer_position().unwrap_or(PhysicalPosition::new(0, 0));
    let size = window.outer_size().unwrap_or(PhysicalSize::new(300, 420));
    WindowGeometry {
        monitor_id: monitor_id.unwrap_or_else(|| "unknown".to_string()),
        x: position.x as f64 / scale,
        y: position.y as f64 / scale,
        width: size.width as f64 / scale,
        height: size.height as f64 / scale,
    }
}

fn apply_geometry(window: &WebviewWindow, geometry: &ClampedGeometry) -> Result<()> {
    let scale = window.scale_factor().unwrap_or(1.0).max(0.1);
    window
        .set_position(PhysicalPosition::new(
            (geometry.x * scale).round() as i32,
            (geometry.y * scale).round() as i32,
        ))
        .map_err(|error| ApiError::internal(format!("设置窗口位置失败：{error}")))?;
    window
        .set_size(PhysicalSize::new(
            (geometry.width * scale).round().max(1.0) as u32,
            (geometry.height * scale).round().max(1.0) as u32,
        ))
        .map_err(|error| ApiError::internal(format!("设置窗口尺寸失败：{error}")))?;
    Ok(())
}

fn persist_window_geometry(app: &AppHandle, label: &str) -> Result<()> {
    // 缩边拉手态或程序化停靠布局过程中绝不把 12px 拉手几何写入 window_states。
    if label == "main-dock"
        && (MAIN_DOCK_COLLAPSED.load(Ordering::SeqCst)
            || MAIN_DOCK_LAYOUT_BUSY.load(Ordering::SeqCst))
    {
        return Ok(());
    }
    let Some(state) = app.try_state::<Arc<AppState>>() else {
        return Ok(());
    };
    let Some(window) = app.get_webview_window(label) else {
        return Ok(());
    };
    let existing = state.db.get_window_state(label)?;
    let monitor_id = current_monitor_id(&window)
        .or_else(|| existing.as_ref().map(|row| row.monitor_id.clone()));
    let geometry = logical_geometry_of(&window, monitor_id);
    let geometry_json = serde_json::to_string(&geometry)?;
    // 失焦和收边前都会到这里。位置未变时无需在草稿写入前后再提交相同的窗口状态。
    if label == "main-dock"
        && existing.as_ref().is_some_and(|row| {
            row.monitor_id == geometry.monitor_id && row.geometry_json == geometry_json
        })
    {
        return Ok(());
    }
    let view_json = existing
        .as_ref()
        .map(|row| row.view_json.clone())
        .unwrap_or_else(|| "{}".to_string());
    state
        .db
        .save_window_state(label, &geometry.monitor_id, &geometry_json, &view_json)?;
    Ok(())
}

/// 窗口移动/缩放/失焦时持久化状态；快捷框失焦自动隐藏并保留草稿；
/// 主面板的关闭请求（Alt+F4 / 系统关闭）改为隐藏到托盘，绝不销毁窗口（WP-06 修复托盘点击无反应）。
pub fn handle_window_event(window: &tauri::Window, event: &tauri::WindowEvent) {
    let label = window.label().to_string();
    match event {
        tauri::WindowEvent::CloseRequested { api, .. } if label == "main-dock" => {
            // 关闭主窗口等同收边：保留草稿并缩回当前吸附边缘，绝不销毁窗口。
            api.prevent_close();
            let _ = dock_collapse_to_current_edge(window.app_handle());
        }
        tauri::WindowEvent::Focused(true) => {
            // 任何星便签窗口重新获得焦点都算返回应用：取消失去计时与旧收起请求。
            dock_on_foreground_gained(window.app_handle());
        }
        tauri::WindowEvent::Focused(false) => {
            // 从失焦开始复核，让保存窗口位置的耗时与焦点交接等待重叠。
            dock_note_leave_observed(now_ms());
            let app = window.app_handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(FOCUS_SETTLE_MS as u64));
                let _ = maybe_auto_collapse_dock(&app);
            });
            if label == "quick-bar" {
                let _ = persist_quick_bar_geometry(window.app_handle(), None);
            } else {
                let _ = persist_window_geometry(window.app_handle(), &label);
            }
        }
        tauri::WindowEvent::Destroyed => {
            dock_on_window_destroyed(window.app_handle(), &label);
        }
        tauri::WindowEvent::ScaleFactorChanged { .. } => {
            if matches!(label.as_str(), "quick-bar" | "main-dock") {
                let app = window.app_handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(120));
                    let _ = ensure_windows_visible(&app);
                });
            }
        }
        tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) => {
            if label == "quick-bar" {
                return;
            }
            if label == "main-dock"
                && (MAIN_DOCK_COLLAPSED.load(Ordering::SeqCst)
                    || MAIN_DOCK_LAYOUT_BUSY.load(Ordering::SeqCst))
            {
                return;
            }
            let should_persist = {
                let mut guard = last_persist_map()
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                let now = Instant::now();
                match guard.get(&label) {
                    Some(last) if now.duration_since(*last) < Duration::from_millis(600) => false,
                    _ => {
                        guard.insert(label.clone(), now);
                        true
                    }
                }
            };
            if should_persist {
                let _ = persist_window_geometry(window.app_handle(), &label);
            }
            if label == "main-dock" && matches!(event, tauri::WindowEvent::Moved(_)) {
                schedule_main_dock_edge_snap_check(window.app_handle().clone());
            }
        }
        _ => {}
    }
}

// ---------------------------------------------------------------- 主面板右侧停靠运行时

#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockActivityInput {
    pub activity: Option<bool>,
    pub editing: Option<bool>,
    pub composing: Option<bool>,
    pub dragging: Option<bool>,
    pub menu_open: Option<bool>,
    pub blocking: Option<bool>,
    pub has_content: Option<bool>,
}

/// 仅真实临时操作会推迟收边；普通编辑、菜单、设置页与已有正文都不再暂停离开判定。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DockDeferKind {
    Composing,
    FileDialog,
    Screenshot,
    Dragging,
    WindowTransition,
}

impl DockDeferKind {
    fn parse(value: &str) -> Option<Self> {
        match value {
            "composing" => Some(Self::Composing),
            "file_dialog" => Some(Self::FileDialog),
            "screenshot" => Some(Self::Screenshot),
            "dragging" => Some(Self::Dragging),
            "window_transition" => Some(Self::WindowTransition),
            _ => None,
        }
    }
}

/// 失焦后短暂复核窗口归属，避免把星便签内部焦点交接误判成离开应用。
pub const FOCUS_SETTLE_MS: i64 = 60;
/// 手动展开后等待系统激活窗口的宽限；避免刚弹出就被立即收边。
pub const MANUAL_ACTIVATE_GRACE_MS: i64 = 600;
/// 等待前端写草稿确认的最长时间；超时后允许重新请求，绝不无确认强行收边。
pub const COLLAPSE_ACK_TIMEOUT_MS: i64 = 5000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CollapseTarget {
    Dock,
    QuickBar,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct PendingCollapse {
    id: u64,
    requested_at: i64,
    /// 本次请求需要刷盘确认的目标窗口；任一目标失败只阻断自身，不影响另一窗口。
    targets: Vec<CollapseTarget>,
}

impl PendingCollapse {
    fn has_target(&self, target: CollapseTarget) -> bool {
        self.targets.contains(&target)
    }
}

#[derive(Debug, Default)]
struct DockRuntime {
    /// 按窗口标签保存各自的操作令牌（token -> 操作类型），旧 token 不会影响新的操作。
    defers: HashMap<String, HashMap<String, DockDeferKind>>,
    pending_away_since: Option<i64>,
    away_since: Option<i64>,
    activation_pending_since: Option<i64>,
    pending_collapse: Option<PendingCollapse>,
    suppress_retry: bool,
    next_request_id: u64,
}

impl DockRuntime {
    fn begin_defer(&mut self, label: &str, kind: DockDeferKind, token: &str) {
        if token.is_empty() || label.is_empty() {
            return;
        }
        self.defers
            .entry(label.to_string())
            .or_default()
            .insert(token.to_string(), kind);
    }

    fn end_defer(&mut self, label: &str, token: &str) -> bool {
        let Some(map) = self.defers.get_mut(label) else {
            return false;
        };
        let removed = map.remove(token).is_some();
        if map.is_empty() {
            self.defers.remove(label);
        }
        removed
    }

    fn forget_window(&mut self, label: &str) {
        self.defers.remove(label);
    }

    fn has_defers(&self) -> bool {
        self.defers.values().any(|map| !map.is_empty())
    }

    fn handle_drag_active(&self, token: &str) -> bool {
        self.defers.get("main-dock").and_then(|ops| ops.get(token))
            == Some(&DockDeferKind::Dragging)
    }

    fn active_defer_count(&self) -> usize {
        self.defers.values().map(HashMap::len).sum()
    }

    fn has_kind(&self, kind: DockDeferKind) -> bool {
        self.defers
            .values()
            .any(|map| map.values().any(|value| *value == kind))
    }

    fn reset_tracking(&mut self) {
        self.pending_away_since = None;
        self.away_since = None;
        self.activation_pending_since = None;
        self.pending_collapse = None;
        self.suppress_retry = false;
    }

    fn on_foreground_gained(&mut self) -> Option<u64> {
        self.pending_away_since = None;
        self.away_since = None;
        self.activation_pending_since = None;
        self.suppress_retry = false;
        self.pending_collapse.take().map(|pending| pending.id)
    }

    fn pending_has_target(&self, id: u64, target: CollapseTarget) -> bool {
        self.pending_collapse
            .as_ref()
            .map(|pending| pending.id == id && pending.has_target(target))
            .unwrap_or(false)
    }

    /// 结算某一目标的确认；仅当所有目标都已结算时移除 pending 请求，返回是否找到匹配。
    fn settle_target(&mut self, id: u64, target: CollapseTarget) -> bool {
        let Some(pending) = self.pending_collapse.as_mut() else {
            return false;
        };
        if pending.id != id || !pending.has_target(target) {
            return false;
        }
        pending.targets.retain(|item| *item != target);
        if pending.targets.is_empty() {
            self.pending_collapse = None;
        }
        true
    }

    fn note_leave_observed(&mut self, now: i64) {
        if self.activation_pending_since.is_none() {
            self.pending_away_since.get_or_insert(now);
        }
    }
}

fn dock_runtime() -> &'static Mutex<DockRuntime> {
    static RUNTIME: OnceLock<Mutex<DockRuntime>> = OnceLock::new();
    RUNTIME.get_or_init(|| Mutex::new(DockRuntime::default()))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CollapseEventPayload {
    request_id: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DockGuardSnapshot {
    pub last_activity_ms: i64,
    pub interacted: bool,
    pub editing: bool,
    pub composing: bool,
    pub dragging: bool,
    pub menu_open: bool,
    pub blocking: bool,
    pub has_content: bool,
    pub deferred: bool,
    pub active_defers: usize,
}

impl DockGuardSnapshot {
    pub fn paused(&self) -> bool {
        self.deferred
    }
}

fn snapshot_runtime(runtime: &DockRuntime) -> DockGuardSnapshot {
    let composing = runtime.has_kind(DockDeferKind::Composing);
    let dragging = runtime.has_kind(DockDeferKind::Dragging);
    let file_dialog = runtime.has_kind(DockDeferKind::FileDialog);
    let screenshot = runtime.has_kind(DockDeferKind::Screenshot);
    let active_defers = runtime.active_defer_count();
    DockGuardSnapshot {
        last_activity_ms: now_ms(),
        interacted: false,
        // 旧版 editing/menu/hasContent 标记已废止：只保留诊断用的真实临时操作状态。
        editing: false,
        composing,
        dragging,
        menu_open: false,
        blocking: file_dialog || screenshot,
        has_content: false,
        deferred: active_defers > 0,
        active_defers,
    }
}

pub fn dock_guard_snapshot() -> DockGuardSnapshot {
    let runtime = dock_runtime().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    snapshot_runtime(&runtime)
}

/// 旧版活动上报仅保留接口兼容：绝不把编辑/菜单/内容/阻塞标记写入收边判定，避免旧 IPC 卡死。
pub fn dock_report_activity(_input: DockActivityInput) -> DockGuardSnapshot {
    dock_guard_snapshot()
}

pub fn dock_defer_begin(label: &str, kind: &str, token: &str) {
    let Some(kind) = DockDeferKind::parse(kind) else {
        return;
    };
    let mut runtime = dock_runtime().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    runtime.begin_defer(label, kind, token);
}

pub fn dock_defer_end(label: &str, token: &str) -> bool {
    let mut runtime = dock_runtime().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    runtime.end_defer(label, token)
}

/// 后端自身发起的临时操作（框选截图、快捷窗拖动）的 RAII 保护，结束/取消/线程退出自动释放。
pub struct DockDeferGuard {
    label: String,
    token: String,
}

impl Drop for DockDeferGuard {
    fn drop(&mut self) {
        dock_defer_end(&self.label, &self.token);
    }
}

pub fn begin_system_defer(kind: &str, token: &str) -> DockDeferGuard {
    let unique = format!("{token}-{}", uuid::Uuid::new_v4());
    dock_defer_begin("__system__", kind, &unique);
    DockDeferGuard {
        label: "__system__".to_string(),
        token: unique,
    }
}

/// 内部创建/切换子窗口期间的 RAII 保护：防止 WebView2 建窗耗时超过 FOCUS_SETTLE_MS 导致立即收边并锁定私密空间。
fn begin_window_transition_defer(app: &AppHandle, token: &str) -> DockDeferGuard {
    let unique = format!("{token}-{}", uuid::Uuid::new_v4());
    let cancelled = {
        let mut runtime = dock_runtime().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        runtime.begin_defer("__system__", DockDeferKind::WindowTransition, &unique);
        runtime.pending_away_since = None;
        runtime.away_since = None;
        runtime.pending_collapse.take().map(|pending| pending.id)
    };
    if let Some(request_id) = cancelled {
        let payload = CollapseEventPayload { request_id };
        let _ = app.emit("dock:collapse-cancelled", payload.clone());
        let _ = app.emit("quickbar:collapse-cancelled", payload);
    }
    DockDeferGuard {
        label: "__system__".to_string(),
        token: unique,
    }
}

/// 内部子窗口创建/聚焦完成后的短暂激活宽限（不清除主面板其他临时操作令牌）。
fn dock_on_window_transition_complete() {
    let mut runtime = dock_runtime().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    runtime.reset_tracking();
    runtime.activation_pending_since = Some(now_ms());
}

/// 星便签任一窗口获得焦点：取消离开计时和未完成的收起请求。
pub fn dock_on_foreground_gained(app: &AppHandle) {
    let cancelled = {
        let mut runtime = dock_runtime().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        runtime.on_foreground_gained()
    };
    if let Some(request_id) = cancelled {
        let payload = CollapseEventPayload { request_id };
        let _ = app.emit("dock:collapse-cancelled", payload.clone());
        let _ = app.emit("quickbar:collapse-cancelled", payload);
    }
}

/// 主面板或其他应用窗口失焦时记录离开观察起点，由随后短复核确认。
pub fn dock_note_leave_observed(now: i64) {
    let mut runtime = dock_runtime().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    runtime.note_leave_observed(now);
}

/// 手动展开/显示时重置跟踪并等待窗口获得激活，防止刚展开就被立即收起。
pub fn dock_on_manual_expand() {
    let mut runtime = dock_runtime().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    runtime.reset_tracking();
    runtime.forget_window("main-dock");
    runtime.activation_pending_since = Some(now_ms());
}

/// 窗口显示/启动时重置跟踪；不再保留“空白窗口有焦点也自动收起”的例外。
pub fn dock_guard_on_show(_interacted: bool) {
    let mut runtime = dock_runtime().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    runtime.reset_tracking();
    runtime.forget_window("main-dock");
}

fn dock_guard_on_collapse() {
    let mut runtime = dock_runtime().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    // 同一请求若还包含快捷浮窗目标，主面板收边后保留该目标等待快捷浮窗确认。
    let preserved = runtime.pending_collapse.take().and_then(|pending| {
        let mut remaining = pending.targets.clone();
        remaining.retain(|target| *target == CollapseTarget::QuickBar);
        if remaining.is_empty() {
            None
        } else {
            Some(PendingCollapse {
                id: pending.id,
                requested_at: pending.requested_at,
                targets: remaining,
            })
        }
    });
    runtime.reset_tracking();
    runtime.pending_collapse = preserved;
    // 只释放主面板自己的临时操作；快捷浮窗/独立便签窗的操作令牌继续各自有效。
    runtime.forget_window("main-dock");
    *handle_gesture().lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
}

/// 窗口销毁时释放归属于该窗口的临时操作，随后重新核对前台。
pub fn dock_on_window_destroyed(app: &AppHandle, label: &str) {
    {
        let mut persist = last_persist_map()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        persist.remove(label);
    }
    let cancelled = {
        let mut runtime = dock_runtime().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        runtime.forget_window(label);
        if label == "main-dock" {
            let cancelled = runtime.pending_collapse.take().map(|pending| pending.id);
            runtime.reset_tracking();
            cancelled
        } else {
            None
        }
    };
    if let Some(request_id) = cancelled {
        let _ = app.emit("dock:collapse-cancelled", CollapseEventPayload { request_id });
    }
    // 关闭独立预览窗时，若主面板仍展开且（私密预览窗关闭时）私密空间仍处于解锁态，将焦点还回主面板，
    // 避免 skip_taskbar 预览窗销毁后 Windows 将焦点交给桌面导致立即收边与锁定。
    if matches!(label, "img-preview" | "img-preview-vault") && !session_is_locked() {
        let should_refocus_dock = if label == "img-preview-vault" {
            app.try_state::<Arc<AppState>>()
                .is_some_and(|state| state.vault.is_unlocked())
        } else {
            true
        };
        if should_refocus_dock && !MAIN_DOCK_COLLAPSED.load(Ordering::SeqCst) {
            if let Some(dock) = app.get_webview_window("main-dock") {
                if dock.is_visible().unwrap_or(false) && !window_is_collapsed(&dock) {
                    dock_on_window_transition_complete();
                    let _ = dock.set_focus();
                }
            }
        }
    }
    let app_handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(FOCUS_SETTLE_MS as u64 + 10));
        let _ = maybe_auto_collapse_dock(&app_handle);
    });
}

/// 空闲自动收边模式：A.1 新增「立即（0 秒）」独立值；旧数字 0 与 "manual" 只表示仅手动。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IdleCollapseMode {
    Manual,
    Instant,
    Delayed(i64),
}

/// 读取空闲收边模式：`"instant"` 立即（离开应用）；`"manual"`/数字 0 仅手动；正数秒数延迟。
pub fn idle_collapse_mode(db: &Database) -> IdleCollapseMode {
    let value = db.get_setting_json("app.idle_collapse_sec").ok().flatten();
    match value {
        Some(Value::String(text)) => {
            let trimmed = text.trim();
            if trimmed.eq_ignore_ascii_case("instant") {
                IdleCollapseMode::Instant
            } else if trimmed.eq_ignore_ascii_case("manual") || trimmed.is_empty() || trimmed == "0" {
                IdleCollapseMode::Manual
            } else if let Ok(seconds) = trimmed.parse::<i64>() {
                if seconds <= 0 {
                    IdleCollapseMode::Manual
                } else {
                    IdleCollapseMode::Delayed(seconds.clamp(1, 86_400) * 1000)
                }
            } else {
                IdleCollapseMode::Instant
            }
        }
        Some(Value::Number(number)) => {
            let seconds = number.as_i64().unwrap_or(0);
            if seconds <= 0 {
                IdleCollapseMode::Manual
            } else {
                IdleCollapseMode::Delayed(seconds.clamp(1, 86_400) * 1000)
            }
        }
        _ => IdleCollapseMode::Instant,
    }
}

/// 读取延迟收边超时毫秒：仅手动与立即模式都返回 0（立即模式由离开应用判定，不走空闲计时）。
pub fn idle_collapse_timeout_ms(db: &Database) -> i64 {
    match idle_collapse_mode(db) {
        IdleCollapseMode::Delayed(ms) => ms,
        IdleCollapseMode::Manual | IdleCollapseMode::Instant => 0,
    }
}

/// Windows 上直接检查系统前台窗口（及其所属宿主）是否归属当前星便签进程：
/// 1) 规避 WebView2 子窗口持有键盘焦点时 Tao `is_focused()`（要求父 HWND 未收 WM_KILLFOCUS）误报 false；
/// 2) 规避新窗口刚由 CreateWindowEx 激活但尚未完成 WebView2 初始化进入 `webview_windows()` 的竞态窗口期。
#[cfg(windows)]
fn windows_foreground_belongs_to_app() -> bool {
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetAncestor, GetForegroundWindow, GetWindow, GetWindowThreadProcessId, GA_ROOTOWNER,
        GW_OWNER,
    };
    let fg = unsafe { GetForegroundWindow() };
    if fg.is_null() {
        return false;
    }
    let current_pid = std::process::id();
    let hwnd_is_ours = |hwnd: HWND| -> bool {
        if hwnd.is_null() {
            return false;
        }
        let mut pid: u32 = 0;
        unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
        pid == current_pid
    };
    if hwnd_is_ours(fg) {
        return true;
    }
    let owner = unsafe { GetWindow(fg, GW_OWNER) };
    if hwnd_is_ours(owner) {
        return true;
    }
    let root_owner = unsafe { GetAncestor(fg, GA_ROOTOWNER) };
    hwnd_is_ours(root_owner)
}

/// 当前是否有星便签自己的窗口处于焦点（同应用窗口切换、提醒窗、快捷框、原图预览窗均算内部交互）。
fn app_has_focused_window(app: &AppHandle) -> bool {
    #[cfg(windows)]
    {
        if windows_foreground_belongs_to_app() {
            return true;
        }
    }
    app.webview_windows()
        .values()
        .any(|window| window.is_focused().unwrap_or(false))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AutoCollapseOutcome {
    Idle,
    Cancelled(u64),
    Request(u64),
}

/// 纯状态机：只看前台归属、真实临时操作与离开时长；与鼠标位置和输入框内容无关。
fn evaluate_auto_collapse(
    runtime: &mut DockRuntime,
    mode: IdleCollapseMode,
    now: i64,
    focused: bool,
    deferred: bool,
) -> AutoCollapseOutcome {
    if focused {
        let cancelled = runtime.on_foreground_gained();
        return cancelled
            .map(AutoCollapseOutcome::Cancelled)
            .unwrap_or(AutoCollapseOutcome::Idle);
    }
    if deferred {
        runtime.pending_away_since = None;
        runtime.away_since = None;
        if let Some(pending) = runtime.pending_collapse.take() {
            return AutoCollapseOutcome::Cancelled(pending.id);
        }
        return AutoCollapseOutcome::Idle;
    }
    if mode == IdleCollapseMode::Manual {
        let cancelled = runtime.pending_collapse.take().map(|pending| pending.id);
        runtime.reset_tracking();
        return cancelled
            .map(AutoCollapseOutcome::Cancelled)
            .unwrap_or(AutoCollapseOutcome::Idle);
    }
    if let Some(since) = runtime.activation_pending_since {
        if now.saturating_sub(since) < MANUAL_ACTIVATE_GRACE_MS {
            return AutoCollapseOutcome::Idle;
        }
        runtime.activation_pending_since = None;
        runtime.pending_away_since.get_or_insert(now);
    }
    if runtime.away_since.is_none() {
        let pending_away = *runtime.pending_away_since.get_or_insert(now);
        if now.saturating_sub(pending_away) < FOCUS_SETTLE_MS {
            return AutoCollapseOutcome::Idle;
        }
        runtime.pending_away_since = None;
        runtime.away_since = Some(now);
    }
    let away_since = runtime.away_since.unwrap_or(now);
    let due = match mode {
        IdleCollapseMode::Instant => true,
        IdleCollapseMode::Delayed(timeout) => now.saturating_sub(away_since) >= timeout,
        IdleCollapseMode::Manual => false,
    };
    if !due || runtime.suppress_retry {
        return AutoCollapseOutcome::Idle;
    }
    if let Some(pending) = &runtime.pending_collapse {
        if now.saturating_sub(pending.requested_at) < COLLAPSE_ACK_TIMEOUT_MS {
            return AutoCollapseOutcome::Idle;
        }
        runtime.pending_collapse = None;
    }
    runtime.next_request_id = runtime.next_request_id.saturating_add(1);
    let request_id = runtime.next_request_id;
    runtime.pending_collapse = Some(PendingCollapse {
        id: request_id,
        requested_at: now,
        targets: Vec::new(),
    });
    AutoCollapseOutcome::Request(request_id)
}

/// 根据两个窗口实际展开/可见状态得出本次自动收起目标；主面板收起或隐藏时快捷浮窗仍可独立判定。
fn collapse_targets_for_windows(dock_active: bool, quick_active: bool) -> Vec<CollapseTarget> {
    let mut targets = Vec::new();
    if dock_active {
        targets.push(CollapseTarget::Dock);
    }
    if quick_active {
        targets.push(CollapseTarget::QuickBar);
    }
    targets
}

/// 只读内存状态，避免稳定前台或收边期间每帧跨线程查询窗口及数据库。
pub fn dock_needs_fast_poll() -> bool {
    let runtime = dock_runtime().lock().unwrap_or_else(|p| p.into_inner());
    runtime.pending_away_since.is_some() || runtime.activation_pending_since.is_some()
}

/// 后台空闲看门狗与失焦复核调用：主面板与快捷浮窗独立判定，满足条件时先请求前端确认草稿落盘，再执行收起。
pub fn maybe_auto_collapse_dock(app: &AppHandle) -> bool {
    let dock_active = app
        .get_webview_window("main-dock")
        .map(|window| window.is_visible().unwrap_or(false) && !window_is_collapsed(&window))
        .unwrap_or(false);
    let quick_active = app
        .get_webview_window("quick-bar")
        .map(|window| window.is_visible().unwrap_or(false))
        .unwrap_or(false);
    let active_targets = collapse_targets_for_windows(dock_active, quick_active);
    if active_targets.is_empty() {
        dock_runtime().lock().unwrap_or_else(|p| p.into_inner()).reset_tracking();
        return false;
    }
    if app_has_focused_window(app) {
        dock_on_foreground_gained(app);
        return false;
    }
    let Some(state) = app.try_state::<Arc<AppState>>() else {
        return false;
    };
    let mode = idle_collapse_mode(&state.db);
    let now = now_ms();
    let outcome = {
        let mut runtime = dock_runtime().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let deferred = runtime.has_defers();
        evaluate_auto_collapse(&mut runtime, mode, now, false, deferred)
    };
    match outcome {
        AutoCollapseOutcome::Idle => false,
        AutoCollapseOutcome::Cancelled(request_id) => {
            let payload = CollapseEventPayload { request_id };
            let _ = app.emit("dock:collapse-cancelled", payload.clone());
            let _ = app.emit("quickbar:collapse-cancelled", payload);
            false
        }
        AutoCollapseOutcome::Request(request_id) => {
            let targets = active_targets;
            {
                let mut runtime =
                    dock_runtime().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                if let Some(pending) = runtime.pending_collapse.as_mut() {
                    if pending.id == request_id {
                        pending.targets = targets.clone();
                    }
                }
            }
            let payload = CollapseEventPayload { request_id };
            if targets.contains(&CollapseTarget::Dock) {
                let _ = app.emit("dock:collapse-prepare", payload.clone());
            }
            if targets.contains(&CollapseTarget::QuickBar) {
                let _ = app.emit("quickbar:collapse-prepare", payload);
            }
            false
        }
    }
}

/// 前端完成草稿刷盘后确认：只有请求仍是最新且已离开星便签时才真正收边。
pub fn dock_collapse_ack(app: &AppHandle, request_id: u64, ok: bool) -> Result<bool> {
    let Some(window) = app.get_webview_window("main-dock") else {
        return Ok(false);
    };
    if !ok {
        let mut runtime = dock_runtime().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if runtime.pending_has_target(request_id, CollapseTarget::Dock) {
            runtime.settle_target(request_id, CollapseTarget::Dock);
            runtime.suppress_retry = true;
        }
        return Ok(false);
    }
    let focused = app_has_focused_window(app);
    let mode_allows = app
        .try_state::<Arc<AppState>>()
        .map(|state| !matches!(idle_collapse_mode(&state.db), IdleCollapseMode::Manual))
        .unwrap_or(false);
    let visible = window.is_visible().unwrap_or(false);
    let collapsed = window_is_collapsed(&window);
    let proceed = {
        let mut runtime = dock_runtime().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if !runtime.pending_has_target(request_id, CollapseTarget::Dock) {
            return Ok(false);
        }
        runtime.settle_target(request_id, CollapseTarget::Dock);
        let others_pending = runtime.pending_collapse.is_some();
        let still_left = !focused && !runtime.has_defers();
        if !still_left || !mode_allows || !visible || collapsed {
            if !others_pending {
                runtime.pending_away_since = None;
                runtime.away_since = None;
            }
            false
        } else {
            runtime.activation_pending_since = None;
            true
        }
    };
    if !proceed {
        let _ = app.emit("dock:collapse-cancelled", CollapseEventPayload { request_id });
        return Ok(false);
    }
    match dock_collapse_to_current_edge(app) {
        Ok(()) => Ok(true),
        Err(error) => Err(error),
    }
}

/// 快捷浮窗刷盘确认：失败暂停重试并保留窗口；成功且确认仍未回到星便签时隐藏并持久化几何。
pub fn quick_bar_collapse_ack(app: &AppHandle, request_id: u64, ok: bool) -> Result<bool> {
    if !ok {
        let mut runtime = dock_runtime().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if runtime.pending_has_target(request_id, CollapseTarget::QuickBar) {
            runtime.settle_target(request_id, CollapseTarget::QuickBar);
            runtime.suppress_retry = true;
        }
        return Ok(false);
    }
    let Some(window) = app.get_webview_window("quick-bar") else {
        return Ok(false);
    };
    let focused = app_has_focused_window(app);
    let mode_allows = app
        .try_state::<Arc<AppState>>()
        .map(|state| !matches!(idle_collapse_mode(&state.db), IdleCollapseMode::Manual))
        .unwrap_or(false);
    let visible = window.is_visible().unwrap_or(false);
    let proceed = {
        let mut runtime = dock_runtime().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if !runtime.pending_has_target(request_id, CollapseTarget::QuickBar) {
            return Ok(false);
        }
        runtime.settle_target(request_id, CollapseTarget::QuickBar);
        let others_pending = runtime.pending_collapse.is_some();
        let still_left = !focused && !runtime.has_defers();
        if !still_left || !mode_allows || !visible {
            if !others_pending {
                runtime.pending_away_since = None;
                runtime.away_since = None;
            }
            false
        } else {
            runtime.activation_pending_since = None;
            true
        }
    };
    if !proceed {
        let _ = app.emit("quickbar:collapse-cancelled", CollapseEventPayload { request_id });
        return Ok(false);
    }
    hide_quick_bar(app)?;
    Ok(true)
}

fn current_monitor_info(window: &WebviewWindow) -> Result<(String, WorkArea)> {
    let app = window.app_handle();
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| app.primary_monitor().ok().flatten())
        .or_else(|| {
            app.available_monitors()
                .ok()
                .and_then(|list| list.into_iter().next())
        })
        .ok_or_else(|| ApiError::internal("未找到可用的显示器工作区"))?;
    Ok((monitor_id_of(&monitor), work_area_of(&monitor)))
}

fn read_view_object(app: &AppHandle, label: &str) -> serde_json::Map<String, Value> {
    app.try_state::<Arc<AppState>>()
        .and_then(|state| state.db.get_window_state(label).ok().flatten())
        .and_then(|row| serde_json::from_str::<Value>(&row.view_json).ok())
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default()
}

fn update_window_view<F>(app: &AppHandle, label: &str, updater: F) -> Result<()>
where
    F: FnOnce(&mut serde_json::Map<String, Value>),
{
    let Some(state) = app.try_state::<Arc<AppState>>() else {
        return Ok(());
    };
    let existing = state.db.get_window_state(label)?;
    let window = app.get_webview_window(label);
    let (monitor_id, geometry_json) = match &existing {
        Some(row) => (row.monitor_id.clone(), row.geometry_json.clone()),
        None => {
            let Some(window) = window.as_ref() else {
                return Ok(());
            };
            let monitor = current_monitor_id(window).unwrap_or_else(|| "unknown".to_string());
            let geometry = logical_geometry_of(window, Some(monitor.clone()));
            (monitor, serde_json::to_string(&geometry)?)
        }
    };
    let mut view = existing
        .as_ref()
        .and_then(|row| serde_json::from_str::<Value>(&row.view_json).ok())
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default();
    updater(&mut view);
    state
        .db
        .save_window_state(label, &monitor_id, &geometry_json, &Value::Object(view).to_string())?;
    if label == "main-dock" {
        invalidate_handle_positions_cache();
    }
    Ok(())
}

fn dock_handle_stored_fraction(app: &AppHandle, monitor_id: &str) -> Option<f64> {
    {
        let guard = handle_positions_cache()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(cached) = guard.as_ref() {
            return cached
                .by_monitor
                .get(monitor_id)
                .copied()
                .or(cached.fallback)
                .filter(|value| value.is_finite())
                .map(|value| value.clamp(0.0, 1.0));
        }
    }
    let view = read_view_object(app, "main-dock");
    let mut by_monitor = HashMap::new();
    if let Some(map) = view.get("handlePositions").and_then(Value::as_object) {
        for (k, v) in map {
            if let Some(f) = v.as_f64().filter(|value| value.is_finite()) {
                by_monitor.insert(k.clone(), f.clamp(0.0, 1.0));
            }
        }
    }
    let fallback = view
        .get("handleY")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
        .map(|value| value.clamp(0.0, 1.0));
    let result = by_monitor.get(monitor_id).copied().or(fallback);
    let mut guard = handle_positions_cache()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    *guard = Some(HandlePositionsCache {
        by_monitor,
        fallback,
    });
    result
}

fn dock_handle_y_for_fraction(work: &WorkArea, rect: &DockRect, fraction: Option<f64>) -> f64 {
    match fraction.filter(|value| value.is_finite()).map(|value| value.clamp(0.0, 1.0)) {
        Some(value) => work.y + value * (work.height - rect.height).max(0.0),
        None => rect.y,
    }
}

fn dock_handle_y_for(app: &AppHandle, monitor_id: &str, work: &WorkArea, rect: &DockRect) -> f64 {
    dock_handle_y_for_fraction(work, rect, dock_handle_stored_fraction(app, monitor_id))
}

fn apply_dock_rect(window: &WebviewWindow, rect: DockRect, size_first: bool) -> Result<()> {
    MAIN_DOCK_LAYOUT_BUSY.store(true, Ordering::SeqCst);
    let outcome = (|| -> Result<()> {
        let set_size = || -> Result<()> {
            window
                .set_size(LogicalSize::new(rect.width.max(1.0), rect.height.max(1.0)))
                .map_err(|error| ApiError::internal(format!("设置主面板停靠尺寸失败：{error}")))
        };
        let set_position = || -> Result<()> {
            window
                .set_position(LogicalPosition::new(rect.x, rect.y))
                .map_err(|error| ApiError::internal(format!("设置主面板停靠位置失败：{error}")))
        };
        if size_first {
            set_size()?;
            set_position()?;
        } else {
            set_position()?;
            set_size()?;
        }
        Ok(())
    })();
    MAIN_DOCK_LAYOUT_BUSY.store(false, Ordering::SeqCst);
    outcome
}

fn window_is_collapsed(window: &WebviewWindow) -> bool {
    let scale = window.scale_factor().unwrap_or(1.0).max(0.1);
    window
        .outer_size()
        .map(|size| is_collapsed_dock_size(size.width as f64 / scale, size.height as f64 / scale))
        .unwrap_or(false)
}

/// 拖动主面板贴近上/左/右边缘并松手后，自动吸附到该边缘并收起。
fn schedule_main_dock_edge_snap_check(app: AppHandle) {
    let seq = DOCK_SNAP_SEQ.fetch_add(1, Ordering::SeqCst) + 1;
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(260));
        for _ in 0..20 {
            if DOCK_SNAP_SEQ.load(Ordering::SeqCst) != seq {
                return;
            }
            if !left_mouse_button_down() {
                break;
            }
            std::thread::sleep(Duration::from_millis(120));
        }
        if DOCK_SNAP_SEQ.load(Ordering::SeqCst) != seq {
            return;
        }
        if MAIN_DOCK_COLLAPSED.load(Ordering::SeqCst) || MAIN_DOCK_LAYOUT_BUSY.load(Ordering::SeqCst) {
            return;
        }
        let Some(window) = app.get_webview_window("main-dock") else {
            return;
        };
        if !window.is_visible().unwrap_or(false) || window_is_collapsed(&window) {
            return;
        }
        let Ok((_monitor_id, work)) = current_monitor_info(&window) else {
            return;
        };
        let scale = window.scale_factor().unwrap_or(1.0).max(0.1);
        let (Ok(pos), Ok(size)) = (window.outer_position(), window.outer_size()) else {
            return;
        };
        let win_rect = DockRect {
            x: pos.x as f64 / scale,
            y: pos.y as f64 / scale,
            width: size.width as f64 / scale,
            height: size.height as f64 / scale,
        };
        // 必须发生了实际的用户拖动位移（>= 16 逻辑像素），避免刚展开时停在边缘被立即收回。
        let origin = *dock_expanded_origin()
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if let Some((ox, oy)) = origin {
            let moved_dist = (win_rect.x - ox).abs().max((win_rect.y - oy).abs());
            if moved_dist < 16.0 {
                return;
            }
        }
        let cursor = app
            .cursor_position()
            .ok()
            .map(|c| (c.x as f64 / scale, c.y as f64 / scale));
        if let Some(edge) = detect_snap_edge(&win_rect, &work, DOCK_SNAP_THRESHOLD_PX, cursor) {
            let _ = dock_collapse_to_edge(&app, edge);
        }
    });
}

/// 主面板当前是否处于缩边拉手态。
pub fn dock_is_collapsed(app: &AppHandle) -> bool {
    match app.get_webview_window("main-dock") {
        Some(window) => window_is_collapsed(&window),
        None => false,
    }
}

pub fn dock_get_edge(app: &AppHandle) -> String {
    let view = read_view_object(app, "main-dock");
    if let Some(saved) = view
        .get("dockEdge")
        .and_then(Value::as_str)
        .and_then(DockEdge::from_str_opt)
    {
        set_current_dock_edge(saved);
    }
    current_dock_edge().as_str().to_string()
}

/// 右上角吸附按钮入口：始终吸附到右侧边缘并收起。
pub fn dock_collapse_right(app: &AppHandle) -> Result<()> {
    dock_collapse_to_edge(app, DockEdge::Right)
}

/// 自动收起或关闭请求：沿当前吸附边缘（上/左/右）收起。
pub fn dock_collapse_to_current_edge(app: &AppHandle) -> Result<()> {
    let edge = current_dock_edge();
    dock_collapse_to_edge(app, edge)
}

/// 把 `main-dock` 缩到指定边缘（上/左/右）的拉手条，并广播 `dock:edge` 与 `dock:collapsed`（true）。
pub fn dock_collapse_to_edge(app: &AppHandle, edge: DockEdge) -> Result<()> {
    let window = app
        .get_webview_window("main-dock")
        .ok_or_else(|| ApiError::not_found("主面板窗口尚未创建"))?;
    let (monitor_id, work) = current_monitor_info(&window)?;
    set_current_dock_edge(edge);
    let _ = update_window_view(app, "main-dock", |view| {
        view.insert("dockEdge".to_string(), serde_json::json!(edge.as_str()));
    });
    if MAIN_DOCK_COLLAPSED.load(Ordering::SeqCst) && window_is_collapsed(&window) {
        let _ = app.emit("dock:edge", edge.as_str());
        return Ok(());
    }
    let scale = window.scale_factor().unwrap_or(1.0).max(0.1);
    let current = window
        .outer_size()
        .unwrap_or_else(|_| PhysicalSize::new((MAIN_DOCK_WIDTH * scale) as u32, (MAIN_DOCK_DEFAULT_HEIGHT * scale) as u32));
    let current_pos = window.outer_position().ok();
    let current_width = (current.width as f64 / scale).clamp(MAIN_DOCK_MIN_WIDTH, MAIN_DOCK_MAX_WIDTH);
    let current_height = (current.height as f64 / scale).clamp(360.0, work.height.max(360.0));
    let top_x = current_pos.map(|p| p.x as f64 / scale);
    {
        let mut guard = dock_remembered()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = Some(DockRemembered {
            width: current_width,
            height: current_height,
            top_x,
        });
    }
    if !MAIN_DOCK_COLLAPSED.load(Ordering::SeqCst) && !window_is_collapsed(&window) {
        let _ = persist_window_geometry(app, "main-dock");
    }
    let anchor = match edge {
        DockEdge::Top => top_x.map(|tx| tx + (current_width - DOCK_COLLAPSED_HEIGHT) * 0.5),
        DockEdge::Left | DockEdge::Right => None,
    };
    let mut rect = dock_collapsed_rect_for_edge(&work, edge, anchor);
    if matches!(edge, DockEdge::Left | DockEdge::Right) {
        rect.y = dock_handle_y_for(app, &monitor_id, &work, &rect);
    }
    let _ = window.set_resizable(false);
    let (min_w, min_h) = match edge {
        DockEdge::Top => (DOCK_COLLAPSED_HEIGHT.min(work.width), DOCK_COLLAPSED_MIN_WIDTH),
        DockEdge::Left | DockEdge::Right => (DOCK_COLLAPSED_MIN_WIDTH, 96.0),
    };
    let _ = window.set_min_size(Some(LogicalSize::new(min_w, min_h)));
    let _ = window.set_max_size(None::<LogicalSize<f64>>);
    if let Err(err) = apply_dock_rect(&window, rect, true) {
        let _ = window.set_resizable(true);
        return Err(err);
    }
    let dock_was_focused = window.is_focused().unwrap_or(false);
    let _ = window.set_always_on_top(true);
    #[cfg(windows)]
    {
        if let Ok(hwnd) = window.hwnd() {
            unsafe {
                windows_sys::Win32::UI::WindowsAndMessaging::ShowWindow(
                    hwnd.0 as _,
                    windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNOACTIVATE,
                );
            }
        } else {
            let _ = window.show();
        }
    }
    #[cfg(not(windows))]
    {
        let _ = window.show();
    }
    MAIN_DOCK_COLLAPSED.store(true, Ordering::SeqCst);
    // 主面板收边不应连带埋没/隐藏已打开的独立编辑窗口（note-win-*）。
    if dock_was_focused {
        keep_open_note_windows_visible(app);
    }
    // P4 §5.2：收边立即锁定私密空间、中止私密录音并清零会话密钥。
    if let Some(state) = app.try_state::<std::sync::Arc<crate::AppState>>() {
        crate::lock_vault_and_cleanup(app, &state);
    }
    dock_guard_on_collapse();
    let _ = app.emit("dock:edge", edge.as_str());
    let _ = app.emit("dock:collapsed", true);
    Ok(())
}

#[derive(Debug, Clone)]
struct HandleGestureState {
    id: String,
    start_x: f64,
    start_y: f64,
    /// 已收尾/已取消的手势保留为墓碑，丢弃同一手势迟到的移动/收尾 IPC，直到下一个新手势出现。
    finished: bool,
}

fn handle_gesture() -> &'static Mutex<Option<HandleGestureState>> {
    static GESTURE: OnceLock<Mutex<Option<HandleGestureState>>> = OnceLock::new();
    GESTURE.get_or_init(|| Mutex::new(None))
}

/// 由指针屏幕逻辑纵坐标计算拉手窗口顶部位置与位置比例；优先使用手势快照，松手后不再重算鼠标位置。
fn handle_y_from_pointer(
    area: &WorkArea,
    rect: &DockRect,
    pointer_logical_y: f64,
    offset: f64,
) -> (f64, f64) {
    let travel = (area.height - rect.height).max(0.0);
    let local = (pointer_logical_y - area.y - offset.clamp(0.0, rect.height)).clamp(0.0, travel);
    let fraction = if travel > 0.0 {
        (local / travel).clamp(0.0, 1.0)
    } else {
        0.0
    };
    (area.y + local, fraction)
}

// The pointer offset is local to the handle. Live moves and the final release use the
// pointer snapshot carried by the gesture request; only legacy callers fall back to the OS cursor.
pub fn dock_move_handle(
    app: &AppHandle,
    offset: f64,
    finish: bool,
    pointer_y: Option<f64>,
    gesture_id: Option<&str>,
) -> Result<()> {
    if !MAIN_DOCK_COLLAPSED.load(Ordering::SeqCst) || !offset.is_finite() {
        return Ok(());
    }
    let window = app.get_webview_window("main-dock")
        .ok_or_else(|| ApiError::not_found("主面板窗口尚未创建"))?;
    let (monitor_id, area) = current_monitor_info(&window)?;
    let scale = window.scale_factor().unwrap_or(1.0).max(0.1);
    let edge = current_dock_edge();
    let rect = dock_collapsed_rect_for_edge(&area, edge, None);
    let (target_x, target_y, travel, fraction) = match edge {
        DockEdge::Top => {
            let cursor_x = app
                .cursor_position()
                .ok()
                .map(|c| c.x as f64 / scale)
                .unwrap_or(rect.x + rect.width * 0.5);
            let h_travel = (area.width - rect.width).max(0.0);
            let local = (cursor_x - area.x - offset.clamp(0.0, rect.width)).clamp(0.0, h_travel);
            let frac = if h_travel > 0.0 {
                (local / h_travel).clamp(0.0, 1.0)
            } else {
                0.5
            };
            (area.x + local, rect.y, h_travel, frac)
        }
        DockEdge::Left | DockEdge::Right => {
            let pointer_logical_y = match pointer_y.filter(|value| value.is_finite()) {
                Some(value) => value,
                None => {
                    let cursor = app.cursor_position().map_err(|e| ApiError::internal(e.to_string()))?;
                    cursor.y as f64 / scale
                }
            };
            let (ty, frac) = handle_y_from_pointer(&area, &rect, pointer_logical_y, offset);
            let v_travel = (area.height - rect.height).max(0.0);
            (rect.x, ty, v_travel, frac)
        }
    };
    // 只有仍按下的主面板拉手能发起移动。松手后的收尾另按已记录的手势核对。
    if let (false, Some(id)) = (finish, gesture_id) {
        let runtime = dock_runtime().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if !runtime.handle_drag_active(id) {
            return Ok(());
        }
    }
    let mut guard = handle_gesture().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(id) = gesture_id {
        match (&*guard, finish) {
            // 同一手势已取消/已收尾：迟到的移动或收尾 IPC 一律忽略，不重算、不二次保存。
            (Some(state), _) if state.id == id && state.finished => return Ok(()),
            (Some(state), true) if state.id != id => return Ok(()),
            (Some(state), false) if state.id != id => {
                // 本次按压开始，替换上一轮记录。
                let (current_x, current_y) = window
                    .outer_position()
                    .ok()
                    .map(|position| (position.x as f64 / scale, position.y as f64 / scale))
                    .unwrap_or((target_x, target_y));
                *guard = Some(HandleGestureState {
                    id: id.to_string(),
                    start_x: current_x,
                    start_y: current_y,
                    finished: false,
                });
            }
            (None, false) => {
                let (current_x, current_y) = window
                    .outer_position()
                    .ok()
                    .map(|position| (position.x as f64 / scale, position.y as f64 / scale))
                    .unwrap_or((target_x, target_y));
                *guard = Some(HandleGestureState {
                    id: id.to_string(),
                    start_x: current_x,
                    start_y: current_y,
                    finished: false,
                });
            }
            // 未经过任何移动记录的收尾请求（例如已取消手势的迟到 IPC）一律忽略。
            (None, true) => return Ok(()),
            _ => {}
        }
    }
    window.set_position(LogicalPosition::new(target_x, target_y))
        .map_err(|e| ApiError::internal(e.to_string()))?;
    if finish {
        if let Some(state) = guard.as_mut() {
            if gesture_id.map(|id| !state.finished && state.id == id).unwrap_or(true) {
                state.finished = true;
            }
        }
        if gesture_id.is_none() {
            *guard = None;
        }
        if travel > 0.0 && matches!(edge, DockEdge::Left | DockEdge::Right) {
            update_window_view(app, "main-dock", |view| {
                let positions = view
                    .entry("handlePositions".to_string())
                    .or_insert_with(|| serde_json::json!({}));
                if !positions.is_object() {
                    *positions = serde_json::json!({});
                }
                positions[&monitor_id] = serde_json::json!(fraction);
                view.insert("handleY".to_string(), serde_json::json!(fraction));
                view.insert("handleMonitorId".to_string(), serde_json::json!(monitor_id));
            })?;
        }
    }
    Ok(())
}

/// 取消/丢失捕获/失焦时结束拉手拖动并回到手势开始前的位置，不保存新位置。
pub fn dock_cancel_handle_move(app: &AppHandle, gesture_id: Option<&str>) -> Result<()> {
    let mut guard = handle_gesture().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let Some(state) = guard.clone() else {
        return Ok(());
    };
    if let Some(id) = gesture_id {
        if state.id != id {
            return Ok(());
        }
    }
    if state.finished {
        return Ok(());
    }
    if let Some(current) = guard.as_mut() {
        current.finished = true;
    }
    if !MAIN_DOCK_COLLAPSED.load(Ordering::SeqCst) {
        return Ok(());
    }
    let window = app
        .get_webview_window("main-dock")
        .ok_or_else(|| ApiError::not_found("主面板窗口尚未创建"))?;
    let (_, area) = current_monitor_info(&window)?;
    let edge = current_dock_edge();
    let rect = dock_collapsed_rect_for_edge(&area, edge, None);
    let (restored_x, restored_y) = match edge {
        DockEdge::Top => {
            let max_x = area.x + (area.width - rect.width).max(0.0);
            (state.start_x.clamp(area.x, max_x), rect.y)
        }
        DockEdge::Left | DockEdge::Right => {
            let max_y = area.y + (area.height - rect.height).max(0.0);
            (rect.x, state.start_y.clamp(area.y, max_y))
        }
    };
    window
        .set_position(LogicalPosition::new(restored_x, restored_y))
        .map_err(|e| ApiError::internal(e.to_string()))?;
    Ok(())
}

/// 清除全部按屏保存的拉手手动位置，把当前拉手恢复到功能区旁默认位置（不改变展开宽度）。
pub fn reset_dock_handle_position(app: &AppHandle) -> Result<()> {
    let Some(window) = app.get_webview_window("main-dock") else {
        return Ok(());
    };
    let (_monitor_id, work) = current_monitor_info(&window)?;
    update_window_view(app, "main-dock", |view| {
        view.remove("handlePositions");
        view.remove("handleY");
        view.remove("handleMonitorId");
    })?;
    if MAIN_DOCK_COLLAPSED.load(Ordering::SeqCst) || window_is_collapsed(&window) {
        let mut guard = handle_gesture().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(state) = guard.as_mut() {
            state.finished = true;
        }
        let rect = dock_collapsed_rect_for_edge(&work, current_dock_edge(), None);
        window
            .set_position(LogicalPosition::new(rect.x, rect.y))
            .map_err(|e| ApiError::internal(e.to_string()))?;
    }
    Ok(())
}

/// 恢复完整右侧停靠尺寸（宽恢复为记住的展开宽度 320–520，高占满工作区），始终置顶并广播 `dock:collapsed`（false）。
pub fn dock_expand_right(app: &AppHandle) -> Result<()> {
    dock_expand_right_with_width(app, None)
}

fn dock_expand_right_with_width(app: &AppHandle, preferred_width: Option<f64>) -> Result<()> {
    let window = app
        .get_webview_window("main-dock")
        .ok_or_else(|| ApiError::not_found("主面板窗口尚未创建"))?;
    let (_, work) = current_monitor_info(&window)?;
    let edge = current_dock_edge();
    let remembered = dock_remembered()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .take();
    let stored_geo = app
        .try_state::<Arc<AppState>>()
        .and_then(|state| state.db.get_window_state("main-dock").ok().flatten())
        .and_then(|row| serde_json::from_str::<WindowGeometry>(&row.geometry_json).ok());
    let remembered_width = preferred_width.or_else(|| {
        remembered
            .map(|value| value.width)
            .or_else(|| stored_geo.as_ref().map(|g| g.width))
    });
    let remembered_height = remembered
        .map(|value| value.height)
        .or_else(|| stored_geo.as_ref().map(|g| g.height));
    let anchor_x = remembered
        .and_then(|value| value.top_x)
        .or_else(|| stored_geo.as_ref().map(|g| g.x));
    let rect = dock_expand_rect_for_edge(&work, edge, remembered_width, remembered_height, anchor_x);
    // 先放宽最小尺寸，再设置为展开尺寸并锁定 320–520 宽度区间。
    let _ = window.set_min_size(Some(LogicalSize::new(MAIN_DOCK_MIN_WIDTH, 360.0)));
    let _ = window.set_max_size(Some(LogicalSize::new(MAIN_DOCK_MAX_WIDTH, 20_000.0)));
    apply_dock_rect(&window, rect, false)?;
    {
        let mut origin = dock_expanded_origin()
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        *origin = Some((rect.x, rect.y));
    }
    let _ = window.set_resizable(true);
    let _ = window.set_always_on_top(true);
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
    MAIN_DOCK_COLLAPSED.store(false, Ordering::SeqCst);
    dock_on_manual_expand();
    let _ = app.emit("dock:edge", edge.as_str());
    let _ = app.emit("dock:collapsed", false);
    let _ = persist_window_geometry(app, "main-dock");
    reposition_reminder_if_visible(app);
    Ok(())
}

/// 记住最近一次窄侧栏宽度与宽窗宽度，供顶栏「展开宽窗 / 恢复侧栏」一键来回切换。
fn dock_wide_memory() -> &'static Mutex<(f64, f64)> {
    static MEMORY: OnceLock<Mutex<(f64, f64)>> = OnceLock::new();
    MEMORY.get_or_init(|| Mutex::new((MAIN_DOCK_WIDTH, MAIN_DOCK_WIDE_DEFAULT_WIDTH)))
}

/// 在窄侧栏（< 760px）与双栏宽窗（≥ 760px，默认 920px）之间一键切换，返回切换后是否处于宽窗模式。
pub fn dock_toggle_wide(app: &AppHandle) -> Result<bool> {
    let window = app
        .get_webview_window("main-dock")
        .ok_or_else(|| ApiError::not_found("主面板窗口尚未创建"))?;
    if dock_is_collapsed(app) {
        dock_expand_right(app)?;
    }
    let (_, work) = current_monitor_info(&window)?;
    let scale = window.scale_factor().unwrap_or(1.0).max(0.5);
    let current_size = window
        .outer_size()
        .map_err(|e| ApiError::internal(format!("读取主面板尺寸失败：{e}")))?;
    let current_pos = window
        .outer_position()
        .map_err(|e| ApiError::internal(format!("读取主面板位置失败：{e}")))?;
    let current_w = current_size.width as f64 / scale;
    let current_h = (current_size.height as f64 / scale).clamp(360.0, work.height.max(360.0));
    let current_x = current_pos.x as f64 / scale;

    let going_wide = current_w < MAIN_DOCK_WIDE_THRESHOLD;
    let work_w = work.width.max(1.0);
    let min_w = MAIN_DOCK_MIN_WIDTH.min(work_w);
    let max_w = MAIN_DOCK_MAX_WIDTH.min(work_w).max(min_w);

    let target_w = {
        let mut mem = dock_wide_memory()
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if going_wide {
            mem.0 = current_w.clamp(min_w, 520.0_f64.min(max_w));
            let wide_floor = MAIN_DOCK_WIDE_THRESHOLD.min(max_w);
            mem.1.clamp(wide_floor, max_w)
        } else {
            mem.1 = current_w.clamp(MAIN_DOCK_WIDE_THRESHOLD.min(max_w), max_w);
            mem.0.clamp(min_w, 520.0_f64.min(max_w))
        }
    };

    let edge = current_dock_edge();
    let rect = dock_rect_for_edge(&work, edge, target_w, current_h, Some(current_x));
    MAIN_DOCK_LAYOUT_BUSY.store(true, Ordering::SeqCst);
    let _ = window.set_min_size(Some(LogicalSize::new(MAIN_DOCK_MIN_WIDTH, 360.0)));
    let _ = window.set_max_size(Some(LogicalSize::new(MAIN_DOCK_MAX_WIDTH, 20_000.0)));
    let applied = apply_dock_rect(&window, rect, false);
    MAIN_DOCK_LAYOUT_BUSY.store(false, Ordering::SeqCst);
    applied?;
    {
        let mut origin = dock_expanded_origin()
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        *origin = Some((rect.x, rect.y));
    }
    let _ = window.set_resizable(true);
    let _ = persist_window_geometry(app, "main-dock");
    reposition_reminder_if_visible(app);
    Ok(going_wide)
}

/// 在缩边与展开之间切换，返回切换后的缩边状态（true = 已缩边）。
pub fn toggle_dock_collapsed(app: &AppHandle) -> Result<bool> {
    if dock_is_collapsed(app) {
        dock_expand_right(app)?;
        Ok(false)
    } else {
        dock_collapse_right(app)?;
        Ok(true)
    }
}

/// 启动时为主面板选择安全摆放：优先恢复有效历史几何（多屏限幅），否则右侧停靠主显示器工作区。
/// `autostart=true` 时静默缩到右侧拉手且不抢焦点。
pub fn setup_main_dock(app: &AppHandle, autostart: bool) -> Result<()> {
    let Some(window) = app.get_webview_window("main-dock") else {
        return Ok(());
    };
    let _ = dock_get_edge(app);
    let stored = app
        .try_state::<Arc<AppState>>()
        .and_then(|state| state.db.get_window_state("main-dock").ok().flatten())
        .and_then(|row| serde_json::from_str::<WindowGeometry>(&row.geometry_json).ok());
    let (monitors, primary) = monitor_descriptors(app);
    let mut placement = dock_initial_geometry(stored.as_ref(), &monitors, primary.as_ref());
    // 旧版 320 宽历史或越界宽度：按 320–520 与目标屏幕工作区约束展开宽度。
    let target_work_w = monitors
        .iter()
        .find(|monitor| monitor.id == placement.monitor_id)
        .map(|monitor| monitor.work_area.width)
        .unwrap_or(MAIN_DOCK_WIDTH);
    let min_w = MAIN_DOCK_MIN_WIDTH.min(target_work_w.max(1.0));
    let max_w = MAIN_DOCK_MAX_WIDTH.min(target_work_w.max(1.0)).max(min_w);
    placement.width = placement.width.clamp(min_w, max_w);
    MAIN_DOCK_LAYOUT_BUSY.store(true, Ordering::SeqCst);
    let _ = window.set_resizable(true);
    let _ = window.set_min_size(Some(LogicalSize::new(MAIN_DOCK_MIN_WIDTH, 360.0)));
    let _ = window.set_max_size(Some(LogicalSize::new(MAIN_DOCK_MAX_WIDTH, 20_000.0)));
    let applied = apply_geometry(&window, &placement);
    MAIN_DOCK_LAYOUT_BUSY.store(false, Ordering::SeqCst);
    applied?;
    let _ = window.set_always_on_top(true);
    MAIN_DOCK_COLLAPSED.store(false, Ordering::SeqCst);
    if let Some(state) = app.try_state::<Arc<AppState>>() {
        let previous_view = state
            .db
            .get_window_state("main-dock")
            .ok()
            .flatten()
            .map(|row| row.view_json)
            .unwrap_or_else(|| "{}".to_string());
        let stored_geometry = WindowGeometry {
            monitor_id: placement.monitor_id.clone(),
            x: placement.x,
            y: placement.y,
            width: placement.width,
            height: placement.height,
        };
        if let Ok(geometry_json) = serde_json::to_string(&stored_geometry) {
            let _ = state.db.save_window_state(
                "main-dock",
                &placement.monitor_id,
                &geometry_json,
                &previous_view,
            );
        }
    }
    if autostart {
        dock_guard_on_show(false);
        // 登录启动：静默显示拉手，不抢输入焦点。
        let _ = window.set_focusable(false);
        dock_collapse_to_current_edge(app)?;
        let _ = window.show();
        let _ = window.set_focusable(true);
    } else {
        {
            let mut origin = dock_expanded_origin()
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            *origin = Some((placement.x, placement.y));
        }
        let _ = window.show();
        let _ = window.set_focus();
        dock_on_manual_expand();
    }
    Ok(())
}

/// 隐藏主面板到托盘（保留展开几何与草稿；绝不隐藏独立编辑窗口，可由托盘或 `show_main_dock` 恢复）。
pub fn hide_main_dock(app: &AppHandle) -> Result<()> {
    if let Some(window) = app.get_webview_window("main-dock") {
        let dock_was_focused = window.is_focused().unwrap_or(false);
        dock_guard_on_show(false);
        if !window_is_collapsed(&window) {
            let _ = persist_window_geometry(app, "main-dock");
        }
        window
            .hide()
            .map_err(|error| ApiError::internal(format!("隐藏主面板失败：{error}")))?;
        if dock_was_focused {
            keep_open_note_windows_visible(app);
        }
        // P4 §5.2：隐藏至托盘立即锁定私密空间、中止私密录音并清零会话密钥。
        if let Some(state) = app.try_state::<std::sync::Arc<crate::AppState>>() {
            crate::lock_vault_and_cleanup(app, &state);
        }
    }
    Ok(())
}

/// 显示主面板：窗口缺失时按相同配置重建并停靠右侧；缩边态自动展开；取消最小化并置前聚焦。
pub fn show_main_dock(app: &AppHandle) -> Result<()> {
    let window = match app.get_webview_window("main-dock") {
        Some(window) => window,
        None => {
            let created = WebviewWindowBuilder::new(
                app,
                "main-dock",
                WebviewUrl::App("index.html#main-dock".into()),
            )
            .title("星便签 StellaJot")
            .inner_size(MAIN_DOCK_WIDTH, MAIN_DOCK_DEFAULT_HEIGHT)
            .min_inner_size(MAIN_DOCK_MIN_WIDTH, 360.0)
            .resizable(true)
            .transparent(true)
            .shadow(false)
            .decorations(false)
            .skip_taskbar(true)
            .visible(false)
            .build()
            .map_err(|error| ApiError::internal(format!("重建主面板窗口失败：{error}")))?;
            MAIN_DOCK_COLLAPSED.store(false, Ordering::SeqCst);
            {
                let mut guard = dock_remembered()
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                *guard = None;
            }
            let _ = setup_main_dock(app, false);
            created
        }
    };
    if window_is_collapsed(&window) || MAIN_DOCK_COLLAPSED.load(Ordering::SeqCst) {
        dock_expand_right(app)?;
    } else {
        dock_on_manual_expand();
    }
    let _ = window.set_always_on_top(true);
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
    Ok(())
}

// ---------------------------------------------------------------- 快捷框几何、拖动缩放与自适应高度

/// 把内容高度限幅到 `96.0..=900.0` 逻辑像素；非有限值回退初始高度 112。
pub fn clamp_quick_bar_height(height: f64) -> f64 {
    if !height.is_finite() {
        return QUICK_BAR_DEFAULT_HEIGHT;
    }
    height
        .clamp(QUICK_BAR_MIN_HEIGHT, QUICK_BAR_MAX_HEIGHT)
        .round()
}

/// 计算调整高度后的快捷框顶部 `y`（逻辑像素），确保整个窗口留在当前屏幕工作区内。
/// 返回 `(adjusted_y, applied_height)`。
pub fn fit_quick_bar_in_work_area(
    y: f64,
    height: f64,
    work_area_y: f64,
    work_area_height: f64,
) -> (f64, f64) {
    let work_height = work_area_height.max(1.0);
    let applied = height.min(work_height);
    let max_y = (work_area_y + work_height - applied).max(work_area_y);
    let adjusted_y = if y.is_finite() {
        y.clamp(work_area_y, max_y)
    } else {
        work_area_y
    };
    (adjusted_y, applied)
}

fn quick_bar_auto_height(app: &AppHandle, label: &str) -> bool {
    read_view_object(app, label)
        .get("autoHeight")
        .and_then(Value::as_bool)
        .unwrap_or(true)
}

fn quick_bar_manual_height(app: &AppHandle, label: &str) -> Option<f64> {
    read_view_object(app, label)
        .get("manualHeight")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && *value >= QUICK_BAR_MIN_HEIGHT)
}

fn persist_quick_bar_geometry(app: &AppHandle, auto_height: Option<bool>) -> Result<()> {
    let Some(window) = app.get_webview_window("quick-bar") else {
        return Ok(());
    };
    let Some(state) = app.try_state::<Arc<AppState>>() else {
        return Ok(());
    };
    let existing = state.db.get_window_state("quick-bar")?;
    let monitor_id = current_monitor_id(&window)
        .or_else(|| existing.as_ref().map(|row| row.monitor_id.clone()));
    let geometry = logical_geometry_of(&window, monitor_id);
    let mut view = existing
        .as_ref()
        .and_then(|row| serde_json::from_str::<Value>(&row.view_json).ok())
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default();
    if let Some(auto) = auto_height {
        view.insert("autoHeight".to_string(), Value::Bool(auto));
        if auto {
            view.remove("manualHeight");
        } else {
            view.insert(
                "manualHeight".to_string(),
                Value::from(geometry.height.round()),
            );
        }
    }
    state.db.save_window_state(
        "quick-bar",
        &geometry.monitor_id,
        &serde_json::to_string(&geometry)?,
        &Value::Object(view).to_string(),
    )?;
    Ok(())
}

/// 快捷浮窗几何摆放纯函数：恢复历史位置尺寸（限幅可见），否则默认 480×112 放在目标屏中上部。
pub fn quick_bar_initial_geometry(
    stored: Option<&WindowGeometry>,
    monitors: &[MonitorDescriptor],
    primary: Option<&MonitorDescriptor>,
    cursor_monitor: Option<&MonitorDescriptor>,
) -> ClampedGeometry {
    if let Some(geometry) = stored.filter(|geometry| {
        geometry.x.is_finite()
            && geometry.y.is_finite()
            && geometry.width.is_finite()
            && geometry.height.is_finite()
            && geometry.width > 0.0
            && geometry.height > 0.0
    }) {
        let mut clamped = clamp_geometry_to_work_area(geometry, monitors, primary);
        let target = monitors
            .iter()
            .find(|monitor| monitor.id == clamped.monitor_id)
            .or_else(|| primary)
            .or_else(|| monitors.first());
        if let Some(target) = target {
            let area = target.work_area;
            let min_w = QUICK_BAR_MIN_WIDTH.min(area.width.max(1.0));
            let min_h = QUICK_BAR_MIN_HEIGHT.min(area.height.max(1.0));
            let width = clamped.width.max(min_w).min(area.width.max(1.0));
            let height = clamped.height.max(min_h).min(area.height.max(1.0));
            let max_x = area.x + (area.width - width).max(0.0);
            let max_y = area.y + (area.height - height).max(0.0);
            let x = clamped.x.clamp(area.x, max_x);
            let y = clamped.y.clamp(area.y, max_y);
            clamped.adjusted = clamped.adjusted
                || (x - clamped.x).abs() > f64::EPSILON
                || (y - clamped.y).abs() > f64::EPSILON
                || (width - clamped.width).abs() > f64::EPSILON
                || (height - clamped.height).abs() > f64::EPSILON;
            clamped.x = x;
            clamped.y = y;
            clamped.width = width;
            clamped.height = height;
            clamped.monitor_id = target.id.clone();
        }
        return clamped;
    }
    let target = cursor_monitor
        .or_else(|| primary.filter(|primary| {
            monitors.is_empty() || monitors.iter().any(|monitor| monitor.id == primary.id)
        }))
        .or_else(|| monitors.iter().find(|monitor| monitor.is_primary))
        .or_else(|| monitors.first());
    let Some(target) = target else {
        return ClampedGeometry {
            monitor_id: "unknown".to_string(),
            x: 0.0,
            y: 0.0,
            width: QUICK_BAR_DEFAULT_WIDTH,
            height: QUICK_BAR_DEFAULT_HEIGHT,
            adjusted: true,
        };
    };
    let area = target.work_area;
    let width = QUICK_BAR_DEFAULT_WIDTH.min(area.width.max(1.0));
    let height = QUICK_BAR_DEFAULT_HEIGHT.min(area.height.max(1.0));
    ClampedGeometry {
        monitor_id: target.id.clone(),
        x: area.x + (area.width - width) / 2.0,
        y: area.y + (area.height - height) * 0.22,
        width,
        height,
        adjusted: true,
    }
}

/// 纯几何变换：移动或按方向（n/s/e/w/ne/nw/se/sw）调整大小，始终限幅工作区与最小尺寸。
pub fn compute_quick_bar_transform_rect(
    start: DockRect,
    mode: &str,
    direction: &str,
    dx: f64,
    dy: f64,
    work: &WorkArea,
) -> DockRect {
    let work_w = work.width.max(1.0);
    let work_h = work.height.max(1.0);
    let min_w = QUICK_BAR_MIN_WIDTH.min(work_w);
    let min_h = QUICK_BAR_MIN_HEIGHT.min(work_h);
    if mode == "move" {
        let width = start.width.clamp(min_w, work_w);
        let height = start.height.clamp(min_h, work_h);
        let max_x = work.x + (work_w - width).max(0.0);
        let max_y = work.y + (work_h - height).max(0.0);
        return DockRect {
            x: (start.x + dx).clamp(work.x, max_x.max(work.x)),
            y: (start.y + dy).clamp(work.y, max_y.max(work.y)),
            width,
            height,
        };
    }
    let dir = direction.to_ascii_lowercase();
    let start_w = start.width.clamp(min_w, work_w);
    let start_h = start.height.clamp(min_h, work_h);
    let start_left = start.x;
    let start_right = start.x + start_w;
    let start_top = start.y;
    let start_bottom = start.y + start_h;
    let mut width = start_w;
    let mut height = start_h;
    let mut x = start_left;
    let mut y = start_top;
    if dir.contains('e') || dir.contains('w') {
        let delta = if dir.contains('e') { dx } else { -dx };
        width = (start_w + delta).clamp(min_w, work_w);
        x = if dir.contains('w') { start_right - width } else { start_left };
    }
    if dir.contains('s') || dir.contains('n') {
        let delta = if dir.contains('s') { dy } else { -dy };
        height = (start_h + delta).clamp(min_h, work_h);
        y = if dir.contains('n') { start_bottom - height } else { start_top };
    }
    let max_x = work.x + (work_w - width).max(0.0);
    let max_y = work.y + (work_h - height).max(0.0);
    x = x.clamp(work.x, max_x.max(work.x));
    y = y.clamp(work.y, max_y.max(work.y));
    DockRect { x, y, width, height }
}

#[derive(Debug, Clone)]
struct QuickBarTransformState {
    mode: String,
    direction: String,
    start_cursor: PhysicalPosition<f64>,
    start_rect: DockRect,
    work: WorkArea,
    scale: f64,
}

static QUICK_BAR_TRANSFORM_BUSY: AtomicBool = AtomicBool::new(false);

fn transform_busy() -> &'static Mutex<Option<QuickBarTransformState>> {
    static STATE: OnceLock<Mutex<Option<QuickBarTransformState>>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(None))
}

#[cfg(windows)]
fn left_mouse_button_down() -> bool {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;
    unsafe { GetAsyncKeyState(0x01) < 0 }
}

#[cfg(not(windows))]
fn left_mouse_button_down() -> bool {
    false
}

/// 开始快捷浮窗拖动/缩放：后台读取系统光标与左键状态，实现真正跨屏移动与四边缩放。
pub fn quick_bar_transform_start(app: &AppHandle, mode: &str, direction: &str) -> Result<()> {
    if mode != "move" && mode != "resize" {
        return Err(ApiError::validation("未知窗口变换模式"));
    }
    if mode == "resize"
        && !matches!(direction, "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw")
    {
        return Err(ApiError::validation("未知缩放方向"));
    }
    let window = app.get_webview_window("quick-bar")
        .ok_or_else(|| ApiError::validation("快捷输入窗口尚未打开"))?;
    let scale = window.scale_factor().unwrap_or(1.0).max(0.1);
    let cursor = app
        .cursor_position()
        .map_err(|error| ApiError::internal(format!("读取光标位置失败：{error}")))?;
    let position = window.outer_position().unwrap_or(PhysicalPosition::new(0, 0));
    let size = window
        .outer_size()
        .unwrap_or(PhysicalSize::new((QUICK_BAR_DEFAULT_WIDTH * scale) as u32, (QUICK_BAR_DEFAULT_HEIGHT * scale) as u32));
    let start_rect = DockRect {
        x: position.x as f64 / scale,
        y: position.y as f64 / scale,
        width: (size.width as f64 / scale).max(QUICK_BAR_MIN_WIDTH),
        height: (size.height as f64 / scale).max(QUICK_BAR_MIN_HEIGHT),
    };
    let (_, work) = current_monitor_info(&window)?;
    if QUICK_BAR_TRANSFORM_BUSY
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Ok(());
    }
    {
        let mut guard = transform_busy().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = Some(QuickBarTransformState {
            mode: mode.to_string(),
            direction: direction.to_string(),
            start_cursor: cursor,
            start_rect,
            work,
            scale,
        });
    }
    let dock_defer = begin_system_defer("dragging", "quickbar-transform");
    let handle = app.clone();
    let was_resize = mode == "resize";
    let changed_height = was_resize && matches!(direction, "n" | "s" | "ne" | "nw" | "se" | "sw");
    std::thread::Builder::new()
        .name("stellajot-quickbar-transform".to_string())
        .spawn(move || {
            let _dock_defer = dock_defer;
            let started = Instant::now();
            let mut moved = false;
            loop {
                if started.elapsed() > Duration::from_secs(120) || !left_mouse_button_down() {
                    break;
                }
                let state = {
                    let guard = transform_busy().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                    guard.clone()
                };
                let Some(state) = state else {
                    break;
                };
                let Some(win) = handle.get_webview_window("quick-bar") else {
                    break;
                };
                let cursor = handle.cursor_position().unwrap_or(state.start_cursor);
                let dx = (cursor.x - state.start_cursor.x) / state.scale;
                let dy = (cursor.y - state.start_cursor.y) / state.scale;
                if dx.abs() > 0.5 || dy.abs() > 0.5 {
                    moved = true;
                }
                let rect = compute_quick_bar_transform_rect(
                    state.start_rect,
                    &state.mode,
                    &state.direction,
                    dx,
                    dy,
                    &state.work,
                );
                let _ = win.set_size(LogicalSize::new(rect.width, rect.height));
                let _ = win.set_position(LogicalPosition::new(rect.x, rect.y));
                std::thread::sleep(Duration::from_millis(16));
            }
            {
                let mut guard = transform_busy().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                *guard = None;
            }
            let auto_height = if changed_height && moved {
                Some(false)
            } else {
                None
            };
            let _ = persist_quick_bar_geometry(&handle, auto_height);
            QUICK_BAR_TRANSFORM_BUSY.store(false, Ordering::SeqCst);
            let _ = handle.emit("quickbar:transformed", was_resize);
        })
        .map_err(|error| {
            QUICK_BAR_TRANSFORM_BUSY.store(false, Ordering::SeqCst);
            {
                let mut guard = transform_busy().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                *guard = None;
            }
            ApiError::internal(format!("启动快捷浮窗拖动线程失败：{error}"))
        })?;
    Ok(())
}

/// 双击拖柄恢复自适应高度；手动缩放后可用此命令重新允许自动测高。
pub fn set_quick_bar_auto_height(app: &AppHandle, enabled: bool) -> Result<bool> {
    update_window_view(app, "quick-bar", |view| {
        view.insert("autoHeight".to_string(), Value::Bool(enabled));
        if enabled {
            view.remove("manualHeight");
        }
    })?;
    Ok(enabled)
}

/// 快捷浮窗内容高度变化时同步窗口高度（默认随内容伸长/回缩；即使手动调过高，内容展开时仍自动伸长不截断）。
/// 返回实际应用的逻辑高度。
pub fn resize_quick_bar(app: &AppHandle, height: f64) -> Result<f64> {
    let window = app
        .get_webview_window("quick-bar")
        .ok_or_else(|| ApiError::not_found("快捷输入窗口尚未创建"))?;
    let scale = window.scale_factor().unwrap_or(1.0).max(0.1);
    let outer = window
        .outer_position()
        .unwrap_or_else(|_| PhysicalPosition::new(0, 0));
    let outer_size = window.outer_size().unwrap_or_else(|_| {
        PhysicalSize::new(
            (QUICK_BAR_DEFAULT_WIDTH * scale) as u32,
            (QUICK_BAR_DEFAULT_HEIGHT * scale) as u32,
        )
    });
    let mut target = clamp_quick_bar_height(height);
    if !quick_bar_auto_height(app, "quick-bar") {
        if let Some(manual_floor) = quick_bar_manual_height(app, "quick-bar") {
            target = target.max(manual_floor);
        }
    }
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| app.primary_monitor().ok().flatten())
        .or_else(|| {
            app.available_monitors()
                .ok()
                .and_then(|list| list.into_iter().next())
        });
    let width_logical = (outer_size.width as f64 / scale).max(QUICK_BAR_MIN_WIDTH);
    let current_y_logical = outer.y as f64 / scale;
    let current_x_logical = outer.x as f64 / scale;
    let (applied_logical, new_y_logical) = match monitor {
        Some(monitor) => {
            let work_area = monitor.work_area();
            let work_y = work_area.position.y as f64 / scale;
            let work_height = work_area.size.height as f64 / scale;
            target = target.min(work_height.max(QUICK_BAR_MIN_HEIGHT.min(work_height)));
            let (fitted_y, applied) =
                fit_quick_bar_in_work_area(current_y_logical, target, work_y, work_height);
            (applied, fitted_y)
        }
        None => (target, current_y_logical),
    };
    let applied_logical = applied_logical.round();
    window
        .set_size(LogicalSize::new(width_logical, applied_logical))
        .map_err(|error| ApiError::internal(format!("调整快捷输入窗口高度失败：{error}")))?;
    if (new_y_logical - current_y_logical).abs() > 0.5 {
        let _ = window.set_position(LogicalPosition::new(current_x_logical, new_y_logical));
    }
    let _ = persist_quick_bar_geometry(app, None);
    Ok(applied_logical)
}

// ---------------------------------------------------------------- 独立提醒小窗（A.1）

/// 独立提醒小窗位置纯函数：工作区右下角，距边缘 16px；避开已展开侧栏与快捷浮窗。
pub fn reminder_window_rect(
    work: &WorkArea,
    dock_expanded: Option<DockRect>,
    quick_bar: Option<DockRect>,
    width: f64,
    height: f64,
) -> DockRect {
    let work_w = work.width.max(1.0);
    let work_h = work.height.max(1.0);
    let w = width.clamp(1.0, work_w);
    let h = height.clamp(1.0, work_h);
    let margin = REMINDER_WINDOW_MARGIN.min(work_w / 4.0).min(work_h / 4.0);
    let fits = |x: f64, y: f64| {
        x >= work.x - 0.01
            && y >= work.y - 0.01
            && x + w <= work.x + work_w + 0.01
            && y + h <= work.y + work_h + 0.01
    };
    let overlaps = |x: f64, y: f64, other: DockRect| {
        x < other.x + other.width
            && x + w > other.x
            && y < other.y + other.height
            && y + h > other.y
    };
    let mut x = work.x + work_w - w - margin;
    let mut y = work.y + work_h - h - margin;
    if let Some(dock) = dock_expanded {
        if overlaps(x, y, dock) {
            x = dock.x - w - margin;
        }
    }
    if let Some(quick) = quick_bar {
        if overlaps(x, y, quick) {
            let above = (x, quick.y - h - margin);
            let left = (quick.x - w - margin, y);
            let right = (quick.x + quick.width + margin, y);
            if fits(above.0, above.1) {
                x = above.0;
                y = above.1;
            } else if fits(left.0, left.1) {
                x = left.0;
                y = left.1;
            } else if fits(right.0, right.1) {
                x = right.0;
                y = right.1;
            }
        }
    }
    let max_x = work.x + (work_w - w).max(0.0);
    let max_y = work.y + (work_h - h).max(0.0);
    x = if max_x >= work.x { x.clamp(work.x, max_x) } else { work.x };
    y = if max_y >= work.y { y.clamp(work.y, max_y) } else { work.y };
    DockRect { x, y, width: w, height: h }
}

pub fn ensure_reminder_window(app: &AppHandle) -> Result<WebviewWindow> {
    if let Some(window) = app.get_webview_window("reminder") {
        return Ok(window);
    }
    WebviewWindowBuilder::new(
        app,
        "reminder",
        WebviewUrl::App("index.html#reminder".into()),
    )
    .title("星便签 · 提醒")
    .inner_size(REMINDER_WINDOW_WIDTH, REMINDER_WINDOW_HEIGHT)
    .resizable(false)
    .decorations(false)
    .transparent(true)
    .shadow(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .visible(false)
    .focused(false)
    .build()
    .map_err(|error| ApiError::internal(format!("创建提醒窗口失败：{error}")))
}

fn visible_window_rect(window: &WebviewWindow) -> Option<DockRect> {
    if !window.is_visible().unwrap_or(false) {
        return None;
    }
    let monitor_id = current_monitor_id(window);
    let geometry = logical_geometry_of(window, monitor_id);
    Some(DockRect {
        x: geometry.x,
        y: geometry.y,
        width: geometry.width,
        height: geometry.height,
    })
}

fn reminder_target_work_area(app: &AppHandle) -> WorkArea {
    // 优先侧栏所属显示器；侧栏不存在或显示器断开时回退主显示器。
    if let Some(dock) = app.get_webview_window("main-dock") {
        if let Ok((_, work)) = current_monitor_info(&dock) {
            return work;
        }
    }
    let (_, primary) = monitor_descriptors(app);
    if let Some(primary) = primary {
        return primary.work_area;
    }
    app.primary_monitor()
        .ok()
        .flatten()
        .map(|monitor| work_area_of(&monitor))
        .unwrap_or(WorkArea {
            x: 0.0,
            y: 0.0,
            width: 1920.0,
            height: 1040.0,
        })
}

fn current_dock_rect(app: &AppHandle) -> Option<DockRect> {
    let dock = app.get_webview_window("main-dock")?;
    if MAIN_DOCK_COLLAPSED.load(Ordering::SeqCst) || window_is_collapsed(&dock) {
        return None;
    }
    visible_window_rect(&dock)
}

fn place_reminder_window(app: &AppHandle, expanded: bool) -> Result<(WebviewWindow, DockRect)> {
    let window = ensure_reminder_window(app)?;
    let work = reminder_target_work_area(app);
    let dock = current_dock_rect(app);
    let quick = app
        .get_webview_window("quick-bar")
        .and_then(|window| visible_window_rect(&window));
    let height = if expanded {
        REMINDER_WINDOW_EXPANDED_HEIGHT
    } else {
        REMINDER_WINDOW_HEIGHT
    };
    let rect = reminder_window_rect(&work, dock, quick, REMINDER_WINDOW_WIDTH, height);
    window
        .set_size(LogicalSize::new(rect.width, rect.height))
        .map_err(|error| ApiError::internal(format!("调整提醒窗尺寸失败：{error}")))?;
    window
        .set_position(LogicalPosition::new(rect.x, rect.y))
        .map_err(|error| ApiError::internal(format!("定位提醒窗失败：{error}")))?;
    Ok((window, rect))
}

#[cfg(windows)]
fn show_window_without_focus(window: &WebviewWindow) -> Result<()> {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        SetWindowPos, ShowWindow, HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
        SWP_SHOWWINDOW, SW_SHOWNOACTIVATE,
    };
    let hwnd = window
        .hwnd()
        .map_err(|error| ApiError::internal(format!("读取提醒窗句柄失败：{error}")))?;
    let hwnd = hwnd.0 as _;
    unsafe {
        ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        SetWindowPos(
            hwnd,
            HWND_TOPMOST,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW,
        );
    }
    Ok(())
}

#[cfg(not(windows))]
fn show_window_without_focus(window: &WebviewWindow) -> Result<()> {
    window
        .show()
        .map_err(|error| ApiError::internal(format!("显示提醒窗失败：{error}")))
}

/// 显示提醒窗但不抢键盘焦点、不移动输入光标。
pub fn show_reminder_window(app: &AppHandle, expanded: bool) -> Result<DockRect> {
    REMINDER_WINDOW_EXPANDED.store(expanded, Ordering::SeqCst);
    let (window, rect) = place_reminder_window(app, expanded)?;
    let _ = window.set_always_on_top(true);
    show_window_without_focus(&window)?;
    Ok(rect)
}

/// 展开/收起汇总提醒列表，并保持底部右侧/避让布局。
pub fn resize_reminder_window(app: &AppHandle, expanded: bool) -> Result<DockRect> {
    REMINDER_WINDOW_EXPANDED.store(expanded, Ordering::SeqCst);
    if app.get_webview_window("reminder").is_some() {
        let (_, rect) = place_reminder_window(app, expanded)?;
        return Ok(rect);
    }
    let work = reminder_target_work_area(app);
    Ok(reminder_window_rect(
        &work,
        current_dock_rect(app),
        None,
        REMINDER_WINDOW_WIDTH,
        if expanded {
            REMINDER_WINDOW_EXPANDED_HEIGHT
        } else {
            REMINDER_WINDOW_HEIGHT
        },
    ))
}

pub fn reminder_window_expanded() -> bool {
    REMINDER_WINDOW_EXPANDED.load(Ordering::SeqCst)
}

pub fn reminder_window_visible(app: &AppHandle) -> bool {
    let Some(window) = app.get_webview_window("reminder") else {
        return false;
    };
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::IsWindowVisible;
        let Ok(hwnd) = window.hwnd() else {
            return false;
        };
        unsafe { IsWindowVisible(hwnd.0 as _) != 0 }
    }
    #[cfg(not(windows))]
    {
        window.is_visible().unwrap_or(false)
    }
}

pub fn hide_reminder_window(app: &AppHandle) -> Result<()> {
    if let Some(window) = app.get_webview_window("reminder") {
        // SW_SHOWNOACTIVATE 绕过了 Tao 的可见性缓存。用同一原生接口隐藏，
        // 否则 Tao 仍认为窗口是初始隐藏状态，会跳过实际的隐藏操作。
        #[cfg(windows)]
        {
            use windows_sys::Win32::UI::WindowsAndMessaging::{IsWindowVisible, ShowWindow, SW_HIDE};
            let hwnd = window.hwnd()
                .map_err(|error| ApiError::internal(format!("读取提醒窗句柄失败：{error}")))?;
            unsafe {
                if IsWindowVisible(hwnd.0 as _) != 0 {
                    ShowWindow(hwnd.0 as _, SW_HIDE);
                }
            }
        }
        #[cfg(not(windows))]
        window.hide().map_err(|error| ApiError::internal(format!("收起提醒窗失败：{error}")))?;
    }
    Ok(())
}

pub fn reposition_reminder_if_visible(app: &AppHandle) {
    let visible = app
        .get_webview_window("reminder")
        .map(|window| window.is_visible().unwrap_or(false))
        .unwrap_or(false);
    if !visible {
        return;
    }
    let expanded = REMINDER_WINDOW_EXPANDED.load(Ordering::SeqCst);
    let _ = place_reminder_window(app, expanded);
}

/// 锁屏检测（Windows：输入桌面句柄不可打开时视为锁屏/安全桌面）。
#[cfg(windows)]
pub fn session_is_locked() -> bool {
    use windows_sys::Win32::System::StationsAndDesktops::{
        CloseDesktop, OpenInputDesktop, DESKTOP_READOBJECTS,
    };
    unsafe {
        let handle = OpenInputDesktop(0, 0, DESKTOP_READOBJECTS);
        if handle.is_null() {
            true
        } else {
            CloseDesktop(handle);
            false
        }
    }
}

#[cfg(not(windows))]
pub fn session_is_locked() -> bool {
    false
}

/// 提醒窗不可用时的系统通知兜底（Windows 托盘气泡；不写正文到日志，不改变音量）。
#[cfg(windows)]
pub fn show_system_notification(app: &AppHandle, title: &str, body: &str) -> bool {
    use windows_sys::Win32::UI::Shell::{
        Shell_NotifyIconW, NOTIFYICONDATAW, NIF_INFO, NIF_TIP, NIIF_INFO, NIM_ADD, NIM_DELETE,
        NIM_MODIFY,
    };
    let Some(window) = app.get_webview_window("main-dock") else {
        return false;
    };
    let Ok(hwnd) = window.hwnd() else {
        return false;
    };
    let encode = |value: &str, size: usize| -> Vec<u16> {
        let mut out: Vec<u16> = value.encode_utf16().take(size.saturating_sub(1)).collect();
        out.resize(size, 0);
        out
    };
    const BALLOON_UID: u32 = 0x5354;
    let data = NOTIFYICONDATAW {
        cbSize: std::mem::size_of::<NOTIFYICONDATAW>() as u32,
        hWnd: hwnd.0 as _,
        uID: BALLOON_UID,
        uFlags: NIF_INFO | NIF_TIP,
        uCallbackMessage: 0,
        hIcon: std::ptr::null_mut(),
        szTip: encode("星便签", 128).try_into().unwrap_or([0; 128]),
        dwState: 0,
        dwStateMask: 0,
        szInfo: encode(body, 256).try_into().unwrap_or([0; 256]),
        Anonymous: windows_sys::Win32::UI::Shell::NOTIFYICONDATAW_0 { uTimeout: 8000 },
        szInfoTitle: encode(title, 64).try_into().unwrap_or([0; 64]),
        dwInfoFlags: NIIF_INFO,
        guidItem: windows_sys::core::GUID::from_u128(0),
        hBalloonIcon: std::ptr::null_mut(),
    };
    unsafe {
        if Shell_NotifyIconW(NIM_ADD, &data) == 0 && Shell_NotifyIconW(NIM_MODIFY, &data) == 0 {
            return false;
        }
        // 保留短暂展示后清理临时气泡图标，避免残留第二托盘图标。
        let hwnd_raw = hwnd.0 as usize;
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(9000));
            let cleanup = NOTIFYICONDATAW {
                cbSize: std::mem::size_of::<NOTIFYICONDATAW>() as u32,
                hWnd: hwnd_raw as *mut core::ffi::c_void,
                uID: BALLOON_UID,
                uFlags: 0,
                uCallbackMessage: 0,
                hIcon: std::ptr::null_mut(),
                szTip: [0; 128],
                dwState: 0,
                dwStateMask: 0,
                szInfo: [0; 256],
                Anonymous: windows_sys::Win32::UI::Shell::NOTIFYICONDATAW_0 { uTimeout: 0 },
                szInfoTitle: [0; 64],
                dwInfoFlags: 0,
                guidItem: windows_sys::core::GUID::from_u128(0),
                hBalloonIcon: std::ptr::null_mut(),
            };
            Shell_NotifyIconW(NIM_DELETE, &cleanup);
        });
    }
    true
}

#[cfg(not(windows))]
pub fn show_system_notification(_app: &AppHandle, _title: &str, _body: &str) -> bool {
    false
}

// ---------------------------------------------------------------- 窗口路由与唤起

pub fn ensure_quick_bar(app: &AppHandle) -> Result<WebviewWindow> {
    // Only background callers may build a WebView2. Serialize simultaneous
    // first opens from the shortcut, tray and IPC.
    static CREATE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = CREATE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(window) = app.get_webview_window("quick-bar") {
        return Ok(window);
    }
    WebviewWindowBuilder::new(
        app,
        "quick-bar",
        WebviewUrl::App("index.html#quick-bar".into()),
    )
    .title("星便签 · 快捷输入")
    .inner_size(QUICK_BAR_DEFAULT_WIDTH, QUICK_BAR_DEFAULT_HEIGHT)
    .min_inner_size(QUICK_BAR_MIN_WIDTH, QUICK_BAR_MIN_HEIGHT)
    .resizable(true)
    .decorations(false)
    .transparent(true)
    .shadow(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .visible(false)
    .focused(false)
    .build()
    .map_err(|error| ApiError::internal(format!("创建快捷输入窗口失败：{error}")))
}

fn cursor_monitor_descriptor(app: &AppHandle) -> Option<MonitorDescriptor> {
    let position = app.cursor_position().ok()?;
    let monitor = app.monitor_from_point(position.x as f64, position.y as f64).ok().flatten()?;
    let primary = app.primary_monitor().ok().flatten().map(|m| monitor_id_of(&m));
    let mut descriptor = monitor_descriptor(&monitor);
    descriptor.is_primary = primary.as_deref() == Some(descriptor.id.as_str());
    Some(descriptor)
}

fn stored_quick_bar_geometry(app: &AppHandle) -> Option<WindowGeometry> {
    app.try_state::<Arc<AppState>>()
        .and_then(|state| state.db.get_window_state("quick-bar").ok().flatten())
        .and_then(|row| serde_json::from_str::<WindowGeometry>(&row.geometry_json).ok())
}

fn restore_quick_bar_geometry(app: &AppHandle, window: &WebviewWindow) -> Result<()> {
    let stored = stored_quick_bar_geometry(app);
    let (monitors, primary) = monitor_descriptors(app);
    let cursor_monitor = cursor_monitor_descriptor(app);
    let placement = quick_bar_initial_geometry(
        stored.as_ref(),
        &monitors,
        primary.as_ref(),
        cursor_monitor.as_ref(),
    );
    apply_geometry(window, &placement)?;
    Ok(())
}

pub fn toggle_quick_bar(app: &AppHandle) -> Result<bool> {
    let already_visible = app
        .get_webview_window("quick-bar")
        .is_some_and(|w| w.is_visible().unwrap_or(false));
    if already_visible {
        if let Some(window) = app.get_webview_window("quick-bar") {
            let _ = persist_quick_bar_geometry(app, None);
            let _ = window.hide();
            let _ = app.emit("quickbar:visibility", false);
        }
        return Ok(false);
    }
    let _defer = begin_window_transition_defer(app, "quick-bar");
    let window = ensure_quick_bar(app)?;
    restore_quick_bar_geometry(app, &window)?;
    window
        .show()
        .map_err(|error| ApiError::internal(format!("显示快捷输入窗口失败：{error}")))?;
    let _ = window.set_always_on_top(true);
    let _ = window.set_focus();
    dock_on_window_transition_complete();
    let _ = app.emit("quickbar:visibility", true);
    Ok(true)
}

pub fn hide_quick_bar(app: &AppHandle) -> Result<()> {
    if let Some(window) = app.get_webview_window("quick-bar") {
        let _ = persist_quick_bar_geometry(app, None);
        window
            .hide()
            .map_err(|error| ApiError::internal(format!("隐藏快捷输入窗口失败：{error}")))?;
        let _ = app.emit("quickbar:visibility", false);
    }
    Ok(())
}

/// 托盘「新建便签」与托盘截图成功后使用：始终展示并聚焦快捷浮窗（已打开时置前，不误切关闭）。
pub fn show_quick_bar(app: &AppHandle) -> Result<()> {
    let _defer = begin_window_transition_defer(app, "quick-bar-show");
    let window = ensure_quick_bar(app)?;
    if !window.is_visible().unwrap_or(false) {
        restore_quick_bar_geometry(app, &window)?;
    }
    window
        .show()
        .map_err(|error| ApiError::internal(format!("显示快捷输入窗口失败：{error}")))?;
    let _ = window.set_always_on_top(true);
    let _ = window.set_focus();
    dock_on_window_transition_complete();
    let _ = app.emit("quickbar:visibility", true);
    let _ = app.emit("quickbar:focus-input", ());
    Ok(())
}

/// 根据记录标题与类型生成独立编辑窗任务栏标题（不泄露正文，清晰区分便签与笔记）。
fn note_window_title(raw_title: &str, is_formal_note: bool) -> String {
    let trimmed = raw_title.trim();
    if trimmed.is_empty() {
        if is_formal_note {
            "独立笔记 · 星便签".to_string()
        } else {
            "独立便签 · 星便签".to_string()
        }
    } else {
        let short: String = trimmed.chars().take(28).collect();
        if trimmed.chars().count() > 28 {
            format!("{short}… · 星便签")
        } else {
            format!("{short} · 星便签")
        }
    }
}

/// 当主面板收边或隐藏到托盘前正处于激活态时，保留并置前可见的独立编辑窗口（`note-win-*`），
/// 防止 Windows 将焦点退回底层全屏应用导致独立编辑窗看起来随主面板一起消失。
fn keep_open_note_windows_visible(app: &AppHandle) {
    let mut note_windows: Vec<(String, WebviewWindow)> = app
        .webview_windows()
        .into_iter()
        .filter(|(label, win)| {
            label.starts_with("note-win-")
                && win.is_visible().unwrap_or(false)
                && !win.is_minimized().unwrap_or(false)
        })
        .collect();
    note_windows.sort_by(|a, b| a.0.cmp(&b.0));
    if let Some((_, win)) = note_windows.last() {
        let _ = win.show();
        let _ = win.set_focus();
    }
}

pub fn open_note_window(
    app: &AppHandle,
    note_id: &str,
    always_on_top: Option<bool>,
    large: Option<bool>,
    handoff_id: Option<&str>,
) -> Result<String> {
    let note_id = note_id.trim();
    if note_id.is_empty()
        || note_id.len() > 80
        || !note_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
    {
        return Err(ApiError::validation("便签 ID 非法，无法打开独立窗口"));
    }
    let clean_handoff = match handoff_id {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty()
                || trimmed.len() > 80
                || !trimmed
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
            {
                return Err(ApiError::validation("交接编号非法，无法移交独立窗口"));
            }
            Some(trimmed.to_string())
        }
        None => None,
    };
    let _defer = begin_window_transition_defer(app, "note-window");
    let label = format!("note-win-{note_id}");
    let on_top = always_on_top.unwrap_or(false);
    if let Some(window) = app.get_webview_window(&label) {
        let _ = window.set_always_on_top(on_top);
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        dock_on_window_transition_complete();
        if let Some(hid) = clean_handoff {
            let _ = window.emit(
                "note:handoff",
                serde_json::json!({ "noteId": note_id, "handoffId": hid }),
            );
        }
        return Ok(label);
    }
    let is_large = large.unwrap_or(false);
    let url_str = match &clean_handoff {
        Some(hid) => format!("index.html#note/{note_id}?handoff={hid}"),
        None => format!("index.html#note/{note_id}"),
    };
    let (monitors, primary) = monitor_descriptors(app);
    let target_monitor = cursor_monitor_descriptor(app)
        .or(primary)
        .or_else(|| monitors.into_iter().next());

    let (init_w, init_h, min_w, min_h, init_pos) = if is_large {
        let mut w = 720.0_f64;
        let mut h = 700.0_f64;
        if let Some(state) = app.try_state::<Arc<AppState>>() {
            if let Ok(Some(saved)) = state.db.get_window_state("note-win-long-default") {
                if let Ok(geom) = serde_json::from_str::<WindowGeometry>(&saved.geometry_json) {
                    if geom.width >= 320.0 && geom.height >= 280.0 {
                        w = geom.width;
                        h = geom.height;
                    }
                }
            }
        }
        if let Some(monitor) = target_monitor {
            let area = monitor.work_area;
            let clamped_w = w.min((area.width - 24.0).max(320.0)).max(320.0);
            let clamped_h = h.min((area.height - 24.0).max(280.0)).max(280.0);
            let x = area.x + ((area.width - clamped_w) / 2.0).max(0.0);
            let y = area.y + ((area.height - clamped_h) / 2.0).max(0.0);
            (clamped_w, clamped_h, 320.0, 280.0, Some((x, y)))
        } else {
            (w, h, 320.0, 280.0, None)
        }
    } else {
        (344.0, 436.0, 280.0, 230.0, None)
    };

    let window_title = app
        .try_state::<Arc<AppState>>()
        .and_then(|state| state.db.get_note(note_id).ok())
        .map(|n| note_window_title(&n.title, n.pinned_to_library))
        .unwrap_or_else(|| note_window_title("", is_large));

    let mut builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::App(url_str.into()))
        .title(&window_title)
        .decorations(false)
        .inner_size(init_w, init_h)
        .min_inner_size(min_w, min_h)
        .resizable(true)
        .always_on_top(on_top)
        .skip_taskbar(false);
    if let Some((x, y)) = init_pos {
        builder = builder.position(x, y);
    }
    let window = builder
        .focused(true)
        .build()
        .map_err(|error| ApiError::internal(format!("创建独立便签窗口失败：{error}")))?;
    let _ = window.show();
    let _ = window.set_focus();
    dock_on_window_transition_complete();

    if is_large {
        let app_handle = app.clone();
        let win_clone = window.clone();
        let last_save = Mutex::new(Instant::now() - Duration::from_secs(2));
        window.on_window_event(move |event| {
            if let tauri::WindowEvent::Resized(size) = event {
                let should_save = {
                    let mut guard = last_save
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    if guard.elapsed() < Duration::from_millis(500) {
                        false
                    } else {
                        *guard = Instant::now();
                        true
                    }
                };
                if !should_save {
                    return;
                }
                let scale = win_clone.scale_factor().unwrap_or(1.0).max(0.5);
                let lw = (size.width as f64 / scale).round();
                let lh = (size.height as f64 / scale).round();
                if lw >= 320.0 && lh >= 280.0 {
                    if let Some(state) = app_handle.try_state::<Arc<AppState>>() {
                        let geom = WindowGeometry {
                            monitor_id: "default".to_string(),
                            x: 0.0,
                            y: 0.0,
                            width: lw,
                            height: lh,
                        };
                        if let Ok(json) = serde_json::to_string(&geom) {
                            let _ = state.db.save_window_state(
                                "note-win-long-default",
                                "default",
                                &json,
                                "{}",
                            );
                        }
                    }
                }
            }
        });
    }
    Ok(label)
}

/// 打开独立大尺寸原图预览窗（突破 320px 侧栏宽度限制，居中适配当前显示器工作区）。
pub fn open_image_preview_window(app: &AppHandle, attachment_id: &str) -> Result<String> {
    let attachment_id = attachment_id.trim();
    if attachment_id.is_empty()
        || attachment_id.len() > 80
        || !attachment_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
    {
        return Err(ApiError::validation("附件 ID 非法，无法打开原图预览窗口"));
    }
    let _defer = begin_window_transition_defer(app, "img-preview");
    let label = "img-preview".to_string();
    if let Some(window) = app.get_webview_window(&label) {
        let _ = window.emit("image-preview:open", attachment_id);
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        dock_on_window_transition_complete();
        return Ok(label);
    }
    let (monitors, primary) = monitor_descriptors(app);
    let target = cursor_monitor_descriptor(app)
        .or(primary)
        .or_else(|| monitors.into_iter().next());
    let (width, height, pos) = if let Some(monitor) = target {
        let area = monitor.work_area;
        let w = (area.width * 0.80).clamp(560.0, 1120.0).min(area.width.max(360.0));
        let h = (area.height * 0.80).clamp(420.0, 800.0).min(area.height.max(300.0));
        let x = area.x + ((area.width - w) / 2.0).max(0.0);
        let y = area.y + ((area.height - h) / 2.0).max(0.0);
        (w, h, Some((x, y)))
    } else {
        (920.0, 680.0, None)
    };
    let mut builder = WebviewWindowBuilder::new(
        app,
        &label,
        WebviewUrl::App(format!("index.html#image/{attachment_id}").into()),
    )
    .title("查看原图 - 星便签")
    .decorations(false)
    .inner_size(width, height)
    .min_inner_size(420.0, 320.0)
    .resizable(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .focused(true);
    if let Some((x, y)) = pos {
        builder = builder.position(x, y);
    } else {
        builder = builder.center();
    }
    let created = builder
        .build()
        .map_err(|error| ApiError::internal(format!("创建原图预览窗口失败：{error}")))?;
    let _ = created.show();
    let _ = created.set_focus();
    dock_on_window_transition_complete();
    Ok(label)
}

/// 打开独立加密原图预览/标注窗口（独立窗口标签 `img-preview-vault`，与普通预览窗完全隔离，锁定时立即销毁）。
pub fn open_vault_image_preview_window(app: &AppHandle, attachment_id: &str) -> Result<String> {
    let attachment_id = attachment_id.trim();
    if attachment_id.is_empty()
        || attachment_id.len() > 80
        || !attachment_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
    {
        return Err(ApiError::validation("私密附件 ID 非法，无法打开加密原图预览窗口"));
    }
    let _defer = begin_window_transition_defer(app, "img-preview-vault");
    let route_id = format!("vault:{attachment_id}");
    let label = "img-preview-vault".to_string();
    if let Some(window) = app.get_webview_window(&label) {
        let _ = window.emit("image-preview:open", &route_id);
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        dock_on_window_transition_complete();
        return Ok(label);
    }
    let (monitors, primary) = monitor_descriptors(app);
    let target = cursor_monitor_descriptor(app)
        .or(primary)
        .or_else(|| monitors.into_iter().next());
    let (width, height, pos) = if let Some(monitor) = target {
        let area = monitor.work_area;
        let w = (area.width * 0.80).clamp(560.0, 1120.0).min(area.width.max(360.0));
        let h = (area.height * 0.80).clamp(420.0, 800.0).min(area.height.max(300.0));
        let x = area.x + ((area.width - w) / 2.0).max(0.0);
        let y = area.y + ((area.height - h) / 2.0).max(0.0);
        (w, h, Some((x, y)))
    } else {
        (920.0, 680.0, None)
    };
    let mut builder = WebviewWindowBuilder::new(
        app,
        &label,
        WebviewUrl::App(format!("index.html#image/{route_id}").into()),
    )
    .title("查看加密原图 - 星便签")
    .decorations(false)
    .inner_size(width, height)
    .min_inner_size(420.0, 320.0)
    .resizable(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .focused(true);
    if let Some((x, y)) = pos {
        builder = builder.position(x, y);
    } else {
        builder = builder.center();
    }
    let created = builder
        .build()
        .map_err(|error| ApiError::internal(format!("创建加密原图预览窗口失败：{error}")))?;
    let _ = created.show();
    let _ = created.set_focus();
    dock_on_window_transition_complete();
    Ok(label)
}

/// 安全异步关闭指定 WebView2 窗口：
/// 严禁在同步 `#[tauri::command]` 中直接对发起调用的同一窗口执行 `window.destroy()`，
/// 否则 Windows WebView2 COM/STA 会出现 IPC 等待与窗口销毁互相阻塞的死锁。
fn schedule_safe_window_destroy(app: &AppHandle, label: &str) -> bool {
    if app.get_webview_window(label).is_none() {
        return false;
    }
    let app_handle = app.clone();
    let target_label = label.to_string();
    std::thread::spawn(move || {
        // 让当前 IPC 调用栈先完成返回，再回到主线程安全销毁窗口。
        std::thread::sleep(Duration::from_millis(24));
        let app_for_main = app_handle.clone();
        let _ = app_handle.run_on_main_thread(move || {
            if let Some(window) = app_for_main.get_webview_window(&target_label) {
                let _ = window.destroy().or_else(|_| window.close());
            }
        });
    });
    true
}

/// 私密空间锁定/超时/收边/重置时立即销毁加密原图预览窗口，防止明文停留桌面。
pub fn close_vault_image_preview_window(app: &AppHandle) {
    let _ = schedule_safe_window_destroy(app, "img-preview-vault");
}

/// 删除便签/笔记时安全异步关闭所有独立副本窗口（label = `note-win-<id>`），避免同步 IPC 自毁死锁。
pub fn close_note_windows(app: &AppHandle, note_id: &str) -> usize {
    let label = format!("note-win-{note_id}");
    usize::from(schedule_safe_window_destroy(app, &label))
}

pub fn set_always_on_top(app: &AppHandle, label: &str, on_top: bool) -> Result<bool> {
    let window = app
        .get_webview_window(label)
        .ok_or_else(|| ApiError::not_found(format!("窗口 {label} 不存在")))?;
    window
        .set_always_on_top(on_top)
        .map_err(|error| ApiError::internal(format!("设置窗口置顶失败：{error}")))?;
    Ok(on_top)
}

pub fn restore_windows_to_primary(app: &AppHandle) -> Result<Vec<RestoredWindow>> {
    let (monitors, primary) = monitor_descriptors(app);
    let mut restored = Vec::new();
    for (label, window) in app.webview_windows() {
        if matches!(label.as_str(), "reminder" | "img-preview" | "img-preview-vault") {
            // 提醒窗与独立原图预览窗均按实时工作区定位，不写入通用 window_states。
            continue;
        }
        if label == "quick-bar" {
            let stored = stored_quick_bar_geometry(app);
            let cursor_monitor = cursor_monitor_descriptor(app);
            let placement = quick_bar_initial_geometry(
                stored.as_ref(),
                &monitors,
                primary.as_ref(),
                cursor_monitor.as_ref(),
            );
            let _ = apply_geometry(&window, &placement);
            if let Some(state) = app.try_state::<Arc<AppState>>() {
                if let Ok(geometry_json) = serde_json::to_string(&placement) {
                    let view_json = state
                        .db
                        .get_window_state(&label)
                        .ok()
                        .flatten()
                        .map(|row| row.view_json)
                        .unwrap_or_else(|| "{\"autoHeight\":true}".to_string());
                    let _ = state.db.save_window_state(
                        &label,
                        &placement.monitor_id,
                        &geometry_json,
                        &view_json,
                    );
                }
            }
            restored.push(RestoredWindow {
                label,
                geometry: placement,
            });
            continue;
        }
        if label == "main-dock" && (MAIN_DOCK_COLLAPSED.load(Ordering::SeqCst) || window_is_collapsed(&window)) {
            if let Ok((monitor_id, work)) = current_monitor_info(&window) {
                let edge = current_dock_edge();
                let mut rect = dock_collapsed_rect_for_edge(&work, edge, None);
                if matches!(edge, DockEdge::Left | DockEdge::Right) {
                    rect.y = dock_handle_y_for(app, &monitor_id, &work, &rect);
                }
                let _ = apply_dock_rect(&window, rect, true);
                let _ = window.set_always_on_top(true);
                let geometry = ClampedGeometry {
                    monitor_id: monitor_id.clone(),
                    x: rect.x,
                    y: rect.y,
                    width: rect.width,
                    height: rect.height,
                    adjusted: true,
                };
                restored.push(RestoredWindow {
                    label,
                    geometry,
                });
                continue;
            }
        }
        let monitor_id = current_monitor_id(&window);
        let geometry = logical_geometry_of(&window, monitor_id);
        let clamped = clamp_geometry_to_work_area(&geometry, &monitors, primary.as_ref());
        if let Err(error) = apply_geometry(&window, &clamped) {
            let _ = error;
        }
        if label == "main-dock" {
            let _ = window.set_always_on_top(true);
        }
        if let Some(state) = app.try_state::<Arc<AppState>>() {
            if let Ok(geometry_json) = serde_json::to_string(&clamped) {
                let view_json = state
                    .db
                    .get_window_state(&label)
                    .ok()
                    .flatten()
                    .map(|row| row.view_json)
                    .unwrap_or_else(|| "{}".to_string());
                let _ = state
                    .db
                    .save_window_state(&label, &clamped.monitor_id, &geometry_json, &view_json);
            }
        }
        restored.push(RestoredWindow {
            label,
            geometry: clamped,
        });
    }
    Ok(restored)
}

fn ensure_quick_bar_visible(app: &AppHandle) -> Result<()> {
    let Some(window) = app.get_webview_window("quick-bar") else {
        return Ok(());
    };
    if !window.is_visible().unwrap_or(false) || QUICK_BAR_TRANSFORM_BUSY.load(Ordering::SeqCst) {
        return Ok(());
    }
    let (monitors, primary) = monitor_descriptors(app);
    let monitor_id = current_monitor_id(&window).or_else(|| {
        app.try_state::<Arc<AppState>>()
            .and_then(|state| state.db.get_window_state("quick-bar").ok().flatten())
            .map(|row| row.monitor_id)
    });
    let geometry = logical_geometry_of(&window, monitor_id);
    let placement = quick_bar_initial_geometry(Some(&geometry), &monitors, primary.as_ref(), None);
    let changed = placement.adjusted
        || (placement.x - geometry.x).abs() > 1.0
        || (placement.y - geometry.y).abs() > 1.0
        || (placement.width - geometry.width).abs() > 1.0
        || (placement.height - geometry.height).abs() > 1.0;
    if changed {
        apply_geometry(&window, &placement)?;
        let _ = persist_quick_bar_geometry(app, None);
    }
    Ok(())
}

/// 多屏变化/DPI 变化后的运行时自愈：快捷浮窗与主面板拉手/窗口始终留在可见工作区。
pub fn ensure_windows_visible(app: &AppHandle) -> Result<()> {
    ensure_quick_bar_visible(app)?;
    if app
        .get_webview_window("reminder")
        .map(|window| window.is_visible().unwrap_or(false))
        .unwrap_or(false)
    {
        reposition_reminder_if_visible(app);
    }
    let Some(window) = app.get_webview_window("main-dock") else {
        return Ok(());
    };
    if !window.is_visible().unwrap_or(false) || MAIN_DOCK_LAYOUT_BUSY.load(Ordering::SeqCst) {
        return Ok(());
    }
    if MAIN_DOCK_COLLAPSED.load(Ordering::SeqCst) || window_is_collapsed(&window) {
        let (monitor_id, work) = current_monitor_info(&window)?;
        let edge = current_dock_edge();
        let current = logical_geometry_of(&window, Some(monitor_id.clone()));
        let anchor = if matches!(edge, DockEdge::Top) {
            Some(current.x)
        } else {
            None
        };
        let mut rect = dock_collapsed_rect_for_edge(&work, edge, anchor);
        if matches!(edge, DockEdge::Left | DockEdge::Right) {
            rect.y = dock_handle_y_for(app, &monitor_id, &work, &rect);
        }
        let moved = (current.x - rect.x).abs() > 1.5
            || (current.y - rect.y).abs() > 1.5
            || (current.width - rect.width).abs() > 1.5
            || (current.height - rect.height).abs() > 1.5;
        if moved {
            let _ = apply_dock_rect(&window, rect, true);
            let _ = window.set_always_on_top(true);
        }
    } else if !MAIN_DOCK_COLLAPSED.load(Ordering::SeqCst) {
        let (monitors, primary) = monitor_descriptors(app);
        let monitor_id = current_monitor_id(&window);
        let geometry = logical_geometry_of(&window, monitor_id);
        let clamped = clamp_geometry_to_work_area(&geometry, &monitors, primary.as_ref());
        if clamped.adjusted {
            let _ = apply_geometry(&window, &clamped);
            let _ = window.set_always_on_top(true);
        }
    }
    Ok(())
}

pub fn register_quick_bar_shortcut(app: &AppHandle) -> ShortcutStatus {
    register_quick_bar_shortcut_for(app, DEFAULT_QUICK_BAR_SHORTCUT)
}

pub fn register_quick_bar_shortcut_for(app: &AppHandle, accelerator: &str) -> ShortcutStatus {
    use tauri_plugin_global_shortcut::GlobalShortcutExt;
    let normalized = normalize_quick_bar_shortcut(accelerator)
        .unwrap_or_else(|_| DEFAULT_QUICK_BAR_SHORTCUT.to_string());
    let mut status = ShortcutStatus {
        accelerator: normalized.clone(),
        registered: false,
        error: None,
        hint: format!("当前使用 {normalized} 唤起快捷浮窗；若未能启用，可改用托盘菜单「新建便签」，或在设置中修改。"),
    };
    match app.global_shortcut().register(normalized.as_str()) {
        Ok(()) => {
            status.registered = true;
        }
        Err(error) => {
            status.error = Some(format!(
                "{normalized} 未能启用（{error}）。可从托盘菜单选择「新建便签」，或在设置中修改。"
            ));
        }
    }
    status
}

pub fn switch_quick_bar_shortcut(
    app: &AppHandle,
    state: &crate::AppState,
    operation_id: &str,
    desired_raw: &str,
) -> ShortcutStatus {
    use tauri_plugin_global_shortcut::GlobalShortcutExt;
    let mut status_guard = state
        .shortcut
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut active_guard = state
        .shortcut_active_accel
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());

    let (next_status, next_active) = switch_quick_bar_shortcut_with_ops(
        &status_guard,
        desired_raw,
        |accel| {
            app.global_shortcut()
                .register(accel)
                .map_err(|e| e.to_string())
        },
        |accel| {
            app.global_shortcut()
                .unregister(accel)
                .map_err(|e| e.to_string())
        },
        |accel| {
            let value_json =
                serde_json::to_string(accel).map_err(|e| e.to_string())?;
            state
                .db
                .set_setting(operation_id, "app.quick_bar_shortcut", &value_json)
                .map(|_| ())
                .map_err(|e| e.message)
        },
    );
    *status_guard = next_status.clone();
    *active_guard = next_active;
    next_status
}

// ---------------------------------------------------------------- 系统托盘

pub fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

    let new_note = MenuItem::with_id(app, "tray-new-note", "新建便签", true, None::<&str>)?;
    let capture = MenuItem::with_id(app, "tray-capture", "截图", true, None::<&str>)?;
    let show_main = MenuItem::with_id(app, "tray-show-main", "打开主面板", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "tray-quit", "退出星便签", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[&new_note, &capture, &show_main, &separator, &quit],
    )?;

    let mut builder = TrayIconBuilder::with_id("stellajot-tray")
        .tooltip("星便签 StellaJot")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "tray-new-note" => {
                // 始终唤起并聚焦快捷浮窗（已打开时不误切关闭）。
                let handle = app.clone();
                tauri::async_runtime::spawn_blocking(move || show_quick_bar(&handle));
            }
            "tray-capture" => {
                let handle = app.clone();
                std::thread::spawn(move || {
                    capture_from_tray(&handle);
                });
            }
            "tray-show-main" => {
                let _ = show_main_dock(app);
            }
            "tray-quit" => {
                // 退出前显式锁定私密会话、停止 OCR 子进程并置位 shutdown。
                if let Some(state) = app.try_state::<Arc<AppState>>() {
                    if shutdown_for_tray_quit(state.inner().as_ref()) {
                        close_vault_image_preview_window(app);
                        let _ = app.emit("vault:locked", ());
                    }
                }
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            let app = tray.app_handle();
            match event {
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                } => {
                    // 托盘单击明确展开并聚焦（包括缩边拉手态）。
                    let _ = show_main_dock(app);
                }
                TrayIconEvent::DoubleClick {
                    button: MouseButton::Left,
                    ..
                } => {
                    let _ = show_main_dock(app);
                }
                _ => {}
            }
        });
    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }
    builder.build(app)?;
    Ok(())
}

/// 托盘退出：显式锁定并清零私密会话、中止私密录音、置位 shutdown、停止记忆与 OCR 子进程。返回是否清空了会话。
pub fn shutdown_for_tray_quit(state: &AppState) -> bool {
    state.shutdown.store(true, Ordering::SeqCst);
    state.voice.abort_if_private();
    let locked = state.vault.lock();
    state.memory.shutdown();
    state.ocr.shutdown();
    locked
}

/// 托盘「截图」冷启动直写草稿辅助：若快捷浮窗尚未创建，直接落盘到当日快捷草稿并触发 OCR，
/// 避免 WebView 首次挂载前错过 `quickbar:screenshot` 事件。
#[cfg(windows)]
fn persist_tray_screenshot_to_quick_draft(
    state: &AppState,
    file_name: &str,
    data_url: &str,
) -> Result<()> {
    let today = state
        .db
        .query_today_view(None, None, None, None)
        .map(|view| view.today)
        .unwrap_or_else(|_| {
            crate::util::local_date(now_ms(), chrono_tz::Asia::Shanghai)
        });
    let owner_key = format!("new:quick:{today}");
    let draft = match state.db.get_draft(&owner_key)? {
        Some(existing) => existing,
        None => state.db.save_draft(
            &format!("tray-draft-{}", uuid::Uuid::new_v4()),
            crate::storage::models::SaveDraftInput {
                owner_key,
                body: String::new(),
                context_json: serde_json::json!({ "day": today }).to_string(),
                local_only: false,
                base_version: None,
            },
        )?,
    };
    let store = crate::storage::attachments::AttachmentStore::new(state.db.data_dir())?;
    let attachment = store.add_from_base64(
        &state.db,
        &format!("tray-shot-{}", uuid::Uuid::new_v4()),
        crate::storage::models::AttachmentOwnerInput {
            draft_id: Some(draft.id),
            note_id: None,
        },
        file_name,
        data_url,
    )?;
    if attachment.ocr_status == "queued" {
        state.kick_ocr();
    }
    Ok(())
}

/// 托盘「截图」后台流程：静默框选 → 成功才展示快捷浮窗并把截图写入草稿；取消绝不弹空白窗。
fn capture_from_tray(app: &AppHandle) {
    #[cfg(windows)]
    {
        match crate::commands::capture_region_from_tray(app) {
            Ok(Some(data_url)) => {
                let file_name = format!("screenshot-{}.png", now_ms());
                let existed = app.get_webview_window("quick-bar").is_some();
                if !existed {
                    if let Some(state) = app.try_state::<Arc<AppState>>() {
                        if let Err(error) = persist_tray_screenshot_to_quick_draft(
                            state.inner().as_ref(),
                            &file_name,
                            &data_url,
                        ) {
                            eprintln!("[stellajot] 托盘截图写入冷启动草稿失败：{error}");
                        }
                    }
                }
                if let Err(error) = show_quick_bar(app) {
                    eprintln!("[stellajot] 托盘截图后展示快捷窗失败：{error}");
                    return;
                }
                if existed {
                    let payload = serde_json::json!({
                        "dataUrl": data_url,
                        "name": file_name,
                    });
                    let _ = app.emit("quickbar:screenshot", payload);
                }
            }
            Ok(None) => {
                // 用户取消框选：保持操作前窗口状态，不弹出空白快捷窗。
            }
            Err(error) => {
                eprintln!("[stellajot] 托盘截图失败：{error}");
                let _ = app.emit(
                    "quickbar:screenshot-error",
                    serde_json::json!({ "message": error.to_string() }),
                );
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = app;
    }
}

// ---------------------------------------------------------------- 单元测试

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn monitor(id: &str, x: f64, y: f64, width: f64, height: f64, primary: bool) -> MonitorDescriptor {
        MonitorDescriptor {
            id: id.to_string(),
            name: Some(id.to_string()),
            work_area: WorkArea {
                x,
                y,
                width,
                height,
            },
            is_primary: primary,
        }
    }

    #[test]
    fn clamp_keeps_window_on_existing_monitor_when_inside() {
        let monitors = vec![
            monitor("primary", 0.0, 0.0, 1920.0, 1040.0, true),
            monitor("right", 1920.0, 0.0, 2560.0, 1400.0, false),
        ];
        let geometry = WindowGeometry {
            monitor_id: "right".into(),
            x: 2100.0,
            y: 120.0,
            width: 360.0,
            height: 780.0,
        };
        let clamped = clamp_geometry_to_work_area(&geometry, &monitors, monitors.first());
        assert!(!clamped.adjusted);
        assert_eq!(clamped.monitor_id, "right");
        assert_eq!((clamped.x, clamped.y), (2100.0, 120.0));
        assert_eq!((clamped.width, clamped.height), (360.0, 780.0));
    }

    #[test]
    fn clamp_moves_window_to_primary_when_monitor_unplugged() {
        let monitors = vec![monitor("primary", 0.0, 0.0, 1920.0, 1040.0, true)];
        let geometry = WindowGeometry {
            monitor_id: "right".into(),
            x: 2200.0,
            y: 200.0,
            width: 360.0,
            height: 780.0,
        };
        let clamped = clamp_geometry_to_work_area(&geometry, &monitors, monitors.first());
        assert!(clamped.adjusted);
        assert_eq!(clamped.monitor_id, "primary");
        // 居中回主屏
        assert_eq!(clamped.x, (1920.0 - 360.0) / 2.0);
        assert_eq!(clamped.y, (1040.0 - 780.0) / 2.0);
    }

    #[test]
    fn clamp_handles_negative_coordinates_and_oversized_windows() {
        let monitors = vec![
            monitor("primary", 0.0, 0.0, 1920.0, 1040.0, true),
            monitor("left", -1920.0, 0.0, 1920.0, 1040.0, false),
        ];
        // 合法负坐标保持
        let inside_left = WindowGeometry {
            monitor_id: "left".into(),
            x: -1500.0,
            y: 40.0,
            width: 300.0,
            height: 420.0,
        };
        let clamped = clamp_geometry_to_work_area(&inside_left, &monitors, monitors.first());
        assert!(!clamped.adjusted);
        assert_eq!((clamped.x, clamped.y), (-1500.0, 40.0));

        // 越界负坐标与超宽/超高窗口被安全限幅
        let oversized = WindowGeometry {
            monitor_id: "left".into(),
            x: -4000.0,
            y: -300.0,
            width: 4000.0,
            height: 2000.0,
        };
        let clamped = clamp_geometry_to_work_area(&oversized, &monitors, monitors.first());
        assert!(clamped.adjusted);
        assert_eq!(clamped.monitor_id, "left");
        assert_eq!((clamped.width, clamped.height), (1920.0, 1040.0));
        assert_eq!((clamped.x, clamped.y), (-1920.0, 0.0));

        // 右侧越界
        let off_right = WindowGeometry {
            monitor_id: "primary".into(),
            x: 5000.0,
            y: 900.0,
            width: 360.0,
            height: 780.0,
        };
        let clamped = clamp_geometry_to_work_area(&off_right, &monitors, monitors.first());
        assert!(clamped.adjusted);
        assert_eq!(clamped.x, 1920.0 - 360.0);
        assert_eq!(clamped.y, 1040.0 - 780.0);
    }

    #[test]
    fn window_states_persist_and_update() {
        let dir = tempdir().unwrap();
        let db = Database::open(dir.path().join("stellajot.db"), dir.path()).unwrap();
        assert!(db.get_window_state("main-dock").unwrap().is_none());
        assert!(db.list_window_states().unwrap().is_empty());

        let saved = db
            .save_window_state(
                "main-dock",
                "\\\\.\\DISPLAY1",
                r#"{"monitorId":"\\\\.\\DISPLAY1","x":120,"y":40,"width":360,"height":780}"#,
                r#"{"tab":"today"}"#,
            )
            .unwrap();
        assert_eq!(saved.label, "main-dock");
        assert!(saved.updated_at > 0);

        let updated = db
            .save_window_state(
                "main-dock",
                "\\\\.\\DISPLAY2",
                r#"{"monitorId":"\\\\.\\DISPLAY2","x":0,"y":0,"width":360,"height":780}"#,
                r#"{"tab":"resident"}"#,
            )
            .unwrap();
        assert_eq!(updated.monitor_id, "\\\\.\\DISPLAY2");
        assert!(updated.view_json.contains("resident"));

        db.save_window_state("note-win-abc", "p", "{}", "{}").unwrap();
        let all = db.list_window_states().unwrap();
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].label, "main-dock");
        let fetched = db.get_window_state("note-win-abc").unwrap().unwrap();
        assert_eq!(fetched.monitor_id, "p");
        assert!(db.save_window_state("  ", "p", "{}", "{}").is_err());
    }

    #[test]
    fn quick_bar_height_clamp_and_work_area_fit() {
        assert_eq!(clamp_quick_bar_height(10.0), QUICK_BAR_MIN_HEIGHT);
        assert_eq!(clamp_quick_bar_height(96.0), 96.0);
        assert_eq!(clamp_quick_bar_height(236.4), 236.0);
        assert_eq!(clamp_quick_bar_height(900.0), QUICK_BAR_MAX_HEIGHT);
        assert_eq!(clamp_quick_bar_height(1200.0), QUICK_BAR_MAX_HEIGHT);
        assert_eq!(clamp_quick_bar_height(f64::NAN), QUICK_BAR_DEFAULT_HEIGHT);
        assert_eq!(clamp_quick_bar_height(f64::INFINITY), QUICK_BAR_DEFAULT_HEIGHT);
        assert_eq!(QUICK_BAR_DEFAULT_WIDTH, 440.0);
        assert_eq!(QUICK_BAR_DEFAULT_HEIGHT, 96.0);
        assert_eq!(MAIN_DOCK_WIDTH, 320.0);
        assert_eq!(QUICK_BAR_MIN_WIDTH, 320.0);
        assert_eq!(QUICK_BAR_MIN_HEIGHT, 96.0);

        // 工作区内保持原位置与高度。
        assert_eq!(fit_quick_bar_in_work_area(100.0, 400.0, 0.0, 1040.0), (100.0, 400.0));
        // 向下扩展超出工作区底边时上移，保证整个窗口仍在工作区内。
        assert_eq!(fit_quick_bar_in_work_area(900.0, 400.0, 0.0, 1040.0), (640.0, 400.0));
        // 工作区高度小于请求高度时收缩到工作区高度。
        assert_eq!(fit_quick_bar_in_work_area(120.0, 560.0, 0.0, 500.0), (0.0, 500.0));
        // 负坐标副屏（顶部 -200、高 1000）也按工作区绝对坐标夹紧。
        assert_eq!(fit_quick_bar_in_work_area(-150.0, 400.0, -200.0, 1000.0), (-150.0, 400.0));
        assert_eq!(fit_quick_bar_in_work_area(500.0, 400.0, -200.0, 1000.0), (400.0, 400.0));
    }

    #[test]
    fn dock_right_rect_and_collapse_geometry_stick_to_work_area_edges() {
        let work = WorkArea {
            x: 0.0,
            y: 0.0,
            width: 1920.0,
            height: 1040.0,
        };
        let expanded = dock_right_rect(&work, MAIN_DOCK_WIDTH);
        assert_eq!(
            expanded,
            DockRect {
                x: 1600.0,
                y: 0.0,
                width: 320.0,
                height: 1040.0,
            }
        );
        // 工作区比最小宽度窄时收缩到工作区宽度，仍贴右边缘。
        let narrow = WorkArea {
            x: 0.0,
            y: 0.0,
            width: 280.0,
            height: 600.0,
        };
        let narrowed = dock_right_rect(&narrow, MAIN_DOCK_WIDTH);
        assert_eq!((narrowed.x, narrowed.width), (0.0, 280.0));

        // 缩边拉手：紧贴右边缘、默认在工作区顶下 84 逻辑像素（96 高时止于 180），宽 12 高 96。
        let collapsed = dock_collapsed_rect(&work);
        assert_eq!(collapsed.x, 1920.0 - DOCK_COLLAPSED_WIDTH);
        assert_eq!(collapsed.width, DOCK_COLLAPSED_WIDTH);
        assert_eq!(collapsed.height, DOCK_COLLAPSED_HEIGHT);
        assert_eq!(collapsed.y, 84.0);
        assert_eq!(collapsed.y + collapsed.height, 180.0);
        // 无保存位置使用功能区旁默认；有按屏手动位置时优先，且夹紧在 0..=1。
        assert_eq!(dock_handle_y_for_fraction(&work, &collapsed, None), 84.0);
        assert!((dock_handle_y_for_fraction(&work, &collapsed, Some(0.5)) - 472.0).abs() < 1e-9);
        assert_eq!(dock_handle_y_for_fraction(&work, &collapsed, Some(-2.0)), 0.0);
        assert_eq!(dock_handle_y_for_fraction(&work, &collapsed, Some(2.0)), 944.0);
        assert_eq!(dock_handle_y_for_fraction(&work, &collapsed, Some(f64::NAN)), 84.0);
        // 小屏夹紧，不越出工作区。
        let tiny = WorkArea { x: -20.0, y: 10.0, width: 120.0, height: 80.0 };
        let tiny_rect = dock_collapsed_rect(&tiny);
        assert_eq!((tiny_rect.y, tiny_rect.height), (10.0, 80.0));
        assert!(tiny_rect.x >= -20.0 && tiny_rect.x + tiny_rect.width <= 100.0);
        assert!((DOCK_COLLAPSED_WIDTH - 12.0).abs() < f64::EPSILON);
        assert!((12.0..=16.0).contains(&collapsed.width));

        let left_screen = WorkArea {
            x: -1920.0,
            y: 0.0,
            width: 1920.0,
            height: 1040.0,
        };
        let left_rect = dock_collapsed_rect(&left_screen);
        assert_eq!(left_rect.x, -12.0);
        assert_eq!(left_rect.width, 12.0);

        // 展开恢复：默认 320，宽限幅 320–1280（支持宽窗双栏），高占满工作区。
        let expanded_again = dock_expand_rect(&work, Some(480.0));
        assert_eq!((expanded_again.x, expanded_again.width, expanded_again.height), (1440.0, 480.0, 1040.0));
        let default_expand = dock_expand_rect(&work, None);
        assert_eq!((default_expand.x, default_expand.width), (1600.0, 320.0));
        assert_eq!(dock_expand_rect(&work, Some(f64::NAN)).width, 320.0);
        assert_eq!(dock_expand_rect(&work, Some(10.0)).width, 320.0);
        assert_eq!(dock_expand_rect(&work, Some(900.0)).width, 900.0);
        assert_eq!(dock_expand_rect(&work, Some(1600.0)).width, 1280.0);
        assert_eq!(dock_expand_rect(&narrow, Some(400.0)).width, 280.0);

        assert!(is_collapsed_dock_width(14.0));
        assert!(is_collapsed_dock_width(16.0));
        assert!(!is_collapsed_dock_width(20.0));
        assert!(!is_collapsed_dock_width(320.0));
        assert!(!is_collapsed_dock_width(f64::NAN));
    }

    #[test]
    fn dock_initial_geometry_defaults_right_and_clamps_stored_multi_monitor() {
        let monitors = vec![
            monitor("primary", 0.0, 0.0, 1920.0, 1040.0, true),
            monitor("right", 1920.0, 0.0, 2560.0, 1400.0, false),
        ];
        let fresh = dock_initial_geometry(None, &monitors, monitors.first());
        assert_eq!(fresh.monitor_id, "primary");
        assert_eq!((fresh.x, fresh.y), (1600.0, 0.0));
        assert_eq!((fresh.width, fresh.height), (320.0, 1040.0));
        assert!(fresh.adjusted);

        let stored = WindowGeometry {
            monitor_id: "right".into(),
            x: 2200.0,
            y: 120.0,
            width: 360.0,
            height: 900.0,
        };
        let restored = dock_initial_geometry(Some(&stored), &monitors, monitors.first());
        assert!(!restored.adjusted);
        assert_eq!(restored.monitor_id, "right");
        assert_eq!((restored.x, restored.y, restored.width, restored.height), (2200.0, 120.0, 360.0, 900.0));

        let unplugged = WindowGeometry {
            monitor_id: "gone".into(),
            x: 4000.0,
            y: 200.0,
            width: 360.0,
            height: 780.0,
        };
        let recovered = dock_initial_geometry(Some(&unplugged), &monitors, monitors.first());
        assert!(recovered.adjusted);
        assert_eq!(recovered.monitor_id, "primary");
        assert_eq!((recovered.width, recovered.height), (360.0, 780.0));
        assert!(recovered.x >= 0.0 && recovered.x + recovered.width <= 1920.0);

        let collapsed_junk = WindowGeometry {
            monitor_id: "primary".into(),
            x: 1906.0,
            y: 454.0,
            width: 14.0,
            height: 132.0,
        };
        let fallback = dock_initial_geometry(Some(&collapsed_junk), &monitors, monitors.first());
        assert_eq!((fallback.width, fallback.height), (320.0, 1040.0));
        assert_eq!(fallback.x, 1600.0);

        let none = dock_initial_geometry(None, &[], None);
        assert_eq!((none.width, none.height), (320.0, 780.0));
    }

    #[test]
    fn auto_collapse_waits_for_settle_and_never_collapses_while_any_app_window_focused() {
        let mut runtime = DockRuntime::default();
        runtime.note_leave_observed(1_000);
        // 失焦后 60ms 内只复核，不立即收起，避免把内部焦点交接当成离开。
        assert_eq!(
            evaluate_auto_collapse(&mut runtime, IdleCollapseMode::Instant, 1_030, false, false),
            AutoCollapseOutcome::Idle
        );
        // 聚焦期间空白窗口也不再自动收起（取消旧例外）。
        assert_eq!(
            evaluate_auto_collapse(&mut runtime, IdleCollapseMode::Instant, 5_000, true, false),
            AutoCollapseOutcome::Idle
        );
        assert_eq!(runtime.pending_away_since, None);
        // 重新离开：从短复核确认后立即请求收边，120ms 内完成判定（<=200ms）。
        runtime.note_leave_observed(6_000);
        assert_eq!(
            evaluate_auto_collapse(&mut runtime, IdleCollapseMode::Instant, 6_060, false, false),
            AutoCollapseOutcome::Request(1)
        );
        // 未确认前不重复请求。
        assert_eq!(
            evaluate_auto_collapse(&mut runtime, IdleCollapseMode::Instant, 6_100, false, false),
            AutoCollapseOutcome::Idle
        );
        // 返回应用时取消未完成请求并清空跟踪。
        assert_eq!(
            evaluate_auto_collapse(&mut runtime, IdleCollapseMode::Instant, 6_120, true, false),
            AutoCollapseOutcome::Cancelled(1)
        );
        assert_eq!(runtime.pending_collapse, None);
        assert_eq!(runtime.away_since, None);
    }

    #[test]
    fn delayed_collapse_counts_from_confirmed_leave_ignores_pointer_and_restarts_after_return() {
        let mut runtime = DockRuntime::default();
        runtime.note_leave_observed(1_000);
        assert_eq!(
            evaluate_auto_collapse(&mut runtime, IdleCollapseMode::Delayed(10_000), 1_060, false, false),
            AutoCollapseOutcome::Idle
        );
        // 从确认离开的时刻（1060）起算完整 10 秒；鼠标停在侧栏上也不重置倒计时。
        assert_eq!(
            evaluate_auto_collapse(&mut runtime, IdleCollapseMode::Delayed(10_000), 11_059, false, false),
            AutoCollapseOutcome::Idle
        );
        assert_eq!(
            evaluate_auto_collapse(&mut runtime, IdleCollapseMode::Delayed(10_000), 11_060, false, false),
            AutoCollapseOutcome::Request(1)
        );
        // 倒计时内返回：取消并清空；下次离开重新计完整 10 秒。
        assert_eq!(
            evaluate_auto_collapse(&mut runtime, IdleCollapseMode::Delayed(10_000), 12_000, true, false),
            AutoCollapseOutcome::Cancelled(1)
        );
        assert_eq!(runtime.away_since, None);
        runtime.note_leave_observed(20_000);
        assert_eq!(
            evaluate_auto_collapse(&mut runtime, IdleCollapseMode::Delayed(10_000), 20_060, false, false),
            AutoCollapseOutcome::Idle
        );
        assert_eq!(
            evaluate_auto_collapse(&mut runtime, IdleCollapseMode::Delayed(10_000), 25_000, false, false),
            AutoCollapseOutcome::Idle
        );
        assert_eq!(
            evaluate_auto_collapse(&mut runtime, IdleCollapseMode::Delayed(10_000), 30_060, false, false),
            AutoCollapseOutcome::Request(2)
        );
        // 仅手动永不自动收起。
        let mut manual = DockRuntime::default();
        manual.note_leave_observed(0);
        assert_eq!(
            evaluate_auto_collapse(&mut manual, IdleCollapseMode::Manual, 999_999, false, false),
            AutoCollapseOutcome::Idle
        );
        // 读取设置：默认立即（0 秒，不走延迟计时），10/30/60 与旧 0 兼容。
        let dir = tempdir().unwrap();
        let db = Database::open(dir.path().join("t.db"), dir.path()).unwrap();
        assert_eq!(idle_collapse_mode(&db), IdleCollapseMode::Instant);
        assert_eq!(idle_collapse_timeout_ms(&db), 0);
        db.set_setting("s1", "app.idle_collapse_sec", "10").unwrap();
        assert_eq!(idle_collapse_timeout_ms(&db), 10_000);
        db.set_setting("s2", "app.idle_collapse_sec", "\"manual\"").unwrap();
        assert_eq!(idle_collapse_timeout_ms(&db), 0);
        db.set_setting("s3", "app.idle_collapse_sec", "0").unwrap();
        assert_eq!(idle_collapse_mode(&db), IdleCollapseMode::Manual);
        db.set_setting("s4", "app.idle_collapse_sec", "60").unwrap();
        assert_eq!(idle_collapse_timeout_ms(&db), 60_000);
    }

    #[test]
    fn released_handle_cannot_resume_during_a_different_drag() {
        let mut runtime = DockRuntime::default();
        runtime.begin_defer("main-dock", DockDeferKind::Dragging, "old");
        assert!(runtime.handle_drag_active("old"));
        runtime.end_defer("main-dock", "old");
        runtime.begin_defer("main-dock", DockDeferKind::Dragging, "new");
        runtime.begin_defer("quick-bar", DockDeferKind::Dragging, "other");
        assert!(!runtime.handle_drag_active("old"));
        assert!(!runtime.handle_drag_active("other"));
        assert!(runtime.handle_drag_active("new"));
    }

    #[test]
    fn real_temporary_operations_defer_collapse_per_window_and_token_without_stale_locks() {
        let mut runtime = DockRuntime::default();
        runtime.begin_defer("main-dock", DockDeferKind::Composing, "compose-1");
        runtime.begin_defer("main-dock", DockDeferKind::FileDialog, "file-1");
        runtime.begin_defer("quick-bar", DockDeferKind::Dragging, "drag-qb");
        assert!(runtime.has_defers());
        assert_eq!(runtime.active_defer_count(), 3);
        assert!(runtime.has_kind(DockDeferKind::Composing));
        assert!(runtime.has_kind(DockDeferKind::FileDialog));
        assert!(runtime.has_kind(DockDeferKind::Dragging));
        assert!(!runtime.has_kind(DockDeferKind::Screenshot));

        // 延后/推迟期间不开始离开计时，也不发出收边请求。
        runtime.note_leave_observed(1_000);
        assert_eq!(
            evaluate_auto_collapse(&mut runtime, IdleCollapseMode::Instant, 2_000, false, true),
            AutoCollapseOutcome::Idle
        );
        assert_eq!(runtime.pending_away_since, None);
        assert_eq!(runtime.away_since, None);

        // 旧令牌/重复结束不会释放新的操作；按窗口分别记录。
        assert!(!runtime.end_defer("main-dock", "compose-old"));
        assert!(runtime.end_defer("main-dock", "compose-1"));
        assert!(runtime.has_defers());
        // 窗口销毁只释放该窗口的操作，不影响其它窗口。
        runtime.forget_window("quick-bar");
        assert_eq!(runtime.active_defer_count(), 1);
        assert!(runtime.has_kind(DockDeferKind::FileDialog));
        assert!(runtime.end_defer("main-dock", "file-1"));
        assert!(!runtime.has_defers());
        // 重复结束无副作用。
        assert!(!runtime.end_defer("main-dock", "file-1"));
        // 释放后重新核对：从释放后的观察点重新经过短复核。
        runtime.note_leave_observed(5_000);
        assert_eq!(
            evaluate_auto_collapse(&mut runtime, IdleCollapseMode::Instant, 5_030, false, false),
            AutoCollapseOutcome::Idle
        );
        assert_eq!(
            evaluate_auto_collapse(&mut runtime, IdleCollapseMode::Instant, 5_060, false, false),
            AutoCollapseOutcome::Request(1)
        );
        // 仅重组词不会写旧 editing/menu/hasContent 阻塞标记。
        let snapshot = snapshot_runtime(&runtime);
        assert!(!snapshot.editing && !snapshot.menu_open && !snapshot.has_content);
        assert!(!snapshot.paused());
    }

    #[test]
    fn manual_expand_activation_grace_and_deferred_retry_prevent_immediate_recollapse() {
        let mut runtime = DockRuntime::default();
        runtime.activation_pending_since = Some(10_000);
        assert_eq!(
            evaluate_auto_collapse(&mut runtime, IdleCollapseMode::Instant, 10_300, false, false),
            AutoCollapseOutcome::Idle
        );
        // 窗口在宽限内激活：清除等待标记，随后离开才正常开始计时。
        assert_eq!(
            evaluate_auto_collapse(&mut runtime, IdleCollapseMode::Instant, 10_320, true, false),
            AutoCollapseOutcome::Idle
        );
        assert_eq!(runtime.activation_pending_since, None);
        // 宽限过期仍未激活时才进入离开观察。
        runtime.activation_pending_since = Some(20_000);
        assert_eq!(
            evaluate_auto_collapse(&mut runtime, IdleCollapseMode::Instant, 21_000, false, false),
            AutoCollapseOutcome::Idle
        );
        assert_eq!(
            evaluate_auto_collapse(&mut runtime, IdleCollapseMode::Instant, 21_060, false, false),
            AutoCollapseOutcome::Request(1)
        );
        // 草稿写入失败抑制自动重复请求，直到返回应用/显式重试。
        runtime.pending_collapse = None;
        runtime.suppress_retry = true;
        assert_eq!(
            evaluate_auto_collapse(&mut runtime, IdleCollapseMode::Instant, 22_000, false, false),
            AutoCollapseOutcome::Idle
        );
        assert_eq!(runtime.pending_collapse, None);
        evaluate_auto_collapse(&mut runtime, IdleCollapseMode::Instant, 22_100, true, false);
        assert!(!runtime.suppress_retry);
        // 请求超时后允许重新请求，避免旧 IPC 永久卡死。
        runtime.note_leave_observed(30_000);
        assert_eq!(
            evaluate_auto_collapse(&mut runtime, IdleCollapseMode::Instant, 30_060, false, false),
            AutoCollapseOutcome::Request(2)
        );
        assert_eq!(
            evaluate_auto_collapse(
                &mut runtime,
                IdleCollapseMode::Instant,
                30_060 + COLLAPSE_ACK_TIMEOUT_MS,
                false,
                false
            ),
            AutoCollapseOutcome::Request(3)
        );
    }

    #[test]
    fn legacy_activity_report_is_ignored_and_never_blocks_collapse() {
        // 旧前端/旧 IPC 上报 editing/menu/blocking/hasContent 等标记不再影响收边判定。
        let snapshot = dock_report_activity(DockActivityInput {
            activity: Some(true),
            editing: Some(true),
            composing: Some(true),
            dragging: Some(true),
            menu_open: Some(true),
            blocking: Some(true),
            has_content: Some(true),
        });
        assert!(!snapshot.paused());
        assert_eq!(snapshot.active_defers, 0);
        assert!(!snapshot.editing && !snapshot.menu_open && !snapshot.has_content);
        // 临时操作开始后已有收边请求被取消；结束后重新从当前时刻核对前台。
        let mut runtime = DockRuntime::default();
        runtime.note_leave_observed(1_000);
        assert_eq!(
            evaluate_auto_collapse(&mut runtime, IdleCollapseMode::Instant, 1_060, false, false),
            AutoCollapseOutcome::Request(1)
        );
        assert_eq!(
            evaluate_auto_collapse(&mut runtime, IdleCollapseMode::Instant, 1_080, false, true),
            AutoCollapseOutcome::Cancelled(1)
        );
        runtime.note_leave_observed(2_000);
        assert_eq!(
            evaluate_auto_collapse(&mut runtime, IdleCollapseMode::Instant, 2_060, false, false),
            AutoCollapseOutcome::Request(2)
        );
        // 手动切换为仅手动时取消未确认请求。
        assert_eq!(
            evaluate_auto_collapse(&mut runtime, IdleCollapseMode::Manual, 2_100, false, false),
            AutoCollapseOutcome::Cancelled(2)
        );
        assert_eq!(runtime.pending_collapse, None);
    }

    #[test]
    fn handle_drag_target_uses_pointer_snapshot_and_clamps_to_work_area() {
        let area = WorkArea { x: 0.0, y: 0.0, width: 1920.0, height: 1040.0 };
        let rect = dock_collapsed_rect(&area);
        // 指针逻辑 y=600、抓取偏移 24 → 窗口顶部 576，比例 576/(1040-96)=0.61017。
        let (y, fraction) = handle_y_from_pointer(&area, &rect, 600.0, 24.0);
        assert!((y - 576.0).abs() < 1e-9);
        assert!((fraction - 576.0 / 944.0).abs() < 1e-9);
        // 拖出屏幕上下边界时夹在工作区内，不丢失 12×96 拉手尺寸。
        let (top, top_fraction) = handle_y_from_pointer(&area, &rect, -500.0, 24.0);
        assert_eq!(top, 0.0);
        assert_eq!(top_fraction, 0.0);
        let (bottom, bottom_fraction) = handle_y_from_pointer(&area, &rect, 5_000.0, 24.0);
        assert_eq!(bottom, 1040.0 - 96.0);
        assert_eq!(bottom_fraction, 1.0);
        // 副屏负 y 工作区同样正确。
        let left = WorkArea { x: -1920.0, y: -200.0, width: 1600.0, height: 900.0 };
        let left_rect = dock_collapsed_rect(&left);
        let (left_y, left_fraction) = handle_y_from_pointer(&left, &left_rect, 100.0, 10.0);
        assert_eq!(left_y, 90.0);
        assert_eq!(left_fraction, (90.0 - (-200.0)) / (900.0 - 96.0));
    }

    #[test]
    fn quick_bar_geometry_restores_visible_and_moves_resizes_within_work_area() {
        let monitors = vec![
            monitor("primary", 0.0, 0.0, 1920.0, 1040.0, true),
            monitor("left", -1920.0, 0.0, 1600.0, 900.0, false),
        ];
        // 无历史：默认 440×96 在目标屏中上部。
        let fresh = quick_bar_initial_geometry(None, &monitors, monitors.first(), None);
        assert_eq!(fresh.monitor_id, "primary");
        assert_eq!((fresh.width, fresh.height), (440.0, 96.0));
        assert_eq!(fresh.x, (1920.0 - 440.0) / 2.0);
        assert_eq!(fresh.y, (1040.0 - 96.0) * 0.22);

        // 记忆位置在左副屏：原样保留（负坐标合法）。
        let stored_left = WindowGeometry {
            monitor_id: "left".into(),
            x: -1200.0,
            y: 80.0,
            width: 520.0,
            height: 300.0,
        };
        let restored = quick_bar_initial_geometry(Some(&stored_left), &monitors, monitors.first(), None);
        assert_eq!(restored.monitor_id, "left");
        assert_eq!((restored.x, restored.y), (-1200.0, 80.0));
        assert_eq!((restored.width, restored.height), (520.0, 300.0));

        // 副屏拔出：回主屏可见范围，过小尺寸提升到最小 320×96。
        let stored_gone = WindowGeometry {
            monitor_id: "gone".into(),
            x: 3000.0,
            y: 500.0,
            width: 180.0,
            height: 60.0,
        };
        let recovered = quick_bar_initial_geometry(Some(&stored_gone), &monitors, monitors.first(), None);
        assert_eq!(recovered.monitor_id, "primary");
        assert_eq!((recovered.width, recovered.height), (320.0, 96.0));
        assert!(recovered.x >= 0.0 && recovered.x + recovered.width <= 1920.0);
        assert!(recovered.y >= 0.0 && recovered.y + recovered.height <= 1040.0);

        let work = WorkArea { x: 0.0, y: 0.0, width: 1920.0, height: 1040.0 };
        let start = DockRect { x: 100.0, y: 100.0, width: 480.0, height: 96.0 };
        // 移动越出工作区时夹回，不改变尺寸。
        let moved = compute_quick_bar_transform_rect(start, "move", "", -500.0, 2000.0, &work);
        assert_eq!((moved.x, moved.y), (0.0, 1040.0 - 96.0));
        assert_eq!((moved.width, moved.height), (480.0, 96.0));
        // 右下角缩放：不能小于 320×96，不能超过工作区。
        let shrunk = compute_quick_bar_transform_rect(start, "resize", "se", -1000.0, -1000.0, &work);
        assert_eq!((shrunk.width, shrunk.height), (320.0, 96.0));
        assert_eq!((shrunk.x, shrunk.y), (100.0, 100.0));
        let grown = compute_quick_bar_transform_rect(start, "resize", "se", 5000.0, 5000.0, &work);
        assert!(grown.width <= 1920.0 && grown.height <= 1040.0);
        // 向左上缩放超过最小尺寸时保持右/下边界固定。
        let from_nw = compute_quick_bar_transform_rect(start, "resize", "nw", -200.0, -30.0, &work);
        // 向左上扩展超出工作区左边界时夹回可见区域，右/下边界随之收缩可见范围。
        assert_eq!((from_nw.x, from_nw.y), (0.0, 70.0));
        assert_eq!((from_nw.width, from_nw.height), (680.0, 126.0));
        let clamped_nw = compute_quick_bar_transform_rect(start, "resize", "nw", 1000.0, 1000.0, &work);
        assert_eq!((clamped_nw.width, clamped_nw.height), (320.0, 96.0));
        assert_eq!((clamped_nw.x, clamped_nw.y), (100.0 + 480.0 - 320.0, 100.0 + 96.0 - 96.0));
    }

    #[test]
    fn reminder_window_rect_defaults_bottom_right_and_avoids_dock_quickbar() {
        let work = WorkArea { x: 0.0, y: 0.0, width: 1920.0, height: 1040.0 };
        let base = reminder_window_rect(&work, None, None, REMINDER_WINDOW_WIDTH, REMINDER_WINDOW_HEIGHT);
        assert_eq!((base.width, base.height), (308.0, 140.0));
        assert_eq!(base.x, 1920.0 - 308.0 - 16.0);
        assert_eq!(base.y, 1040.0 - 140.0 - 16.0);

        // 避开已展开侧栏（320 宽贴右）。
        let dock = dock_expand_rect(&work, None);
        let beside_dock = reminder_window_rect(&work, Some(dock), None, REMINDER_WINDOW_WIDTH, REMINDER_WINDOW_HEIGHT);
        assert_eq!(beside_dock.x, dock.x - 308.0 - 16.0);
        assert!(beside_dock.x + beside_dock.width <= dock.x);
        assert_eq!(beside_dock.width, 308.0);

        // 避开快捷浮窗（优先移到浮窗上方，仍限幅工作区）。
        let quick = DockRect { x: 1200.0, y: 800.0, width: 440.0, height: 96.0 };
        let avoided = reminder_window_rect(&work, Some(dock), Some(quick), REMINDER_WINDOW_WIDTH, REMINDER_WINDOW_EXPANDED_HEIGHT);
        assert!(avoided.y + avoided.height <= quick.y);
        assert!(avoided.x >= 0.0 && avoided.x + avoided.width <= 1920.0);
        assert!(avoided.y >= 0.0 && avoided.y + avoided.height <= 1040.0);

        // 负坐标副屏 + 窄工作区：始终留在工作区内。
        let small = WorkArea { x: -800.0, y: 0.0, width: 300.0, height: 200.0 };
        let clamped = reminder_window_rect(&small, None, None, REMINDER_WINDOW_WIDTH, REMINDER_WINDOW_HEIGHT);
        assert!(clamped.x >= -800.0 && clamped.x + clamped.width <= -500.0);
        assert!(clamped.y >= 0.0 && clamped.y + clamped.height <= 200.0);
    }

    #[test]
    fn idle_collapse_mode_supports_instant_and_keeps_old_manual_compatible() {
        let dir = tempdir().unwrap();
        let db = Database::open(dir.path().join("idle.db"), dir.path()).unwrap();
        assert_eq!(idle_collapse_mode(&db), IdleCollapseMode::Instant);
        db.set_setting("i1", "app.idle_collapse_sec", "\"instant\"").unwrap();
        assert_eq!(idle_collapse_mode(&db), IdleCollapseMode::Instant);
        assert_eq!(idle_collapse_timeout_ms(&db), 0);
        // 旧 0 与 "manual" 都只表示仅手动；新增立即用独立值。
        db.set_setting("i2", "app.idle_collapse_sec", "0").unwrap();
        assert_eq!(idle_collapse_mode(&db), IdleCollapseMode::Manual);
        db.set_setting("i3", "app.idle_collapse_sec", "\"manual\"").unwrap();
        assert_eq!(idle_collapse_mode(&db), IdleCollapseMode::Manual);
        db.set_setting("i4", "app.idle_collapse_sec", "\"10\"").unwrap();
        assert_eq!(idle_collapse_mode(&db), IdleCollapseMode::Delayed(10_000));

        // 旧编辑/菜单/阻塞/内容标记不再阻止离开：只有真实临时操作令牌才推迟收边。
        let idle = DockRuntime::default();
        let snapshot = snapshot_runtime(&idle);
        assert!(!snapshot.paused());
        assert!(!snapshot.editing && !snapshot.menu_open && !snapshot.has_content && !snapshot.blocking);
        let mut composing = DockRuntime::default();
        composing.begin_defer("main-dock", DockDeferKind::Composing, "ime-1");
        let snapshot = snapshot_runtime(&composing);
        assert!(snapshot.paused());
        assert!(snapshot.composing);
        assert!(!snapshot.dragging && !snapshot.blocking);
    }

    #[test]
    fn quick_bar_auto_collapse_is_independent_when_dock_collapsed_or_hidden() {
        // 主面板已收起/隐藏时，只要快捷浮窗可见仍独立判定自动收起。
        assert_eq!(
            collapse_targets_for_windows(false, true),
            vec![CollapseTarget::QuickBar]
        );
        assert!(collapse_targets_for_windows(false, false).is_empty());
        assert_eq!(
            collapse_targets_for_windows(true, true),
            vec![CollapseTarget::Dock, CollapseTarget::QuickBar]
        );

        let mut runtime = DockRuntime::default();
        runtime.note_leave_observed(1_000);
        assert_eq!(
            evaluate_auto_collapse(&mut runtime, IdleCollapseMode::Instant, 1_060, false, false),
            AutoCollapseOutcome::Request(1)
        );
        runtime.pending_collapse.as_mut().unwrap().targets =
            collapse_targets_for_windows(false, true);
        assert!(runtime.pending_has_target(1, CollapseTarget::QuickBar));
        assert!(!runtime.pending_has_target(1, CollapseTarget::Dock));
        // 请求未确认前不重复请求；确认成功后请求结束。
        assert_eq!(
            evaluate_auto_collapse(&mut runtime, IdleCollapseMode::Instant, 1_080, false, false),
            AutoCollapseOutcome::Idle
        );
        assert!(runtime.settle_target(1, CollapseTarget::QuickBar));
        assert_eq!(runtime.pending_collapse, None);

        // 失败时只结算快捷窗目标并暂停重试，窗口保留。
        runtime.note_leave_observed(2_000);
        assert_eq!(
            evaluate_auto_collapse(&mut runtime, IdleCollapseMode::Instant, 2_060, false, false),
            AutoCollapseOutcome::Request(2)
        );
        runtime.pending_collapse.as_mut().unwrap().targets =
            collapse_targets_for_windows(false, true);
        assert!(runtime.settle_target(2, CollapseTarget::QuickBar));
        runtime.suppress_retry = true;
        assert_eq!(
            evaluate_auto_collapse(&mut runtime, IdleCollapseMode::Instant, 3_000, false, false),
            AutoCollapseOutcome::Idle
        );
    }

    #[test]
    fn switching_to_another_stella_window_cancels_pending_quick_bar_collapse() {
        let mut runtime = DockRuntime::default();
        runtime.note_leave_observed(1_000);
        assert_eq!(
            evaluate_auto_collapse(&mut runtime, IdleCollapseMode::Instant, 1_060, false, false),
            AutoCollapseOutcome::Request(1)
        );
        runtime.pending_collapse.as_mut().unwrap().targets =
            collapse_targets_for_windows(false, true);
        // 切到星便签任一窗口（主面板/便签窗/原图预览/快捷窗获得焦点）都取消离开计时与请求。
        assert_eq!(
            evaluate_auto_collapse(&mut runtime, IdleCollapseMode::Instant, 1_080, true, false),
            AutoCollapseOutcome::Cancelled(1)
        );
        assert_eq!(runtime.pending_collapse, None);
        assert_eq!(runtime.away_since, None);

        // 同一请求同时覆盖主面板与快捷窗时，主面板确认后仍保留快捷窗目标等待其刷盘确认。
        runtime.note_leave_observed(5_000);
        assert_eq!(
            evaluate_auto_collapse(&mut runtime, IdleCollapseMode::Instant, 5_060, false, false),
            AutoCollapseOutcome::Request(2)
        );
        runtime.pending_collapse.as_mut().unwrap().targets =
            collapse_targets_for_windows(true, true);
        assert!(runtime.settle_target(2, CollapseTarget::Dock));
        assert!(runtime.pending_has_target(2, CollapseTarget::QuickBar));
        assert!(runtime.settle_target(2, CollapseTarget::QuickBar));
        assert_eq!(runtime.pending_collapse, None);
    }

    #[test]
    fn tray_quit_locks_vault_clears_session_and_marks_shutdown() {
        let dir = tempdir().unwrap();
        let state = AppState::initialize_with_memory_pack(
            dir.path().to_path_buf(),
            dir.path().join("missing-ocr.exe"),
            None,
            None,
        )
        .unwrap();
        let passphrase = "Correct-Horse-Battery-Staple-42";
        state
            .vault
            .init_vault(&state.db, passphrase, Some(3))
            .unwrap();
        state.vault.unlock(&state.db, passphrase, false).unwrap();
        assert!(state.vault.is_unlocked());
        assert!(!state.shutdown.load(Ordering::SeqCst));
        let locked = shutdown_for_tray_quit(&state);
        assert!(locked);
        assert!(state.shutdown.load(Ordering::SeqCst));
        assert!(!state.vault.is_unlocked());
        assert!(!shutdown_for_tray_quit(&state));
    }

    #[test]
    fn three_edge_snap_and_collapsed_rects_work_for_top_left_right() {
        let work = WorkArea {
            x: 0.0,
            y: 0.0,
            width: 1920.0,
            height: 1040.0,
        };
        // 贴近左边
        let left_win = DockRect { x: 6.0, y: 120.0, width: 320.0, height: 780.0 };
        assert_eq!(detect_snap_edge(&left_win, &work, 18.0, None), Some(DockEdge::Left));
        // 贴近右边
        let right_win = DockRect { x: 1592.0, y: 120.0, width: 320.0, height: 780.0 };
        assert_eq!(detect_snap_edge(&right_win, &work, 18.0, None), Some(DockEdge::Right));
        // 贴近顶边
        let top_win = DockRect { x: 600.0, y: 8.0, width: 320.0, height: 780.0 };
        assert_eq!(detect_snap_edge(&top_win, &work, 18.0, None), Some(DockEdge::Top));
        // 屏幕中央不吸附
        let mid_win = DockRect { x: 600.0, y: 120.0, width: 320.0, height: 780.0 };
        assert_eq!(detect_snap_edge(&mid_win, &work, 18.0, None), None);

        // 收边尺寸：左右为竖条 12x96，顶部为横条 96x12
        let left_handle = dock_collapsed_rect_for_edge(&work, DockEdge::Left, None);
        assert_eq!(left_handle.x, 0.0);
        assert_eq!(left_handle.width, DOCK_COLLAPSED_WIDTH);
        assert_eq!(left_handle.height, DOCK_COLLAPSED_HEIGHT);
        assert!(is_collapsed_dock_size(left_handle.width, left_handle.height));

        let right_handle = dock_collapsed_rect_for_edge(&work, DockEdge::Right, None);
        assert_eq!(right_handle.x, 1920.0 - DOCK_COLLAPSED_WIDTH);
        assert!(is_collapsed_dock_size(right_handle.width, right_handle.height));

        let top_handle = dock_collapsed_rect_for_edge(&work, DockEdge::Top, Some(800.0));
        assert_eq!(top_handle.y, 0.0);
        assert_eq!(top_handle.width, DOCK_COLLAPSED_HEIGHT);
        assert_eq!(top_handle.height, DOCK_COLLAPSED_WIDTH);
        assert!(is_collapsed_dock_size(top_handle.width, top_handle.height));

        // 展开尺寸：左右分别贴左右边，顶部贴顶边
        let exp_left = dock_expand_rect_for_edge(&work, DockEdge::Left, Some(340.0), None, None);
        assert_eq!(exp_left.x, 0.0);
        assert_eq!(exp_left.width, 340.0);

        let exp_top = dock_expand_rect_for_edge(&work, DockEdge::Top, Some(340.0), Some(760.0), Some(500.0));
        assert_eq!(exp_top.y, 0.0);
        assert_eq!(exp_top.x, 500.0);
        assert_eq!(exp_top.width, 340.0);
    }

    #[test]
    fn window_transition_defer_prevents_instant_collapse_while_opening_child_window() {
        let mut runtime = DockRuntime::default();
        // 模拟打开私密预览窗期间：WebView2 建窗耗时 300ms 远超 FOCUS_SETTLE_MS (60ms)，期间主面板已失焦。
        runtime.begin_defer("__system__", DockDeferKind::WindowTransition, "vault-preview-1");
        runtime.note_leave_observed(1_000);
        assert!(runtime.has_defers());
        assert_eq!(
            evaluate_auto_collapse(&mut runtime, IdleCollapseMode::Instant, 1_300, false, true),
            AutoCollapseOutcome::Idle
        );
        // 建窗完成释放 defer 并进入短暂激活宽限：在宽限内不误收边。
        runtime.end_defer("__system__", "vault-preview-1");
        runtime.reset_tracking();
        runtime.activation_pending_since = Some(1_300);
        assert!(!runtime.has_defers());
        assert_eq!(
            evaluate_auto_collapse(&mut runtime, IdleCollapseMode::Instant, 1_450, false, false),
            AutoCollapseOutcome::Idle
        );
        // 子窗口前台归属确认后立即清除宽限；此后真正点击外部应用仍立即收边。
        assert_eq!(
            evaluate_auto_collapse(&mut runtime, IdleCollapseMode::Instant, 1_500, true, false),
            AutoCollapseOutcome::Idle
        );
        assert_eq!(runtime.activation_pending_since, None);
        runtime.note_leave_observed(2_000);
        assert_eq!(
            evaluate_auto_collapse(&mut runtime, IdleCollapseMode::Instant, 2_060, false, false),
            AutoCollapseOutcome::Request(1)
        );
    }

    #[test]
    fn note_window_title_distinguishes_sticky_vs_formal_note_and_truncates() {
        assert_eq!(note_window_title("", false), "独立便签 · 星便签");
        assert_eq!(note_window_title("   ", true), "独立笔记 · 星便签");
        assert_eq!(note_window_title("周会纪要", false), "周会纪要 · 星便签");
        let long = "一二三四五六七八九十甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉";
        let formatted = note_window_title(long, true);
        assert!(formatted.ends_with("… · 星便签"));
        assert_eq!(formatted.chars().count(), 28 + "… · 星便签".chars().count());
    }
}
