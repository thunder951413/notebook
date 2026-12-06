//! Sync protocol core for the Notebook desktop shell.
//!
//! Kept free of Tauri so the protocol can be built and tested on any host
//! (including CI runners without WebKit) against the shared fixtures in
//! `SyncContractFixtures/webdav-v4` and `SyncContractFixtures/webdav-v5`.

pub mod v5;
pub mod webdav;
