//! Workspace tree scan.
//!
//! There is no cached tree: every call walks the disk, prunes folders without
//! requests, and skips hidden entries, generated directories and symlinks.

use std::fs;
use std::path::Path;

use crate::error::FerroResult;
use crate::models::workspace::TreeNode;
use crate::storage::MAX_SCAN_DEPTH;
use crate::storage::display_path;
use crate::storage::io_error;
use crate::storage::naming::{is_request_file_name, request_display_name};

/// Result of a workspace tree scan.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScanOutcome {
    pub nodes: Vec<TreeNode>,
    pub request_count: u32,
}

/// Walk a canonical workspace root and build its request tree.
///
/// Empty folders are included only when `include_empty` is set.
pub fn scan(root: &Path, include_empty: bool) -> FerroResult<ScanOutcome> {
    let (nodes, request_count) = scan_directory(root, "", 0, include_empty)?;
    Ok(ScanOutcome {
        nodes,
        request_count,
    })
}

fn scan_directory(
    directory: &Path,
    prefix: &str,
    depth: usize,
    include_empty: bool,
) -> FerroResult<(Vec<TreeNode>, u32)> {
    if depth >= MAX_SCAN_DEPTH {
        return Ok((Vec::new(), 0));
    }
    let entries = fs::read_dir(directory).map_err(|error| {
        io_error(
            "Failed to scan a workspace folder",
            display_path(directory),
            &error,
        )
    })?;
    let mut folders = Vec::new();
    let mut requests = Vec::new();
    let mut request_count = 0_u32;
    for entry in entries {
        let entry = entry.map_err(|error| {
            io_error(
                "Failed to scan a workspace folder",
                display_path(directory),
                &error,
            )
        })?;
        let file_type = entry.file_type().map_err(|error| {
            io_error(
                "Failed to inspect a workspace entry",
                display_path(&entry.path()),
                &error,
            )
        })?;
        if file_type.is_symlink() {
            continue;
        }
        let Some(file_name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if is_skipped_name(&file_name) {
            continue;
        }
        let relative = if prefix.is_empty() {
            file_name.clone()
        } else {
            format!("{prefix}/{file_name}")
        };
        if file_type.is_dir() {
            let (children, child_count) =
                scan_directory(&entry.path(), &relative, depth + 1, include_empty)?;
            if include_empty || !children.is_empty() {
                folders.push(TreeNode::folder(relative, file_name, children));
                request_count += child_count;
            }
        } else if file_type.is_file() && is_request_file_name(&file_name) {
            requests.push(TreeNode::request(
                relative,
                request_display_name(&file_name),
            ));
            request_count += 1;
        }
    }
    sort_nodes(&mut folders);
    sort_nodes(&mut requests);
    folders.extend(requests);
    Ok((folders, request_count))
}

fn is_skipped_name(name: &str) -> bool {
    name.starts_with('.')
        || name.eq_ignore_ascii_case("node_modules")
        || name.eq_ignore_ascii_case("target")
        || name.eq_ignore_ascii_case("dist")
}

fn sort_nodes(nodes: &mut [TreeNode]) {
    nodes.sort_by(|left, right| {
        left.name
            .to_lowercase()
            .cmp(&right.name.to_lowercase())
            .then_with(|| left.name.cmp(&right.name))
    });
}

#[cfg(test)]
mod tests {
    use std::fs;

    use crate::models::workspace::{NodeKind, TreeNode};

    use super::scan;

    fn names(nodes: &[TreeNode]) -> Vec<&str> {
        nodes.iter().map(|node| node.name.as_str()).collect()
    }

    #[test]
    fn prunes_empty_folders_and_sorts_folders_first() {
        let directory = tempfile::tempdir().expect("tempdir");
        fs::create_dir_all(directory.path().join("zeta")).expect("mkdir");
        fs::create_dir_all(directory.path().join("Alpha/Sub")).expect("mkdir");
        fs::create_dir_all(directory.path().join("empty")).expect("mkdir");
        fs::write(directory.path().join("zeta/z.ferro.json"), b"{}").expect("write");
        fs::write(directory.path().join("Alpha/Sub/a.ferro.json"), b"{}").expect("write");
        fs::write(directory.path().join("banana.ferro.json"), b"{}").expect("write");
        fs::write(directory.path().join("Apple.ferro.json"), b"{}").expect("write");
        fs::write(directory.path().join("notes.txt"), b"x").expect("write");

        let outcome = scan(directory.path(), false).expect("scan");
        assert_eq!(outcome.request_count, 4);
        assert_eq!(
            names(&outcome.nodes),
            vec!["Alpha", "zeta", "Apple", "banana"]
        );
        let alpha = &outcome.nodes[0];
        assert_eq!(alpha.kind, NodeKind::Folder);
        assert_eq!(names(&alpha.children), vec!["Sub"]);
        assert_eq!(outcome.nodes[2].kind, NodeKind::Request);
    }

    #[test]
    fn skips_hidden_and_generated_directories() {
        let directory = tempfile::tempdir().expect("tempdir");
        for folder in [".hidden", ".git", "node_modules", "target", "dist"] {
            let path = directory.path().join(folder);
            fs::create_dir_all(&path).expect("mkdir");
            fs::write(path.join("request.ferro.json"), b"{}").expect("write");
        }
        fs::write(directory.path().join(".hidden.ferro.json"), b"{}").expect("write");
        fs::write(directory.path().join("visible.ferro.json"), b"{}").expect("write");

        let outcome = scan(directory.path(), false).expect("scan");
        assert_eq!(outcome.request_count, 1);
        assert_eq!(names(&outcome.nodes), vec!["visible"]);
    }

    #[test]
    fn stops_at_the_depth_limit() {
        let directory = tempfile::tempdir().expect("tempdir");
        let mut current = directory.path().to_path_buf();
        for _ in 0..40 {
            current = current.join("d");
            fs::create_dir(&current).expect("mkdir");
        }
        fs::write(current.join("deep.ferro.json"), b"{}").expect("write");
        fs::write(directory.path().join("shallow.ferro.json"), b"{}").expect("write");

        let outcome = scan(directory.path(), false).expect("scan");
        assert_eq!(outcome.request_count, 1);
        assert_eq!(names(&outcome.nodes), vec!["shallow"]);
    }

    #[cfg(windows)]
    #[test]
    fn skips_directory_symlinks() {
        let directory = tempfile::tempdir().expect("tempdir");
        let outside = tempfile::tempdir().expect("outside");
        fs::write(outside.path().join("outside.ferro.json"), b"{}").expect("write");
        let link = directory.path().join("linked");
        if std::os::windows::fs::symlink_dir(outside.path(), &link).is_err() {
            // Creating symlinks can require developer mode; only this case is skipped.
            return;
        }
        let outcome = scan(directory.path(), false).expect("scan");
        assert_eq!(outcome.request_count, 0);
        assert!(outcome.nodes.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn skips_directory_symlinks() {
        let directory = tempfile::tempdir().expect("tempdir");
        let outside = tempfile::tempdir().expect("outside");
        fs::write(outside.path().join("outside.ferro.json"), b"{}").expect("write");
        std::os::unix::fs::symlink(outside.path(), directory.path().join("linked"))
            .expect("symlink");
        let outcome = scan(directory.path(), false).expect("scan");
        assert_eq!(outcome.request_count, 0);
        assert!(outcome.nodes.is_empty());
    }
}
