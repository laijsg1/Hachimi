mod directory_picker;
mod agy_install;
mod command_output;
mod downloads;
mod i18n;
mod keychain;
mod local_gateway;
mod network;
mod system_proxy;
mod tailscale;
mod tailscale_install;
mod tailscale_status;
mod updater;
mod widget_host;

use local_gateway::LocalGatewayState;
use tailscale::TailscaleState;
use tauri::{Manager, RunEvent};

pub fn builder_for(config: &tauri::Config) -> tauri::Builder<tauri::Wry> {
    let mut app_builder = tauri::Builder::default()
        .register_uri_scheme_protocol(widget_host::WIDGET_HOST_SCHEME, |_ctx, request| {
            widget_host::handle_request(request)
        })
        .plugin(tauri_plugin_process::init())
        .manage(i18n::LocaleState::default())
        .manage(LocalGatewayState::default())
        .manage(TailscaleState::default())
        .invoke_handler(tauri::generate_handler![
            i18n::set_locale,
            keychain::read_bearer,
            keychain::write_bearer,
            keychain::read_remote_profile,
            keychain::write_remote_profile,
            keychain::delete_remote_profile,
            local_gateway::start_local_gateway,
            local_gateway::stop_local_gateway,
            local_gateway::get_local_gateway_status,
            network::open_external_url,
            directory_picker::pick_directory,
            downloads::save_download_file,
            agy_install::install_agy,
            tailscale::setup_tailscale,
            updater::check_app_update,
            updater::install_app_update,
        ]);
    if updater::is_configured(config) {
        app_builder = app_builder.plugin(tauri_plugin_updater::Builder::new().build());
    }
    app_builder
}

pub fn builder() -> tauri::Builder<tauri::Wry> {
    builder_for(context().config())
}

pub fn context() -> tauri::Context<tauri::Wry> {
    tauri::generate_context!()
}

pub fn shutdown_states(app: &tauri::AppHandle) {
    app.state::<LocalGatewayState>().shutdown();
    app.state::<TailscaleState>().shutdown();
}

pub fn run() {
    let app_context = context();
    builder_for(app_context.config())
        .build(app_context)
        .expect("Hachimi failed to start")
        .run(|app, event| {
            if matches!(event, RunEvent::Exit) {
                shutdown_states(app);
            }
        });
}
