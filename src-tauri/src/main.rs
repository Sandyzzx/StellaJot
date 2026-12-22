#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|arg| arg == "--mcp") {
        // 第四阶段：MCP stdio 模式不启动 GUI、不抢单实例锁，只打开本地数据目录后直接服务。
        let data_dir = stellajot_lib::mcp::server::parse_data_dir_arg(&args);
        let code = stellajot_lib::mcp::server::run_stdio_from_env(data_dir.as_deref());
        std::process::exit(code);
    }
    stellajot_lib::run();
}
