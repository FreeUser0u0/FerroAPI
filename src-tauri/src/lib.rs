pub mod commands;
pub mod error;
pub mod http;
pub mod models;
pub mod state;
pub mod storage;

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
            commands::workspace::workspace_open,
            commands::workspace::workspace_restore,
            commands::workspace::workspace_close,
            commands::workspace::workspace_tree,
            commands::workspace::workspace_create_folder,
            commands::workspace::workspace_create_request,
            commands::workspace::request_load,
            commands::workspace::request_save,
            commands::workspace::entry_delete,
        ])
        .run(tauri::generate_context!())
        .expect("error while building tauri application");
}
