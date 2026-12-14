pub mod commands;
pub mod error;
pub mod http;
pub mod models;
pub mod state;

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
        ])
        .run(tauri::generate_context!())
        .expect("error while building tauri application");
}
