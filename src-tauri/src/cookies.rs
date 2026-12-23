//! Bounded in-memory cookie jar shared by desktop HTTP requests.
//!
//! Cookies captured from `Set-Cookie` response headers are matched to later
//! requests by host, path and scheme. Raw values never leave the jar: the IPC
//! view always returns a masked value.

use std::net::IpAddr;
use std::time::{SystemTime, UNIX_EPOCH};

use parking_lot::Mutex;
use serde::Serialize;
use url::Url;

/// Maximum number of cookies kept in memory. Oldest insertions are evicted first.
pub const MAX_COOKIES: usize = 256;
/// Longest accepted cookie name, in bytes.
pub const MAX_NAME_BYTES: usize = 128;
/// Longest accepted cookie value, in bytes.
pub const MAX_VALUE_BYTES: usize = 1024;
/// Longest accepted cookie domain, in bytes.
pub const MAX_DOMAIN_BYTES: usize = 255;
/// Longest accepted cookie path, in bytes.
pub const MAX_PATH_BYTES: usize = 256;
/// Placeholder shown wherever a cookie value is displayed.
pub const MASKED_VALUE: &str = "********";

/// Safe cookie representation sent to the UI. The value is always masked.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CookieView {
    pub name: String,
    pub domain: String,
    pub path: String,
    pub secure: bool,
    pub http_only: bool,
    pub session: bool,
    /// Unix epoch milliseconds; `None` for session cookies.
    pub expires_at: Option<u64>,
    /// Always [`MASKED_VALUE`].
    pub value: String,
}

/// Result of listing the jar.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CookieList {
    pub cookies: Vec<CookieView>,
    pub total: usize,
}

#[derive(Debug, Clone)]
struct StoredCookie {
    name: String,
    value: String,
    domain: String,
    path: String,
    secure: bool,
    http_only: bool,
    /// True when no `Domain` attribute was supplied: match the exact host only.
    host_only: bool,
    expires_at: Option<u64>,
    sequence: u64,
}

impl StoredCookie {
    fn is_expired(&self, now_ms: u64) -> bool {
        self.expires_at.is_some_and(|expires| expires <= now_ms)
    }

    fn matches_identity(&self, domain: &str, name: &str, path: &str) -> bool {
        self.domain == domain && self.name == name && self.path == path
    }

    fn to_view(&self) -> CookieView {
        CookieView {
            name: self.name.clone(),
            domain: self.domain.clone(),
            path: self.path.clone(),
            secure: self.secure,
            http_only: self.http_only,
            session: self.expires_at.is_none(),
            expires_at: self.expires_at,
            value: MASKED_VALUE.to_owned(),
        }
    }
}

#[derive(Debug, Default)]
struct JarInner {
    cookies: Vec<StoredCookie>,
    next_sequence: u64,
}

impl JarInner {
    fn prune_expired(&mut self, now_ms: u64) {
        self.cookies.retain(|cookie| !cookie.is_expired(now_ms));
    }
}

struct ParsedCookie {
    name: String,
    value: String,
    domain: String,
    path: String,
    secure: bool,
    http_only: bool,
    host_only: bool,
    expires_at: Option<u64>,
    delete: bool,
}

/// Bounded, thread-safe cookie jar.
#[derive(Debug, Default)]
pub struct CookieJar {
    inner: Mutex<JarInner>,
}

impl CookieJar {
    pub fn new() -> Self {
        Self::default()
    }

    /// Store cookies from `Set-Cookie` values returned by `url`.
    pub(crate) fn store_response_headers<'a>(
        &self,
        url: &Url,
        set_cookie_values: impl IntoIterator<Item = &'a str>,
    ) {
        let now_ms = now_millis();
        let mut inner = self.inner.lock();
        for raw in set_cookie_values {
            let Some(parsed) = parse_set_cookie(raw, url, now_ms) else {
                continue;
            };
            inner.prune_expired(now_ms);
            inner.cookies.retain(|cookie| {
                !cookie.matches_identity(&parsed.domain, &parsed.name, &parsed.path)
            });
            if parsed.delete {
                continue;
            }
            if inner.cookies.len() >= MAX_COOKIES {
                evict_oldest(&mut inner.cookies);
            }
            inner.next_sequence = inner.next_sequence.saturating_add(1);
            let sequence = inner.next_sequence;
            inner.cookies.push(StoredCookie {
                name: parsed.name,
                value: parsed.value,
                domain: parsed.domain,
                path: parsed.path,
                secure: parsed.secure,
                http_only: parsed.http_only,
                host_only: parsed.host_only,
                expires_at: parsed.expires_at,
                sequence,
            });
        }
    }

    /// Cookie header value for `url`, or `None` when no cookie matches.
    pub(crate) fn cookie_header(&self, url: &Url) -> Option<String> {
        self.cookie_header_at(url, now_millis())
    }

    fn cookie_header_at(&self, url: &Url, now_ms: u64) -> Option<String> {
        let host = url.host_str()?.to_ascii_lowercase();
        let request_path = normalized_path(url);
        let secure_channel = matches!(url.scheme(), "https" | "wss");

        let mut inner = self.inner.lock();
        inner.prune_expired(now_ms);
        let mut matches: Vec<&StoredCookie> = inner
            .cookies
            .iter()
            .filter(|cookie| {
                let domain_matches_request = if cookie.host_only {
                    host == cookie.domain
                } else {
                    domain_matches(&host, &cookie.domain)
                };
                (!cookie.secure || secure_channel)
                    && domain_matches_request
                    && path_matches(&request_path, &cookie.path)
            })
            .collect();
        matches.sort_by(|left, right| {
            right
                .path
                .len()
                .cmp(&left.path.len())
                .then(left.sequence.cmp(&right.sequence))
        });

        if matches.is_empty() {
            return None;
        }

        let header = matches
            .iter()
            .map(|cookie| format!("{}={}", cookie.name, cookie.value))
            .collect::<Vec<_>>()
            .join("; ");
        Some(header)
    }

    /// List stored cookies with masked values, sorted for stable display.
    pub fn list(&self) -> CookieList {
        self.list_at(now_millis())
    }

    fn list_at(&self, now_ms: u64) -> CookieList {
        let mut inner = self.inner.lock();
        inner.prune_expired(now_ms);
        let mut views: Vec<CookieView> = inner.cookies.iter().map(StoredCookie::to_view).collect();
        views.sort_by(|left, right| {
            left.domain
                .cmp(&right.domain)
                .then(left.name.cmp(&right.name))
                .then(left.path.cmp(&right.path))
        });
        let total = views.len();
        CookieList {
            cookies: views,
            total,
        }
    }

    /// Remove one cookie by its exact domain, name and path. Returns whether it existed.
    pub fn delete(&self, domain: &str, name: &str, path: &str) -> bool {
        let now_ms = now_millis();
        let mut inner = self.inner.lock();
        inner.prune_expired(now_ms);
        let before = inner.cookies.len();
        inner
            .cookies
            .retain(|cookie| !cookie.matches_identity(domain, name, path));
        inner.cookies.len() != before
    }

    /// Remove every cookie and return how many were removed.
    pub fn clear(&self) -> usize {
        let mut inner = self.inner.lock();
        let removed = inner.cookies.len();
        inner.cookies.clear();
        inner.next_sequence = 0;
        removed
    }
}

fn evict_oldest(cookies: &mut Vec<StoredCookie>) {
    if let Some((index, _)) = cookies
        .iter()
        .enumerate()
        .min_by_key(|(_, cookie)| cookie.sequence)
    {
        cookies.remove(index);
    }
}

/// Parses one `Set-Cookie` header. Invalid or unsafe input is ignored.
fn parse_set_cookie(raw: &str, url: &Url, now_ms: u64) -> Option<ParsedCookie> {
    let mut parts = raw.split(';');
    let pair = parts.next()?.trim();
    let (name, value) = pair.split_once('=')?;
    let name = name.trim();
    let value = value.trim();
    if !valid_cookie_name(name) || !valid_cookie_value(value) {
        return None;
    }

    let host = url.host_str()?.to_ascii_lowercase();
    if host.is_empty() {
        return None;
    }

    let mut domain = host.clone();
    let mut host_only = true;
    let mut path = default_path(&normalized_path(url));
    let mut secure = false;
    let mut http_only = false;
    let mut max_age: Option<i64> = None;
    let mut expires_ms: Option<u64> = None;

    for attribute in parts {
        let attribute = attribute.trim();
        if attribute.is_empty() {
            continue;
        }
        let (key, attribute_value) = match attribute.split_once('=') {
            Some((key, value)) => (key.trim().to_ascii_lowercase(), Some(value.trim())),
            None => (attribute.to_ascii_lowercase(), None),
        };
        match key.as_str() {
            "secure" => secure = true,
            "httponly" => http_only = true,
            "path" => {
                if let Some(candidate) = attribute_value
                    && candidate.starts_with('/')
                    && candidate.len() <= MAX_PATH_BYTES
                    && !candidate
                        .bytes()
                        .any(|byte| byte < 0x20 || byte == 0x7f || byte == b';')
                {
                    path = candidate.to_owned();
                }
            }
            "domain" => {
                let candidate = attribute_value.unwrap_or_default().to_ascii_lowercase();
                let candidate = candidate.trim_start_matches('.').to_owned();
                if !valid_domain_attribute(&candidate, &host) {
                    return None;
                }
                // IP hosts compare by their canonical URL host representation.
                domain = if is_ip_host(&host) {
                    host.clone()
                } else {
                    candidate
                };
                host_only = false;
            }
            "max-age" => {
                max_age = attribute_value.and_then(|value| value.parse::<i64>().ok());
            }
            "expires" => {
                expires_ms = attribute_value.and_then(parse_expires_ms);
            }
            _ => {}
        }
    }

    let mut expires_at = None;
    let mut delete = false;
    if let Some(seconds) = max_age {
        if seconds <= 0 {
            delete = true;
        } else {
            let millis = u64::try_from(seconds)
                .unwrap_or(u64::MAX)
                .saturating_mul(1000);
            expires_at = Some(now_ms.saturating_add(millis));
        }
    } else if let Some(expires) = expires_ms {
        if expires <= now_ms {
            delete = true;
        } else {
            expires_at = Some(expires);
        }
    }

    Some(ParsedCookie {
        name: name.to_owned(),
        value: value.to_owned(),
        domain,
        path,
        secure,
        http_only,
        host_only,
        expires_at,
        delete,
    })
}

fn valid_cookie_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_NAME_BYTES
        && name.bytes().all(|byte| {
            byte.is_ascii_alphanumeric()
                || matches!(
                    byte,
                    b'!' | b'#'
                        | b'$'
                        | b'%'
                        | b'&'
                        | b'\''
                        | b'*'
                        | b'+'
                        | b'-'
                        | b'.'
                        | b'^'
                        | b'_'
                        | b'`'
                        | b'|'
                        | b'~'
                )
        })
}

fn valid_cookie_value(value: &str) -> bool {
    value.len() <= MAX_VALUE_BYTES
        && value
            .bytes()
            .all(|byte| (0x20..=0x7e).contains(&byte) && byte != b';')
}

fn valid_domain_attribute(candidate: &str, host: &str) -> bool {
    if is_ip_host(host) {
        let host_without_brackets = host.trim_start_matches('[').trim_end_matches(']');
        return candidate == host || candidate == host_without_brackets;
    }
    if candidate.is_empty() || candidate.len() > MAX_DOMAIN_BYTES {
        return false;
    }
    if candidate.ends_with('.')
        || candidate.contains("..")
        || !candidate
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'.')
    {
        return false;
    }
    if !domain_matches(host, candidate) {
        return false;
    }
    if candidate == host {
        // Single-label hosts such as `localhost` may name themselves, but a
        // registered public suffix (for example `github.io` or `co.uk`) must
        // not be scoped to arbitrary subdomains.
        return !is_known_public_suffix(candidate);
    }
    !is_public_suffix(candidate)
}

fn is_ip_host(host: &str) -> bool {
    host.parse::<IpAddr>().is_ok()
        || host
            .strip_prefix('[')
            .and_then(|inner| inner.strip_suffix(']'))
            .is_some_and(|inner| inner.parse::<IpAddr>().is_ok())
}

/// Multi-label public suffixes that are not covered by the common
/// `<category>.<two-letter ccTLD>` pattern below, including private suffixes
/// for shared hosting platforms. Kept offline so cookie validation never
/// depends on network access or a build-time PSL download.
const MULTI_LABEL_PUBLIC_SUFFIXES: &[&str] = &[
    "s3.amazonaws.com",
    "github.io",
    "gitlab.io",
    "bitbucket.io",
    "appspot.com",
    "blogspot.com",
    "herokuapp.com",
    "herokussl.com",
    "firebaseapp.com",
    "web.app",
    "vercel.app",
    "now.sh",
    "netlify.app",
    "netlify.com",
    "pages.dev",
    "workers.dev",
    "azurewebsites.net",
    "azurestaticapps.net",
    "cloudapp.azure.com",
    "cloudfront.net",
    "elasticbeanstalk.com",
    "compute.amazonaws.com",
    "fly.dev",
    "onrender.com",
    "railway.app",
    "glitch.me",
    "repl.co",
    "replit.dev",
    "surge.sh",
    "neocities.org",
    "wordpress.com",
    "tumblr.com",
    "wixsite.com",
    "weebly.com",
    "myshopify.com",
    "duckdns.org",
    "no-ip.org",
    "dyndns.org",
    "ddns.net",
    "ngrok.io",
    "ngrok-free.app",
    "trycloudflare.com",
    "loca.lt",
    "serveo.net",
    "localhost.run",
    "pythonanywhere.com",
    "readthedocs.io",
    "gov.uk",
    "nhs.uk",
    "police.uk",
    "mod.uk",
];

/// Second-level public suffix labels commonly registered underneath a
/// two-letter country-code TLD (`co.uk`, `com.au`, `or.jp`, `gob.mx`, ...).
const SECOND_LEVEL_CATEGORIES: &[&str] = &[
    "ac", "aero", "art", "asia", "biz", "blog", "cat", "co", "com", "coop", "ed", "edu", "firm",
    "gen", "go", "gob", "gouv", "gov", "govt", "gr", "gub", "gv", "id", "ind", "info", "int",
    "jobs", "jus", "leg", "lg", "ltd", "me", "mil", "mobi", "museum", "my", "name", "ne", "net",
    "nic", "nom", "or", "org", "plc", "pro", "re", "res", "sch", "shop", "tel", "travel", "web",
];

fn is_multi_label_public_suffix(candidate: &str) -> bool {
    MULTI_LABEL_PUBLIC_SUFFIXES.contains(&candidate)
}

fn is_two_label_public_suffix(candidate: &str) -> bool {
    let labels: Vec<&str> = candidate.split('.').collect();
    if labels.len() != 2 {
        return false;
    }
    let tld = labels[1];
    tld.len() == 2
        && tld.bytes().all(|byte| byte.is_ascii_alphabetic())
        && SECOND_LEVEL_CATEGORIES.contains(&labels[0])
}

fn is_known_public_suffix(candidate: &str) -> bool {
    is_multi_label_public_suffix(candidate) || is_two_label_public_suffix(candidate)
}

/// Conservative public-suffix check: every single label is a TLD, known
/// private/public suffixes are listed, and common second-level ccTLD patterns
/// (`<category>.<two-letter ccTLD>`) are rejected. Over-rejecting an unusual
/// domain scope is safer than accepting a cookie for an entire public suffix.
fn is_public_suffix(candidate: &str) -> bool {
    let labels: Vec<&str> = candidate.split('.').collect();
    if labels.len() < 2 || labels.iter().any(|label| label.is_empty()) {
        return true;
    }
    is_known_public_suffix(candidate)
}

fn normalized_path(url: &Url) -> String {
    let path = url.path();
    if path.is_empty() {
        "/".to_owned()
    } else {
        path.to_owned()
    }
}

fn default_path(request_path: &str) -> String {
    if !request_path.starts_with('/') {
        return "/".to_owned();
    }
    match request_path.rfind('/') {
        Some(0) | None => "/".to_owned(),
        Some(index) => request_path[..index].to_owned(),
    }
}

fn domain_matches(host: &str, domain: &str) -> bool {
    if host == domain {
        return true;
    }
    host.len() > domain.len()
        && host.ends_with(domain)
        && host.as_bytes()[host.len() - domain.len() - 1] == b'.'
}

fn path_matches(request_path: &str, cookie_path: &str) -> bool {
    if request_path == cookie_path {
        return true;
    }
    match request_path.strip_prefix(cookie_path) {
        Some(rest) => cookie_path.ends_with('/') || rest.starts_with('/'),
        None => false,
    }
}

/// Parses an IMF-fixdate `Expires` value (`Wed, 21 Oct 2015 07:28:00 GMT`).
fn parse_expires_ms(value: &str) -> Option<u64> {
    let trimmed = value.trim();
    let without_weekday = match trimmed.split_once(',') {
        Some((_, rest)) => rest.trim(),
        None => trimmed,
    };
    let tokens: Vec<&str> = without_weekday.split_whitespace().collect();
    if tokens.len() != 5 || !tokens[4].eq_ignore_ascii_case("GMT") {
        return None;
    }
    let day = tokens[0].parse::<i64>().ok()?;
    let month = month_number(tokens[1])?;
    let year = tokens[2].parse::<i64>().ok()?;
    let mut time = tokens[3].split(':');
    let hour = time.next()?.parse::<i64>().ok()?;
    let minute = time.next()?.parse::<i64>().ok()?;
    let second = time.next()?.parse::<i64>().ok()?;
    if time.next().is_some() {
        return None;
    }
    if year < 1970 || !(1..=12).contains(&month) || day < 1 || day > days_in_month(year, month) {
        return None;
    }
    if hour > 23 || minute > 59 || second > 60 {
        return None;
    }
    let days = days_from_civil(year, month, day);
    if days < 0 {
        return Some(0);
    }
    let seconds = days
        .checked_mul(86_400)?
        .checked_add(hour * 3_600 + minute * 60 + second)?;
    let millis = seconds.checked_mul(1000)?;
    u64::try_from(millis).ok()
}

fn month_number(month: &str) -> Option<i64> {
    let months = [
        "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
    ];
    let lower = month.to_ascii_lowercase();
    months
        .iter()
        .position(|candidate| *candidate == lower)
        .map(|index| i64::try_from(index + 1).unwrap_or(1))
}

fn days_in_month(year: i64, month: i64) -> i64 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if is_leap_year(year) => 29,
        2 => 28,
        _ => 0,
    }
}

fn is_leap_year(year: i64) -> bool {
    (year % 4 == 0 && year % 100 != 0) || year % 400 == 0
}

/// Days since 1970-01-01 for a proleptic Gregorian calendar date.
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = year - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = month + if month > 2 { -3 } else { 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| {
            u64::try_from(duration.as_millis()).unwrap_or(u64::MAX)
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(raw: &str) -> Url {
        Url::parse(raw).expect("test URL parses")
    }

    fn parse(raw: &str) -> ParsedCookie {
        parse_set_cookie(
            raw,
            &url("https://api.example.com/app/items?x=1"),
            1_000_000,
        )
        .expect("cookie parses")
    }

    #[test]
    fn parses_name_value_and_attributes() {
        let cookie =
            parse("sid=abc123; Path=/app; Domain=.example.com; Secure; HttpOnly; Max-Age=60");
        assert_eq!(cookie.name, "sid");
        assert_eq!(cookie.value, "abc123");
        assert_eq!(cookie.path, "/app");
        assert_eq!(cookie.domain, "example.com");
        assert!(cookie.secure);
        assert!(cookie.http_only);
        assert!(!cookie.host_only);
        assert_eq!(cookie.expires_at, Some(1_000_000 + 60_000));
        assert!(!cookie.delete);
    }

    #[test]
    fn defaults_path_to_request_directory_and_domain_to_host() {
        let cookie = parse("theme=dark");
        assert_eq!(cookie.path, "/app");
        assert_eq!(cookie.domain, "api.example.com");
        assert!(cookie.host_only);
        assert!(!cookie.secure);
        assert!(cookie.expires_at.is_none());
    }

    #[test]
    fn max_age_zero_and_past_expires_delete() {
        let remove = parse("sid=; Max-Age=0; Path=/");
        assert!(remove.delete);

        let past = parse("sid=abc; Expires=Thu, 01 Jan 1970 00:00:01 GMT; Path=/");
        assert!(past.delete);
    }

    #[test]
    fn parses_future_expires_date() {
        let cookie = parse("sid=abc; Expires=Wed, 21 Oct 2037 07:28:00 GMT; Path=/");
        assert!(!cookie.delete);
        let expires = cookie.expires_at.expect("expiry");
        assert!(expires > 2_000_000_000_000);
    }

    #[test]
    fn rejects_malformed_set_cookie_headers() {
        let request = url("https://api.example.com/app/items");
        for raw in [
            "",
            "=value",
            "name",
            "bad name=value",
            "name=bad\u{1}value",
            "name=value; Domain=evil.test",
            "name=value; Domain=",
            "name=value; Domain=example.com.evil.test",
        ] {
            assert!(
                parse_set_cookie(raw, &request, 1_000_000).is_none(),
                "expected rejected: {raw:?}"
            );
        }
    }

    #[test]
    fn ignores_invalid_expires_and_path_attributes() {
        let cookie = parse("sid=abc; Expires=not-a-date; Path=relative; Max-Age=30");
        assert_eq!(cookie.path, "/app");
        assert_eq!(cookie.expires_at, Some(1_000_000 + 30_000));
        assert!(!cookie.delete);

        let session = parse("sid=abc; Expires=not-a-date; Path=relative");
        assert!(session.expires_at.is_none());
        assert!(!session.delete);
    }

    #[test]
    fn captures_masks_and_lists_cookies() {
        let jar = CookieJar::new();
        let target = url("https://api.example.com/login");
        jar.store_response_headers(
            &target,
            [
                "sid=top-secret; Path=/; HttpOnly; Secure; Max-Age=3600",
                "theme=dark; Path=/app",
            ],
        );

        let list = jar.list();
        assert_eq!(list.total, 2);
        assert_eq!(list.cookies.len(), 2);
        assert!(
            list.cookies
                .iter()
                .all(|cookie| cookie.value == MASKED_VALUE)
        );
        let serialized = serde_json::to_string(&list).expect("serializes");
        assert!(!serialized.contains("top-secret"));
        assert!(!serialized.contains("dark"));

        let sidebar = list
            .cookies
            .iter()
            .find(|cookie| cookie.name == "sid")
            .expect("sid listed");
        assert!(sidebar.http_only);
        assert!(sidebar.secure);
        assert!(!sidebar.session);
        assert!(sidebar.expires_at.is_some());

        let theme = list
            .cookies
            .iter()
            .find(|cookie| cookie.name == "theme")
            .expect("theme listed");
        assert!(theme.session);
        assert_eq!(theme.path, "/app");
    }

    #[test]
    fn matching_respects_domain_path_and_secure() {
        let jar = CookieJar::new();
        let target = url("https://api.example.com/app/login");
        jar.store_response_headers(
            &target,
            [
                "secure_sid=one; Domain=example.com; Path=/; Secure",
                "scoped=two; Path=/app",
                "root=three; Path=/",
            ],
        );

        let header = jar
            .cookie_header(&url("https://api.example.com/app/items"))
            .expect("cookies match");
        assert_eq!(header, "scoped=two; secure_sid=one; root=three");

        // `root` is host-only for api.example.com and must not reach www.
        let subdomain = jar
            .cookie_header(&url("https://www.example.com/app/items"))
            .expect("domain cookies reach subdomains");
        assert_eq!(subdomain, "secure_sid=one");

        let http = jar
            .cookie_header(&url("http://api.example.com/app/items"))
            .expect("http still gets non-secure cookies");
        assert_eq!(http, "scoped=two; root=three");

        assert!(
            jar.cookie_header(&url("https://api.example.com/apple"))
                .is_some_and(|value| value == "secure_sid=one; root=three")
        );
        assert!(
            jar.cookie_header(&url("https://other.test/app/items"))
                .is_none()
        );
    }

    #[test]
    fn path_matching_requires_a_segment_boundary() {
        assert!(path_matches("/app/items", "/app"));
        assert!(path_matches("/app", "/app"));
        assert!(path_matches("/app/items", "/app/"));
        assert!(path_matches("/", "/"));
        assert!(!path_matches("/apple", "/app"));
        assert!(!path_matches("/app", "/app/"));
        assert!(!path_matches("/other", "/app"));
        assert_eq!(default_path("/a/b/c"), "/a/b");
        assert_eq!(default_path("/a"), "/");
        assert_eq!(default_path("/"), "/");
    }

    #[test]
    fn max_age_zero_removes_an_existing_cookie() {
        let jar = CookieJar::new();
        let target = url("https://api.example.com/app/");
        jar.store_response_headers(&target, ["sid=secret; Path=/"]);
        assert_eq!(jar.list().total, 1);

        jar.store_response_headers(&target, ["sid=gone; Path=/; Max-Age=0"]);
        assert_eq!(jar.list().total, 0);
        assert!(jar.cookie_header(&target).is_none());
    }

    #[test]
    fn expired_cookies_are_pruned_before_sending() {
        let jar = CookieJar::new();
        let target = url("https://api.example.com/app/");
        jar.store_response_headers(&target, ["sid=secret; Path=/; Max-Age=1"]);
        assert!(jar.cookie_header_at(&target, 0).is_some());
        let future = now_millis().saturating_add(5_000);
        assert!(jar.cookie_header_at(&target, future).is_none());
        assert_eq!(jar.list_at(future).total, 0);
    }

    #[test]
    fn replacing_same_cookie_keeps_one_entry() {
        let jar = CookieJar::new();
        let target = url("https://api.example.com/app/");
        jar.store_response_headers(&target, ["sid=first; Path=/"]);
        jar.store_response_headers(&target, ["sid=second; Path=/"]);
        let list = jar.list();
        assert_eq!(list.total, 1);
        assert_eq!(jar.cookie_header(&target).as_deref(), Some("sid=second"));
    }

    #[test]
    fn jar_is_bounded_and_evicts_oldest() {
        let jar = CookieJar::new();
        let target = url("https://api.example.com/app/");
        let headers: Vec<String> = (0..MAX_COOKIES + 5)
            .map(|index| format!("c{index}=value{index}; Path=/"))
            .collect();
        jar.store_response_headers(&target, headers.iter().map(String::as_str));
        let list = jar.list();
        assert_eq!(list.total, MAX_COOKIES);
        assert!(list.cookies.iter().all(|cookie| cookie.name != "c0"));
        assert!(
            list.cookies
                .iter()
                .any(|cookie| cookie.name == format!("c{}", MAX_COOKIES + 4))
        );
    }

    #[test]
    fn delete_and_clear_work() {
        let jar = CookieJar::new();
        let target = url("https://api.example.com/app/");
        jar.store_response_headers(&target, ["a=1; Path=/", "b=2; Path=/", "c=3; Path=/app"]);
        assert!(!jar.delete("api.example.com", "a", "/app"));
        assert!(jar.delete("api.example.com", "a", "/"));
        assert_eq!(jar.list().total, 2);
        assert_eq!(jar.clear(), 2);
        assert_eq!(jar.list().total, 0);
        assert_eq!(jar.clear(), 0);
    }

    #[test]
    fn ip_hosts_ignore_subdomain_domain_attributes() {
        let request = url("http://127.0.0.1:8080/app");
        assert!(parse_set_cookie("sid=1; Domain=127.0.0.1; Path=/", &request, 0).is_some());
        assert!(parse_set_cookie("sid=1; Domain=0.0.1; Path=/", &request, 0).is_none());

        let loopback = url("http://[::1]:8080/app");
        assert!(parse_set_cookie("sid=1; Domain=::1; Path=/", &loopback, 0).is_some());
        assert!(parse_set_cookie("sid=1; Domain=[::1]; Path=/", &loopback, 0).is_some());
        assert!(parse_set_cookie("sid=1; Domain=::2; Path=/", &loopback, 0).is_none());

        let jar = CookieJar::new();
        jar.store_response_headers(&loopback, ["sid=1; Domain=::1; Path=/"]);
        assert_eq!(jar.cookie_header(&loopback).as_deref(), Some("sid=1"));
        let public_suffix_host = url("https://co.uk/");
        assert!(parse_set_cookie("sid=1; Domain=co.uk; Path=/", &public_suffix_host, 0).is_none());
    }

    #[test]
    fn rejects_public_suffix_domain_attributes() {
        let host = url("https://api.example.com/app");
        for raw in [
            "sid=secret; Domain=com; Path=/",
            "sid=secret; Domain=.com; Path=/",
            "sid=secret; Domain=co.uk; Path=/",
            "sid=secret; Domain=com.au; Path=/",
            "sid=secret; Domain=or.jp; Path=/",
            "sid=secret; Domain=github.io; Path=/",
            "sid=secret; Domain=appspot.com; Path=/",
            "sid=secret; Domain=example.com.; Path=/",
            "sid=secret; Domain=exa_mple.com; Path=/",
        ] {
            assert!(
                parse_set_cookie(raw, &host, 0).is_none(),
                "public suffix or malformed domain must be rejected: {raw}"
            );
        }

        let shared_host = url("https://demo.github.io/app");
        assert!(parse_set_cookie("sid=1; Domain=github.io; Path=/", &shared_host, 0).is_none());
        assert!(
            parse_set_cookie("sid=1; Domain=demo.github.io; Path=/", &shared_host, 0).is_some()
        );
    }

    #[test]
    fn host_only_cookies_never_match_subdomains_or_parent_hosts() {
        let jar = CookieJar::new();
        let target = url("https://api.example.com/app/login");
        jar.store_response_headers(
            &target,
            [
                "host_only=one; Path=/",
                "scoped=two; Domain=example.com; Path=/",
            ],
        );

        let exact = jar
            .cookie_header(&url("https://api.example.com/app/items"))
            .expect("cookies for the exact host");
        assert_eq!(exact, "host_only=one; scoped=two");
        let subdomain = jar
            .cookie_header(&url("https://sub.api.example.com/app/items"))
            .expect("domain cookie reaches subdomain");
        assert_eq!(subdomain, "scoped=two");
        let sibling = jar
            .cookie_header(&url("https://www.example.com/app/items"))
            .expect("domain cookie reaches sibling");
        assert_eq!(sibling, "scoped=two");
        assert!(
            jar.cookie_header(&url("https://example.com/app/items"))
                .is_some_and(|value| value == "scoped=two")
        );
        assert!(
            jar.cookie_header(&url("https://unrelated.test/app/items"))
                .is_none()
        );
    }

    #[test]
    fn public_suffix_cookies_are_not_stored_and_do_not_leak() {
        let jar = CookieJar::new();
        let target = url("https://api.example.com/login");
        jar.store_response_headers(
            &target,
            [
                "leak=FAKE_SESSION; Domain=com; Path=/",
                "leak2=FAKE_SESSION; Domain=co.uk; Path=/",
                "leak3=FAKE_SESSION; Domain=github.io; Path=/",
            ],
        );
        assert_eq!(jar.list().total, 0);
        assert!(
            jar.cookie_header(&url("https://unrelated-site.com/"))
                .is_none()
        );
        assert!(
            jar.cookie_header(&url("https://unrelated.co.uk/"))
                .is_none()
        );
        assert!(
            jar.cookie_header(&url("https://unrelated.github.io/"))
                .is_none()
        );
    }

    #[test]
    fn deleting_and_replacing_keeps_host_only_scoping_consistent() {
        let jar = CookieJar::new();
        let api = url("https://api.example.com/app/");
        let subdomain = url("https://sub.api.example.com/app/");
        jar.store_response_headers(&api, ["sid=host-secret; Path=/"]);
        assert_eq!(jar.list().total, 1);
        // Subdomain cannot see the host-only cookie.
        assert!(jar.cookie_header(&subdomain).is_none());
        assert!(jar.cookie_header(&api).is_some());

        // A plain overwrite from the same host stays host-only.
        jar.store_response_headers(&api, ["sid=host-updated; Path=/"]);
        assert_eq!(jar.list().total, 1);
        assert!(jar.cookie_header(&subdomain).is_none());

        // An explicit Domain matching the request host changes the identity
        // scope to a domain cookie and widens matching to subdomains.
        jar.store_response_headers(&api, ["sid=domain-secret; Domain=api.example.com; Path=/"]);
        assert_eq!(jar.list().total, 1);
        assert_eq!(
            jar.cookie_header(&subdomain).as_deref(),
            Some("sid=domain-secret")
        );

        // Delete uses the stored cookie identity.
        assert!(jar.delete("api.example.com", "sid", "/"));
        assert_eq!(jar.list().total, 0);
    }

    #[test]
    fn cookie_header_is_bounded_for_long_values() {
        let jar = CookieJar::new();
        let target = url("https://api.example.com/");
        let long_value = "a".repeat(MAX_VALUE_BYTES + 1);
        let raw = format!("big={long_value}; Path=/");
        jar.store_response_headers(&target, [raw.as_str()]);
        assert_eq!(jar.list().total, 0);
    }
}
