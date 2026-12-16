//! Recursive workspace watcher with debouncing and echo suppression.

use std::collections::{BTreeSet, HashMap};
use std::ffi::OsStr;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use notify::{Config, Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

use crate::models::workspace::WorkspaceChanged;
use crate::storage::WATCH_DEBOUNCE;
use crate::storage::atomic::hash_bytes;
use crate::storage::naming::is_request_file_name;

const IDLE_POLL: Duration = Duration::from_millis(100);

struct WriteRecord {
    hash: String,
    recorded: Instant,
}

struct DeleteRecord {
    prefix: String,
    recorded: Instant,
}

struct RenameRecord {
    from: String,
    to: String,
    recorded: Instant,
}

#[derive(Default)]
struct SuppressionState {
    writes: HashMap<String, WriteRecord>,
    deletes: Vec<DeleteRecord>,
    renames: Vec<RenameRecord>,
}

impl SuppressionState {
    fn prune(&mut self, window: Duration) {
        self.writes
            .retain(|_, record| record.recorded.elapsed() <= window);
        self.deletes
            .retain(|record| record.recorded.elapsed() <= window);
        self.renames
            .retain(|record| record.recorded.elapsed() <= window);
    }
}

/// Remembers recent FerroAPI writes and deletes so the watcher can ignore their
/// filesystem echoes.
pub struct EchoSuppression {
    root: PathBuf,
    window: Duration,
    state: Mutex<SuppressionState>,
}

impl EchoSuppression {
    /// Create a suppression map for a canonical workspace root.
    pub fn new(root: impl Into<PathBuf>, window: Duration) -> Self {
        Self {
            root: root.into(),
            window,
            state: Mutex::new(SuppressionState::default()),
        }
    }

    /// Record a file write. Call this before persisting the new bytes.
    pub fn record_write(&self, relative: &str, hash: &str) {
        let mut state = self.state.lock();
        state.prune(self.window);
        state.writes.insert(
            relative.to_owned(),
            WriteRecord {
                hash: hash.to_owned(),
                recorded: Instant::now(),
            },
        );
    }

    /// Record a delete. Call this before moving the entry to the trash.
    pub fn record_delete(&self, relative: &str) {
        let mut state = self.state.lock();
        state.prune(self.window);
        state.deletes.push(DeleteRecord {
            prefix: relative.to_owned(),
            recorded: Instant::now(),
        });
    }

    /// Record a rename or move. Both the old and new prefixes are suppressed.
    pub fn record_rename(&self, from: &str, to: &str) {
        let mut state = self.state.lock();
        state.prune(self.window);
        state.renames.push(RenameRecord {
            from: from.to_owned(),
            to: to.to_owned(),
            recorded: Instant::now(),
        });
    }

    /// Whether a watcher path is the echo of a recent FerroAPI operation.
    ///
    /// A write is only suppressed while the on-disk hash still matches the hash we
    /// wrote; a mismatch clears the record so an external edit is emitted.
    pub fn is_suppressed(&self, relative: &str) -> bool {
        let mut state = self.state.lock();
        state.prune(self.window);
        if let Some(record) = state.writes.get(relative) {
            let still_ours = fs::read(self.root.join(relative))
                .ok()
                .is_some_and(|bytes| hash_bytes(&bytes) == record.hash);
            if still_ours {
                return true;
            }
            state.writes.remove(relative);
        }
        state
            .deletes
            .iter()
            .any(|record| is_same_or_child(relative, &record.prefix))
            || state.renames.iter().any(|record| {
                is_same_or_child(relative, &record.from) || is_same_or_child(relative, &record.to)
            })
    }
}

fn is_same_or_child(path: &str, prefix: &str) -> bool {
    path.strip_prefix(prefix)
        .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

/// One recursive watcher plus its debounce thread.
///
/// Dropping the value cancels the worker and stops the native watcher, so a
/// workspace switch never leaks a watch or a thread.
pub struct WorkspaceWatcher {
    cancel: CancellationToken,
    watcher: Option<RecommendedWatcher>,
    worker: Option<JoinHandle<()>>,
}

impl WorkspaceWatcher {
    /// Start watching a canonical workspace root.
    ///
    /// Watcher failures are logged and leave a disabled watcher instead of
    /// failing the workspace open. Filesystem events reach `sink` after the
    /// debounce window, with workspace-relative `/` paths.
    pub fn start<F>(root: PathBuf, suppression: Arc<EchoSuppression>, sink: F) -> Self
    where
        F: Fn(WorkspaceChanged) + Send + 'static,
    {
        let cancel = CancellationToken::new();
        let (sender, receiver) = mpsc::channel::<String>();
        let watch_root = root.clone();
        let handler = move |result: notify::Result<Event>| match result {
            Ok(event) => {
                if matches!(event.kind, EventKind::Access(_)) {
                    return;
                }
                for absolute in event.paths {
                    let Some(relative) = normalize_event_path(&watch_root, &absolute) else {
                        continue;
                    };
                    if !should_emit(&absolute) {
                        continue;
                    }
                    if sender.send(relative).is_err() {
                        break;
                    }
                }
            }
            Err(error) => log::warn!("Workspace watcher reported an error: {error}"),
        };
        let mut watcher =
            match RecommendedWatcher::new(handler, Config::default().with_follow_symlinks(false)) {
                Ok(watcher) => watcher,
                Err(error) => {
                    log::error!("Failed to create the workspace watcher: {error}");
                    return Self::disabled(cancel);
                }
            };
        if let Err(error) = watcher.watch(&root, RecursiveMode::Recursive) {
            log::error!("Failed to watch the workspace folder: {error}");
            return Self::disabled(cancel);
        }
        let worker_cancel = cancel.clone();
        let worker = spawn_worker(receiver, suppression, worker_cancel, sink);
        Self {
            cancel,
            watcher: Some(watcher),
            worker,
        }
    }

    fn disabled(cancel: CancellationToken) -> Self {
        Self {
            cancel,
            watcher: None,
            worker: None,
        }
    }
}

impl Drop for WorkspaceWatcher {
    fn drop(&mut self) {
        self.cancel.cancel();
        self.watcher.take();
        if let Some(worker) = self.worker.take()
            && worker.join().is_err()
        {
            log::warn!("Workspace watcher thread panicked");
        }
    }
}

fn spawn_worker<F>(
    receiver: Receiver<String>,
    suppression: Arc<EchoSuppression>,
    cancel: CancellationToken,
    sink: F,
) -> Option<JoinHandle<()>>
where
    F: Fn(WorkspaceChanged) + Send + 'static,
{
    let builder = thread::Builder::new().name("ferroapi-workspace-watcher".to_owned());
    match builder.spawn(move || debounce_loop(&receiver, &suppression, &cancel, &sink)) {
        Ok(handle) => Some(handle),
        Err(error) => {
            log::error!("Failed to start the workspace watcher thread: {error}");
            None
        }
    }
}

fn debounce_loop<F>(
    receiver: &Receiver<String>,
    suppression: &EchoSuppression,
    cancel: &CancellationToken,
    sink: &F,
) where
    F: Fn(WorkspaceChanged),
{
    let mut pending: BTreeSet<String> = BTreeSet::new();
    let mut last_event: Option<Instant> = None;
    loop {
        if cancel.is_cancelled() {
            break;
        }
        let timeout = if pending.is_empty() {
            IDLE_POLL
        } else {
            let quiet_for = last_event.map_or(Duration::ZERO, |instant| instant.elapsed());
            WATCH_DEBOUNCE
                .saturating_sub(quiet_for)
                .max(Duration::from_millis(10))
        };
        match receiver.recv_timeout(timeout) {
            Ok(path) => {
                if !suppression.is_suppressed(&path) {
                    pending.insert(path);
                }
                last_event = Some(Instant::now());
            }
            Err(RecvTimeoutError::Timeout) => {
                let quiet = last_event.is_some_and(|instant| instant.elapsed() >= WATCH_DEBOUNCE);
                if !pending.is_empty() && quiet {
                    let paths: Vec<String> = std::mem::take(&mut pending).into_iter().collect();
                    sink(WorkspaceChanged { paths });
                    last_event = None;
                }
            }
            Err(RecvTimeoutError::Disconnected) => break,
        }
    }
}

fn normalize_event_path(root: &Path, absolute: &Path) -> Option<String> {
    let relative = absolute.strip_prefix(root).ok()?;
    let mut segments = Vec::new();
    for component in relative.components() {
        match component {
            Component::Normal(value) => {
                let name = value.to_str()?;
                if is_ignored_name(name) {
                    return None;
                }
                segments.push(name);
            }
            Component::CurDir => {}
            _ => return None,
        }
    }
    if segments.is_empty() {
        None
    } else {
        Some(segments.join("/"))
    }
}

fn is_ignored_name(name: &str) -> bool {
    name.starts_with('.')
        || name.eq_ignore_ascii_case("node_modules")
        || name.eq_ignore_ascii_case("target")
        || name.eq_ignore_ascii_case("dist")
        || name.ends_with(".tmp")
        || name.ends_with('~')
}

fn should_emit(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(OsStr::to_str) else {
        return false;
    };
    if is_request_file_name(name) {
        return true;
    }
    match fs::symlink_metadata(path) {
        Ok(metadata) => metadata.is_dir(),
        // A removed entry cannot be inspected, so it may have been a folder.
        // Emit it and let the tree scan decide what is left; hidden and
        // temporary names were already filtered out.
        Err(_) => true,
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::{EchoSuppression, is_same_or_child, should_emit};
    use crate::storage::atomic::hash_bytes;

    #[test]
    fn delete_suppression_matches_exact_paths_and_children() {
        assert!(is_same_or_child("folder", "folder"));
        assert!(is_same_or_child("folder/request.ferro.json", "folder"));
        assert!(!is_same_or_child("folder2", "folder"));
        assert!(!is_same_or_child("folder2/request.ferro.json", "folder"));
    }

    #[test]
    fn write_suppression_requires_the_recorded_hash() {
        let directory = tempfile::tempdir().expect("tempdir");
        let path = directory.path().join("request.ferro.json");
        std::fs::write(&path, b"first").expect("write");
        let suppression = EchoSuppression::new(directory.path(), Duration::from_secs(3));
        suppression.record_write("request.ferro.json", &hash_bytes(b"first"));
        assert!(suppression.is_suppressed("request.ferro.json"));
        assert!(suppression.is_suppressed("request.ferro.json"));

        std::fs::write(&path, b"external").expect("write");
        assert!(!suppression.is_suppressed("request.ferro.json"));
        assert!(!suppression.is_suppressed("request.ferro.json"));
    }

    #[test]
    fn removed_paths_are_emitted_but_existing_non_request_files_are_not() {
        let directory = tempfile::tempdir().expect("tempdir");
        let notes = directory.path().join("notes.txt");
        std::fs::write(&notes, b"x").expect("write");
        assert!(!should_emit(&notes));
        assert!(should_emit(&directory.path().join("v1.2")));
        assert!(should_emit(&directory.path().join("deleted.ferro.json")));
    }

    #[test]
    fn delete_suppression_expires() {
        let directory = tempfile::tempdir().expect("tempdir");
        let suppression = EchoSuppression::new(directory.path(), Duration::from_millis(20));
        suppression.record_delete("folder");
        assert!(suppression.is_suppressed("folder/file.ferro.json"));
        std::thread::sleep(Duration::from_millis(50));
        assert!(!suppression.is_suppressed("folder/file.ferro.json"));
    }
}
