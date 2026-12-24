mod config;
mod console;
mod controller;
mod data;
mod probe;
mod report;

use std::process::ExitCode;
use std::sync::Arc;

fn main() -> ExitCode {
    let started = std::time::Instant::now();
    let config = match config::load() {
        Ok(config) => config,
        Err(error) => {
            eprintln!("miyanosuzu: {error}");
            return ExitCode::FAILURE;
        }
    };
    let store = Arc::new(data::SnapshotStore::default());
    match controller::run(config, store, started) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) if error.kind() == std::io::ErrorKind::BrokenPipe => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!(
                "miyanosuzu: Failed to write sample output: {}",
                error.kind()
            );
            ExitCode::FAILURE
        }
    }
}
