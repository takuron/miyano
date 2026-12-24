mod config;
mod controller;
mod data;
mod probe;
mod report;

use std::process::ExitCode;
use std::sync::Arc;

fn main() -> ExitCode {
    let config = match config::load() {
        Ok(config) => config,
        Err(error) => {
            eprintln!("miyanosuzu: {error}");
            return ExitCode::FAILURE;
        }
    };
    let store = Arc::new(data::SnapshotStore::default());
    controller::run(config, store)
}
