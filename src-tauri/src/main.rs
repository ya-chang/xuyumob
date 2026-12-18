// 发布包不弹 Windows 控制台窗口（仅桌面调试构建；Android 无影响）
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    xuyumob_lib::run()
}