use std::collections::{HashMap, VecDeque};

use bytes::Bytes;
use encoding_rs::Encoding;

use crate::models::response::BodyEncoding;

pub const DEFAULT_CACHE_CAPACITY_BYTES: u64 = 64 * 1024 * 1024;

pub struct CachedResponse {
    pub bytes: Bytes,
    pub encoding: BodyEncoding,
    pub charset: &'static Encoding,
}

/// A bounded LRU cache for completed response bodies.
///
/// The cache is intentionally synchronous; callers must not hold its mutex guard
/// across an `.await`.
pub struct ResponseCache {
    entries: HashMap<String, CachedResponse>,
    order: VecDeque<String>,
    total_bytes: u64,
    capacity_bytes: u64,
}

impl ResponseCache {
    pub fn new(capacity_bytes: u64) -> Self {
        Self {
            entries: HashMap::new(),
            order: VecDeque::new(),
            total_bytes: 0,
            capacity_bytes,
        }
    }

    pub fn insert(&mut self, request_id: String, response: CachedResponse) {
        self.remove(&request_id);
        let size = u64::try_from(response.bytes.len()).unwrap_or(u64::MAX);
        if size > self.capacity_bytes {
            return;
        }
        while self.total_bytes.saturating_add(size) > self.capacity_bytes {
            let Some(evicted_id) = self.order.pop_front() else {
                break;
            };
            self.remove_entry(&evicted_id);
        }
        self.total_bytes = self.total_bytes.saturating_add(size);
        self.order.push_back(request_id.clone());
        self.entries.insert(request_id, response);
    }

    pub fn get(&mut self, request_id: &str) -> Option<&CachedResponse> {
        if !self.entries.contains_key(request_id) {
            return None;
        }
        self.touch(request_id);
        self.entries.get(request_id)
    }

    pub fn remove(&mut self, request_id: &str) -> Option<CachedResponse> {
        let removed = self.entries.remove(request_id);
        if removed.is_some() {
            self.order.retain(|id| id != request_id);
            if let Some(entry) = &removed {
                let size = u64::try_from(entry.bytes.len()).unwrap_or(u64::MAX);
                self.total_bytes = self.total_bytes.saturating_sub(size);
            }
        }
        removed
    }

    fn remove_entry(&mut self, request_id: &str) {
        if let Some(entry) = self.entries.remove(request_id) {
            let size = u64::try_from(entry.bytes.len()).unwrap_or(u64::MAX);
            self.total_bytes = self.total_bytes.saturating_sub(size);
        }
    }

    fn touch(&mut self, request_id: &str) {
        if let Some(position) = self.order.iter().position(|id| id == request_id)
            && let Some(id) = self.order.remove(position)
        {
            self.order.push_back(id);
        }
    }
}

impl Default for ResponseCache {
    fn default() -> Self {
        Self::new(DEFAULT_CACHE_CAPACITY_BYTES)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(bytes: &'static [u8]) -> CachedResponse {
        CachedResponse {
            bytes: Bytes::from_static(bytes),
            encoding: BodyEncoding::Utf8,
            charset: encoding_rs::UTF_8,
        }
    }

    #[test]
    fn evicts_the_least_recently_used_entry() {
        let mut cache = ResponseCache::new(12);
        cache.insert("a".to_owned(), entry(b"aaaa"));
        cache.insert("b".to_owned(), entry(b"bbbb"));
        cache.insert("c".to_owned(), entry(b"cccc"));

        assert!(cache.get("a").is_some());
        cache.insert("d".to_owned(), entry(b"dddd"));

        assert!(cache.get("a").is_some());
        assert!(cache.get("b").is_none());
        assert!(cache.get("c").is_some());
        assert!(cache.get("d").is_some());
        assert_eq!(cache.total_bytes, 12);
    }

    #[test]
    fn replacing_an_entry_does_not_leak_capacity() {
        let mut cache = ResponseCache::new(10);
        cache.insert("a".to_owned(), entry(b"aaaa"));
        cache.insert("a".to_owned(), entry(b"aaaaaa"));

        assert_eq!(cache.entries.len(), 1);
        assert_eq!(cache.total_bytes, 6);
    }

    #[test]
    fn entries_larger_than_the_capacity_are_not_cached() {
        let mut cache = ResponseCache::new(4);
        cache.insert("a".to_owned(), entry(b"aaaa"));
        cache.insert("big".to_owned(), entry(b"bbbbb"));

        assert!(cache.get("a").is_some());
        assert!(cache.get("big").is_none());
    }

    #[test]
    fn remove_frees_capacity() {
        let mut cache = ResponseCache::new(8);
        cache.insert("a".to_owned(), entry(b"aaaa"));
        cache.insert("b".to_owned(), entry(b"bbbb"));

        let removed = cache.remove("a");
        assert!(removed.is_some());
        assert_eq!(cache.total_bytes, 4);
        assert!(cache.get("a").is_none());
    }
}
