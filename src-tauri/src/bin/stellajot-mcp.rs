//! 轻量控制台 MCP 宿主：`stellajot-mcp [--data-dir <path>]`
//!
//! 通过标准输入输出与 Claude Desktop / Cursor / Codex / T3 Code 等 MCP 宿主通信。
//! 访问令牌来自环境变量 `STELLAJOT_MCP_TOKEN`（或 `--token <token>` 启动参数）。
//! 本程序不启动 GUI、不联网，只访问本机 SQLite 数据库。

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let data_dir = stellajot_lib::mcp::server::parse_data_dir_arg(&args);
    let code = stellajot_lib::mcp::server::run_stdio_from_env(data_dir.as_deref());
    std::process::exit(code);
}
