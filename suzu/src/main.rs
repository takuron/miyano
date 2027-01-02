mod config;
mod console;
mod controller;
mod data;
mod probe;
mod protocol;
mod report;
mod transport;

use std::process::ExitCode;
use std::sync::Arc;

fn main() -> ExitCode {
    let started = std::time::Instant::now();
    let mut args = std::env::args_os().skip(1);
    if let (Some(flag), None) = (args.next(), args.next()) {
        if flag == "--help" {
            println!("{}", config::USAGE);
            return ExitCode::SUCCESS;
        }
        if flag == "--version" {
            println!(
                "miyanosuzu {} {} {}",
                env!("CARGO_PKG_VERSION"),
                std::env::consts::OS,
                std::env::consts::ARCH
            );
            return ExitCode::SUCCESS;
        }
    }
    let (config, action) = match config::load() {
        Ok(config) => config,
        Err(error) => {
            eprintln!("miyanosuzu: {error}");
            return ExitCode::FAILURE;
        }
    };
    let store = Arc::new(data::SnapshotStore::default());
    if action != config::Action::Run {
        return match once(config, action, store, started) {
            Ok(()) => ExitCode::SUCCESS,
            Err(message) => {
                eprintln!("miyanosuzu: {message}");
                ExitCode::FAILURE
            }
        };
    }
    match controller::run(config, store, started) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) if error.kind() == std::io::ErrorKind::BrokenPipe => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("miyanosuzu: Controller error: {}", error.kind());
            ExitCode::FAILURE
        }
    }
}

fn once(
    config: config::Config,
    action: config::Action,
    store: Arc<data::SnapshotStore>,
    started: std::time::Instant,
) -> Result<(), &'static str> {
    use config::Action;
    match action {
        Action::Check => println!("Configuration valid. Boards: {}", config.boards.len()),
        Action::Status => {
            let path = config.status_file.ok_or("Status file is disabled.")?;
            probe::status::read(&path)
                .map_err(|_| "Cannot read status file.")?
                .ok_or("Invalid status file.")?;
            println!("Status file valid.");
        }
        Action::Interfaces => {
            for (name, selected) in
                probe::list_interfaces(&config.network).ok_or("Cannot enumerate interfaces.")?
            {
                println!("[{}] {name}", if selected { "x" } else { " " });
            }
        }
        Action::Once => {
            let mut sampling = controller::Sampling::new(
                config.interval,
                config.network,
                config.status_file,
                Arc::clone(&store),
                started,
            );
            if !sampling.tick(std::time::Duration::ZERO) {
                return Err("No sample available.");
            }
            console::write_snapshot(std::io::stdout().lock(), started.elapsed(), &store.latest())
                .map_err(|_| "Cannot print sample.")?;
        }
        Action::Test => {
            if config.boards.is_empty() {
                return Err("No boards configured.");
            }
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .map_err(|_| "Cannot start diagnostic runtime.")?;
            if !runtime.block_on(controller::test_boards(&config.boards)) {
                return Err("Board check failed.");
            }
        }
        Action::Run => unreachable!(),
    }
    Ok(())
}
