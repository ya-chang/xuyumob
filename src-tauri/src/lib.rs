mod commands;
mod keystore_bridge;
mod state;
mod system_ui_bridge;

use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(keystore_bridge::init())
        .plugin(system_ui_bridge::init())
        .setup(|app| {
            let data_dir = app.path().app_data_dir()?;
            let app_state = state::init_state(&data_dir)?;
            app.manage(app_state);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::app_info,
            commands::db_status,
            commands::keystore_store,
            commands::keystore_get,
            commands::keystore_delete,
            commands::log_line,
            commands::system_insets,
        ])
        .run(tauri::generate_context!())
        .expect("error while running 絮语 Xuyu Mobile");
}