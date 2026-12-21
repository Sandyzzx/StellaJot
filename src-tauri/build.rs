use std::path::Path;
use std::process::Command;

fn git_output(repo: &Path, args: &[&str]) -> Option<String> {
    let output = Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(args)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

fn main() {
    let manifest_dir = std::env::var("CARGO_MANIFEST_DIR").unwrap_or_else(|_| ".".to_string());
    let repo_root = Path::new(&manifest_dir)
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| Path::new(&manifest_dir).to_path_buf());

    // 版本号统一由 Git 完整历史计算：0.1.<git rev-list --count HEAD>。
    // 脏工作区用 -dev 预发布标识，正式包需在干净工作区打包。浅克隆必须补齐历史。
    println!("cargo:rerun-if-changed=../.git/HEAD");
    println!("cargo:rerun-if-changed=../.git/index");
    println!("cargo:rerun-if-env-changed=TAURI_CONFIG");
    println!("cargo:rerun-if-env-changed=STELLAJOT_COMMIT_COUNT");

    let commit_count = if let Some(count) = git_output(&repo_root, &["rev-list", "--count", "HEAD"]) {
        let shallow = git_output(&repo_root, &["rev-parse", "--is-shallow-repository"])
            .map(|value| value == "true")
            .unwrap_or(false);
        if shallow {
            panic!(
                "Git 仓库是浅克隆，无法取得完整提交历史。请先执行 `git fetch --unshallow` 再构建（版本号规则 0.1.<提交总数>）。"
            );
        }
        count.parse::<u64>().unwrap_or_else(|_| {
            panic!("无法解析 git rev-list --count HEAD 输出：{count}");
        })
    } else {
        std::env::var("STELLAJOT_COMMIT_COUNT")
            .ok()
            .and_then(|value| value.trim().parse::<u64>().ok())
            .unwrap_or(1)
    };
    let commit = git_output(&repo_root, &["rev-parse", "--short=7", "HEAD"])
        .unwrap_or_else(|| "unknown".to_string());
    let dirty = git_output(&repo_root, &["status", "--porcelain"])
        .map(|status| !status.trim().is_empty())
        .unwrap_or(true);

    let base_version = format!("0.1.{commit_count}");
    let version = if dirty {
        format!("{base_version}-dev")
    } else {
        base_version.clone()
    };
    let display = if dirty {
        format!("{base_version}（开发版 · {commit}）")
    } else {
        format!("{base_version}（{commit}）")
    };

    // 把版本注入 Tauri 配置（Windows 文件属性、应用元数据与 Tauri context 共用同一构建值）。
    let mut config = std::env::var("TAURI_CONFIG")
        .ok()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default();
    config.insert("version".to_string(), serde_json::Value::String(version.clone()));
    let merged = serde_json::Value::Object(config).to_string();
    std::env::set_var("TAURI_CONFIG", &merged);
    println!("cargo:rustc-env=TAURI_CONFIG={merged}");

    println!("cargo:rustc-env=STELLAJOT_VERSION={version}");
    println!("cargo:rustc-env=STELLAJOT_BASE_VERSION={base_version}");
    println!("cargo:rustc-env=STELLAJOT_VERSION_DIRTY={dirty}");
    println!("cargo:rustc-env=STELLAJOT_COMMIT={commit}");
    println!("cargo:rustc-env=STELLAJOT_COMMIT_COUNT={commit_count}");
    println!("cargo:rustc-env=STELLAJOT_VERSION_DISPLAY={display}");

    tauri_build::build()
}
