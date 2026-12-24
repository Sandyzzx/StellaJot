//! 构建期注入的统一版本信息（与 build.rs 的 Version 规则同源）。

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AppVersion {
    /// 完整构建版本（正式版为 X.Y.Z，开发态为 X.Y.Z-dev.<commit>）。
    pub version: &'static str,
    /// 纯数字补丁基线 X.Y.Z。
    pub base_version: &'static str,
    /// 工作区是否包含未提交改动。
    pub dirty: bool,
    /// 短提交 SHA。
    pub commit: &'static str,
}

pub fn current() -> AppVersion {
    AppVersion {
        version: env!("STELLAJOT_VERSION"),
        base_version: env!("STELLAJOT_BASE_VERSION"),
        dirty: env!("STELLAJOT_VERSION_DIRTY") == "true",
        commit: env!("STELLAJOT_COMMIT"),
    }
}
