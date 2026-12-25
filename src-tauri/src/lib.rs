mod app_bridge;
mod backup_bridge;
mod chat_bridge;
mod commands;
mod desktop_bridge;
mod friend_bridge;
mod keystore_bridge;
mod m9_bridge;
mod plugin_bridge;
mod provider_bridge;
mod social_bridge;
mod state;
mod system_ui_bridge;
mod update_bridge;

use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    state::install_panic_hook();
    tauri::Builder::default()
        .plugin(app_bridge::init_lock())
        .plugin(app_bridge::init_notify())
        .plugin(app_bridge::init_update())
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
            commands::log_tail,
            commands::system_insets,
            commands::system_set_appearance,
            commands::theme_bg_save,
            commands::theme_bg_remove,
            commands::theme_bg_load,
            backup_bridge::backup_stats,
            backup_bridge::backup_scan,
            backup_bridge::backup_export,
            backup_bridge::backup_preview,
            backup_bridge::backup_import,
            backup_bridge::backup_auto_run,
            backup_bridge::backup_snapshot_list,
            backup_bridge::backup_rollback,
            backup_bridge::backup_upload_begin,
            backup_bridge::backup_upload_chunk,
            backup_bridge::backup_upload_abort,
            backup_bridge::backup_preview_upload,
            backup_bridge::backup_import_upload,
            desktop_bridge::desktop_preview,
            desktop_bridge::desktop_import,
            desktop_bridge::desktop_export,
            update_bridge::update_check,
            update_bridge::update_download,
            update_bridge::update_verify_signature,
            update_bridge::update_install,
            app_bridge::app_lock_set_config,
            app_bridge::app_lock_auth,
            app_bridge::app_notify_post,
            app_bridge::app_notify_request,
            app_bridge::app_notify_granted,
            provider_bridge::provider_list,
            provider_bridge::provider_save,
            provider_bridge::provider_usage,
            provider_bridge::provider_delete,
            provider_bridge::provider_test,
            provider_bridge::provider_models,
            provider_bridge::provider_fetch_models,
            provider_bridge::provider_probe,
            provider_bridge::friend_bind_model,
            provider_bridge::friends_unbound,
            provider_bridge::setting_get,
            provider_bridge::setting_set,
            friend_bridge::friend_list,
            friend_bridge::friend_get,
            friend_bridge::friend_save,
            friend_bridge::friend_save_lorebook,
            friend_bridge::friend_save_full,
            friend_bridge::friend_name_exists,
            friend_bridge::friend_delete,
            friend_bridge::friend_set_group,
            friend_bridge::chara_parse,
            friend_bridge::chara_export,
            friend_bridge::chara_export_scan,
            chat_bridge::chat_init,
            chat_bridge::chat_messages,
            chat_bridge::chat_delete_message,
            chat_bridge::chat_send,
            chat_bridge::chat_stop,
            chat_bridge::chat_retry,
            chat_bridge::chat_compress,
            social_bridge::conversation_list,
            social_bridge::conversation_set_flags,
            social_bridge::conversation_mark_read,
            social_bridge::conversation_set_draft,
            social_bridge::conversation_clear,
            social_bridge::conversation_delete,
            social_bridge::data_wipe_all,
            plugin_bridge::plugin_install,
            plugin_bridge::plugin_inspect,
            plugin_bridge::plugin_uninstall,
            plugin_bridge::plugin_list,
            plugin_bridge::plugin_set_enabled,
            plugin_bridge::plugin_emoji_images,
            plugin_bridge::plugin_prompt_entries,
            plugin_bridge::plugin_theme_variables,
            plugin_bridge::plugin_registry_fetch,
            plugin_bridge::plugin_download,
            plugin_bridge::message_send_emoji,
            social_bridge::search_all,
            social_bridge::message_friend,
            social_bridge::moment_list,
            social_bridge::moment_get,
            social_bridge::moment_save,
            social_bridge::moment_delete,
            social_bridge::moment_count,
            social_bridge::relation_stats,
            social_bridge::global_stats,
            social_bridge::me_profile_get,
            social_bridge::me_profile_set,
            m9_bridge::memory_stats,
            m9_bridge::memory_anchor_add,
            m9_bridge::memory_anchor_delete,
            m9_bridge::memory_anchor_clear,
            m9_bridge::memory_entries,
            m9_bridge::memory_entry_update,
            m9_bridge::memory_entry_delete,
            m9_bridge::memory_regenerate_summary,
            m9_bridge::memory_clear_layers,
            m9_bridge::context_usage,
            m9_bridge::prompt_pack_list,
            m9_bridge::prompt_pack_save,
            m9_bridge::prompt_pack_delete,
            m9_bridge::prompt_pack_reorder,
            m9_bridge::prompt_pack_set_enabled,
            m9_bridge::group_list,
            m9_bridge::group_ensure,
            m9_bridge::group_rename,
            m9_bridge::group_delete,
            m9_bridge::moment_set_visibility,
            m9_bridge::moment_comment_list,
            m9_bridge::moment_comment_add,
            m9_bridge::moment_comment_delete,
            m9_bridge::moment_like_toggle,
            m9_bridge::moment_social,
            m9_bridge::token_budget,
            m9_bridge::token_budget_set,
            m9_bridge::local_usage,
            m9_bridge::message_send_attachment,
            m9_bridge::friend_pack_estimate,
            m9_bridge::friend_pack_scan,
            m9_bridge::friend_pack_export,
            m9_bridge::friend_pack_preview,
            m9_bridge::friend_pack_import,
            m9_bridge::friend_pack_preview_upload,
            m9_bridge::friend_pack_import_upload,
        ])
        .run(tauri::generate_context!())
        .expect("error while running 絮语 Xuyu Mobile");
}