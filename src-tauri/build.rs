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

/// 严格校验 `vX.Y.Z` 标签格式（三段非负整数，剥离前导 `v` 后返回 `X.Y.Z`）。
fn parse_strict_release_tag(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let rest = trimmed.strip_prefix('v')?;
    let mut parts = rest.split('.');
    let major = parts.next()?;
    let minor = parts.next()?;
    let patch = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    if [major, minor, patch]
        .iter()
        .all(|seg| !seg.is_empty() && seg.bytes().all(|b| b.is_ascii_digit()))
    {
        Some(rest.to_string())
    } else {
        None
    }
}

fn main() {
    let manifest_dir = std::env::var("CARGO_MANIFEST_DIR").unwrap_or_else(|_| ".".to_string());
    let repo_root = Path::new(&manifest_dir)
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| Path::new(&manifest_dir).to_path_buf());

    // v0.2 §6.2 统一版本规则：
    // - 正式构建：仅接受严格 vX.Y.Z 标签且工作区干净，版本号为 X.Y.Z；
    // - 非正式发包的开发/CI 构建：统一采用 <Cargo基准版本>-dev.<短提交SHA>。
    println!("cargo:rerun-if-changed=../.git/HEAD");
    println!("cargo:rerun-if-changed=../.git/index");
    println!("cargo:rerun-if-env-changed=TAURI_CONFIG");
    println!("cargo:rerun-if-env-changed=STELLAJOT_RELEASE_TAG");
    println!("cargo:rerun-if-env-changed=STELLAJOT_COMMIT_COUNT");

    let commit_count = if let Some(count) = git_output(&repo_root, &["rev-list", "--count", "HEAD"])
    {
        let shallow = git_output(&repo_root, &["rev-parse", "--is-shallow-repository"])
            .map(|value| value == "true")
            .unwrap_or(false);
        if shallow {
            panic!(
                "Git 仓库是浅克隆，无法取得完整提交历史。请先执行 `git fetch --unshallow` 再构建。"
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
    let full_commit = git_output(&repo_root, &["rev-parse", "HEAD"])
        .unwrap_or_else(|| commit.clone());
    let dirty = git_output(&repo_root, &["status", "--porcelain"])
        .map(|status| !status.trim().is_empty())
        .unwrap_or(true);

    let env_tag = std::env::var("STELLAJOT_RELEASE_TAG")
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());

    let resolved_release = if let Some(tag) = env_tag {
        let semver = parse_strict_release_tag(&tag).unwrap_or_else(|| {
            panic!("STELLAJOT_RELEASE_TAG 必须为严格的 vX.Y.Z 格式，收到：{tag}");
        });
        if dirty {
            panic!("正式发版构建要求工作区完全干净，拒绝带未提交改动打包：{tag}");
        }
        if let Some(tag_sha) =
            git_output(&repo_root, &["rev-parse", "--verify", &format!("refs/tags/{tag}^{{commit}}")])
        {
            if tag_sha != full_commit {
                panic!(
                    "标签 {tag} 指向提交 {tag_sha} 与当前检出提交 {full_commit} 不一致"
                );
            }
        }
        Some((tag, semver))
    } else if !dirty {
        git_output(&repo_root, &["describe", "--tags", "--exact-match", "HEAD"])
            .and_then(|tag| parse_strict_release_tag(&tag).map(|semver| (tag, semver)))
    } else {
        None
    };

    let pkg_version = std::env::var("CARGO_PKG_VERSION").unwrap_or_else(|_| "0.2.0".to_string());
    let (base_version, version, release_tag, display) = match resolved_release {
        Some((tag, semver)) => {
            let display = format!("{semver}（{commit}）");
            (semver.clone(), semver, tag, display)
        }
        None => {
            let dev_version = format!("{pkg_version}-dev.{commit}");
            let display = if dirty {
                format!("{dev_version}（开发版 · 未提交改动）")
            } else {
                format!("{dev_version}（开发版）")
            };
            (pkg_version, dev_version, String::new(), display)
        }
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
    println!("cargo:rustc-env=STELLAJOT_RELEASE_TAG={release_tag}");
    println!("cargo:rustc-env=STELLAJOT_VERSION_DIRTY={dirty}");
    println!("cargo:rustc-env=STELLAJOT_COMMIT={commit}");
    println!("cargo:rustc-env=STELLAJOT_FULL_COMMIT={full_commit}");
    println!("cargo:rustc-env=STELLAJOT_COMMIT_COUNT={commit_count}");
    println!("cargo:rustc-env=STELLAJOT_VERSION_DISPLAY={display}");

    tauri_build::build()
}
