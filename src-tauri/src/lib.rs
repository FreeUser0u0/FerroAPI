pub mod cli;
pub mod codegen;
pub mod commands;
pub mod cookies;
pub mod error;
pub mod graphql;
pub mod headless;
pub mod http;
pub mod import;
pub mod loadtest;
pub mod mcp;
pub mod mock;
pub mod models;
pub mod state;
pub mod storage;
pub mod stream;
pub mod template;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(state::AppState::new())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::http::http_send,
            commands::http::http_cancel,
            commands::http::http_response_chunk,
            commands::http::http_response_save,
            commands::http::http_response_release,
            commands::cookies::cookies_list,
            commands::cookies::cookies_delete,
            commands::cookies::cookies_clear,
            commands::environment::environment_list,
            commands::environment::environment_load,
            commands::environment::environment_create,
            commands::environment::environment_save,
            commands::environment::environment_delete,
            commands::environment::environment_activate,
            commands::codegen::template_resolve,
            commands::codegen::codegen_snippet,
            commands::mock::mock_list,
            commands::mock::mock_load,
            commands::mock::mock_create,
            commands::mock::mock_save,
            commands::mock::mock_delete,
            commands::mock::mock_start,
            commands::mock::mock_stop,
            commands::mock::mock_status,
            commands::mock::mock_reload,
            commands::mock::mock_log,
            commands::mock::mock_clear_log,
            commands::settings::settings_get,
            commands::settings::settings_save,
            commands::loadtest::loadtest_start,
            commands::loadtest::loadtest_cancel,
            commands::workspace::workspace_open,
            commands::workspace::workspace_restore,
            commands::workspace::workspace_close,
            commands::workspace::workspace_tree,
            commands::workspace::workspace_create_folder,
            commands::workspace::workspace_create_request,
            commands::workspace::request_load,
            commands::workspace::request_save,
            commands::workspace::entry_delete,
            commands::workspace::workspace_rename,
            commands::workspace::workspace_duplicate,
            commands::workspace::workspace_move,
            commands::workspace::workspace_relativize,
            commands::stream::stream_ws_connect,
            commands::stream::stream_ws_send,
            commands::stream::stream_ws_close,
            commands::stream::stream_sse_connect,
            commands::stream::stream_sse_close,
            commands::stream::stream_set_auto_reconnect,
            commands::stream::stream_close_all,
            commands::import::import_preview_file,
            commands::import::import_preview_text,
            commands::import::import_apply,
            commands::import::import_cancel,
            commands::import::import_destination,
        ])
        .run(tauri::generate_context!())
        .expect("error while building tauri application");
}
