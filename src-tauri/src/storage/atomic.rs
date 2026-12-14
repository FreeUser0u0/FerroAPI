//! Canonical serialization, hashing and atomic file replacement.

use std::fs::File;
use std::io::{self, Read, Write};
use std::path::Path;

use serde::Serialize;
use tempfile::NamedTempFile;

use crate::error::{ErrorCode, FerroError, FerroResult};

const HASH_BUFFER_BYTES: usize = 64 * 1024;

/// Whether an atomic write may replace a file or must create a new one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WriteMode {
    Replace,
    CreateNew,
}

/// Serialize a value as canonical JSON: 2-space indent, one trailing newline.
pub fn serialize_canonical<T: Serialize>(value: &T) -> FerroResult<Vec<u8>> {
    let mut json = serde_json::to_string_pretty(value).map_err(|error| {
        FerroError::new(ErrorCode::Internal, "Failed to serialize JSON")
            .with_detail(error.to_string())
    })?;
    json.push('\n');
    Ok(json.into_bytes())
}

/// BLAKE3 digest of a byte slice as lowercase hex.
pub fn hash_bytes(bytes: &[u8]) -> String {
    blake3::hash(bytes).to_hex().to_string()
}

/// BLAKE3 digest of a file's bytes as lowercase hex, read in bounded chunks.
pub fn hash_file(path: &Path) -> io::Result<String> {
    let mut file = File::open(path)?;
    let mut hasher = blake3::Hasher::new();
    let mut buffer = [0_u8; HASH_BUFFER_BYTES];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hasher.finalize().to_hex().to_string())
}

/// Write bytes to a temporary file in the target directory, make them durable,
/// then atomically move them into place.
pub fn write_atomic(path: &Path, bytes: &[u8], mode: WriteMode) -> io::Result<()> {
    let parent = path.parent().ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "Target path has no parent directory",
        )
    })?;
    let mut temp = NamedTempFile::new_in(parent)?;
    temp.write_all(bytes)?;
    temp.flush()?;
    temp.as_file().sync_all()?;
    let persisted = match mode {
        WriteMode::Replace => temp.persist(path).map_err(|error| error.error)?,
        WriteMode::CreateNew => temp.persist_noclobber(path).map_err(|error| error.error)?,
    };
    drop(persisted);
    Ok(())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{WriteMode, hash_bytes, hash_file, serialize_canonical, write_atomic};

    #[test]
    fn canonical_json_has_two_spaces_and_one_trailing_newline() {
        let bytes = serialize_canonical(&json!({ "a": 1, "b": [true] })).expect("serialize");
        assert_eq!(
            String::from_utf8(bytes).expect("utf-8"),
            "{\n  \"a\": 1,\n  \"b\": [\n    true\n  ]\n}\n"
        );
    }

    #[test]
    fn hashing_matches_for_bytes_and_files() {
        let directory = tempfile::tempdir().expect("tempdir");
        let path = directory.path().join("file.txt");
        std::fs::write(&path, b"ferro").expect("write");
        assert_eq!(hash_bytes(b"ferro"), hash_file(&path).expect("hash"));
    }

    #[test]
    fn create_new_never_overwrites() {
        let directory = tempfile::tempdir().expect("tempdir");
        let path = directory.path().join("file.txt");
        write_atomic(&path, b"first", WriteMode::CreateNew).expect("create");
        assert!(write_atomic(&path, b"second", WriteMode::CreateNew).is_err());
        assert_eq!(std::fs::read(&path).expect("read"), b"first");
        write_atomic(&path, b"third", WriteMode::Replace).expect("replace");
        assert_eq!(std::fs::read(&path).expect("read"), b"third");
    }
}
