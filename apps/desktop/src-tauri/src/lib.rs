mod keychain;
mod local_gateway;
mod network;

use local_gateway::LocalGatewayState;
use tauri::{Manager, RunEvent};

pub fn run() {
    tauri::Builder::default()
        .manage(LocalGatewayState::default())
        .invoke_handler(tauri::generate_handler![
            keychain::read_bearer,
            keychain::write_bearer,
            keychain::read_remote_profile,
            keychain::write_remote_profile,
            keychain::delete_remote_profile,
            local_gateway::start_local_gateway,
            local_gateway::stop_local_gateway,
            local_gateway::get_local_gateway_status,
            network::open_external_url,
        ])
        .build(tauri::generate_context!())
        .expect("Hachimi 无法启动")
        .run(|app, event| {
            if matches!(event, RunEvent::Exit) {
                app.state::<LocalGatewayState>().shutdown();
            }
        });
}
