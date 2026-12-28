use arma_commander_server_lib::{run_server_with_shutdown, ServerLaunchOptions};
use std::path::PathBuf;
use tokio::sync::watch;

fn parse_cli_options() -> (bool, ServerLaunchOptions) {
    let args: Vec<String> = std::env::args().collect();
    let is_service = args.iter().any(|a| a.eq_ignore_ascii_case("--service"));

    let mut port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(3000);

    let mut data_dir = std::env::var("ARMA_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| {
            // Default to shared ProgramData path when running as Windows Service, or local folder otherwise
            if is_service {
                PathBuf::from("C:\\ProgramData\\ArmaCommanderServer")
            } else {
                PathBuf::from("arma-commander-data")
            }
        });

    let mut i = 1;
    while i < args.len() {
        if args[i] == "--port" && i + 1 < args.len() {
            if let Ok(p) = args[i + 1].parse::<u16>() {
                port = p;
            }
            i += 2;
            continue;
        }
        if args[i] == "--data-dir" && i + 1 < args.len() {
            data_dir = PathBuf::from(&args[i + 1]);
            i += 2;
            continue;
        }
        i += 1;
    }

    let updates_dir = std::env::var("ARMA_UPDATES_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| data_dir.join("updates-storage"));

    (
        is_service,
        ServerLaunchOptions {
            port,
            data_dir,
            updates_dir,
        },
    )
}

#[cfg(windows)]
mod win_service {
    use super::*;
    use std::ffi::OsString;
    use std::time::Duration;
    use windows_service::service::{
        ServiceControl, ServiceControlAccept, ServiceExitCode, ServiceState, ServiceStatus,
        ServiceType,
    };
    use windows_service::service_control_handler::{self, ServiceControlHandlerResult};
    use windows_service::{define_windows_service, service_dispatcher};

    pub const SERVICE_NAME: &str = "ArmaCommanderServer";

    define_windows_service!(ffi_service_main, service_main);

    pub fn run_as_windows_service() -> Result<(), windows_service::Error> {
        service_dispatcher::start(SERVICE_NAME, ffi_service_main)
    }

    fn service_main(_arguments: Vec<OsString>) {
        let (_, opts) = parse_cli_options();
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let event_handler = move |control_event| -> ServiceControlHandlerResult {
            match control_event {
                ServiceControl::Stop | ServiceControl::Shutdown => {
                    let _ = shutdown_tx.send(true);
                    ServiceControlHandlerResult::NoError
                }
                ServiceControl::Interrogate => ServiceControlHandlerResult::NoError,
                _ => ServiceControlHandlerResult::NotImplemented,
            }
        };

        let Ok(status_handle) = service_control_handler::register(SERVICE_NAME, event_handler) else {
            return;
        };

        let _ = status_handle.set_service_status(ServiceStatus {
            service_type: ServiceType::OWN_PROCESS,
            current_state: ServiceState::Running,
            controls_accepted: ServiceControlAccept::STOP | ServiceControlAccept::SHUTDOWN,
            exit_code: ServiceExitCode::Win32(0),
            checkpoint: 0,
            wait_hint: Duration::default(),
            process_id: None,
        });

        let rt = tokio::runtime::Runtime::new().expect("tokio runtime");
        let _ = rt.block_on(run_server_with_shutdown(opts, shutdown_rx));
        rt.shutdown_timeout(Duration::from_secs(2));

        let _ = status_handle.set_service_status(ServiceStatus {
            service_type: ServiceType::OWN_PROCESS,
            current_state: ServiceState::Stopped,
            controls_accepted: ServiceControlAccept::empty(),
            exit_code: ServiceExitCode::Win32(0),
            checkpoint: 0,
            wait_hint: Duration::default(),
            process_id: None,
        });
    }
}

fn main() {
    let (is_service, opts) = parse_cli_options();

    #[cfg(windows)]
    if is_service {
        if let Err(e) = win_service::run_as_windows_service() {
            eprintln!("Windows Service dispatcher error: {e}");
            std::process::exit(1);
        }
        return;
    }

    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "arma_commander_server=info".into()),
        )
        .try_init();

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let rt = tokio::runtime::Runtime::new().expect("tokio runtime");
    rt.block_on(async move {
        let ctrl_c_tx = shutdown_tx.clone();
        tokio::spawn(async move {
            let _ = tokio::signal::ctrl_c().await;
            let _ = ctrl_c_tx.send(true);
        });
        if let Err(e) = run_server_with_shutdown(opts, shutdown_rx).await {
            eprintln!("Server error: {e}");
            std::process::exit(1);
        }
    });
    rt.shutdown_timeout(std::time::Duration::from_secs(2));
}
