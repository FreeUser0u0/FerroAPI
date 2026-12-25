use std::ptr;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use encoding_rs::{Encoding, UTF_8};

use crate::models::response::{BodyEncoding, BodyKind, ResponseBodyPreview};

pub const DEFAULT_PREVIEW_BYTES: usize = 1024 * 1024;

/// The decoded preview plus the information needed to serve later body chunks.
pub struct BodyAnalysis {
    pub preview: ResponseBodyPreview,
    pub encoding: BodyEncoding,
    pub charset: &'static Encoding,
}

/// Inspect a complete response body and build the bounded preview sent over IPC.
pub fn analyze(
    content_type: Option<&str>,
    bytes: &[u8],
    preview_limit_bytes: usize,
) -> BodyAnalysis {
    if bytes.is_empty() {
        return BodyAnalysis {
            preview: ResponseBodyPreview {
                kind: BodyKind::Empty,
                encoding: BodyEncoding::Utf8,
                preview: String::new(),
                preview_truncated: false,
                total_bytes: 0,
            },
            encoding: BodyEncoding::Utf8,
            charset: UTF_8,
        };
    }

    let media_type = content_type.map(media_type_name).unwrap_or_default();
    let charset = content_type
        .and_then(charset_from_content_type)
        .unwrap_or(UTF_8);
    let charset_is_utf8 = ptr::eq(charset, UTF_8);
    let utf8_valid = std::str::from_utf8(bytes).is_ok();
    let is_text = if media_type.is_empty() {
        utf8_valid
    } else if is_textual(&media_type) {
        !charset_is_utf8 || utf8_valid
    } else {
        false
    };
    let total_bytes = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
    let preview_truncated = bytes.len() > preview_limit_bytes;

    if is_text {
        let end = preview_end(bytes, preview_limit_bytes, charset);
        BodyAnalysis {
            preview: ResponseBodyPreview {
                kind: BodyKind::Text,
                encoding: BodyEncoding::Utf8,
                preview: decode_text(charset, &bytes[..end]),
                preview_truncated,
                total_bytes,
            },
            encoding: BodyEncoding::Utf8,
            charset,
        }
    } else {
        let end = preview_limit_bytes.min(bytes.len());
        BodyAnalysis {
            preview: ResponseBodyPreview {
                kind: BodyKind::Binary,
                encoding: BodyEncoding::Base64,
                preview: STANDARD.encode(&bytes[..end]),
                preview_truncated,
                total_bytes,
            },
            encoding: BodyEncoding::Base64,
            charset: UTF_8,
        }
    }
}

/// Rebuild a preview for already-UTF-8 text after redaction.
pub fn analyze_utf8(bytes: &[u8], preview_limit_bytes: usize) -> BodyAnalysis {
    let total_bytes = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
    let preview_truncated = bytes.len() > preview_limit_bytes;
    let end = preview_end(bytes, preview_limit_bytes, UTF_8);
    let kind = if bytes.is_empty() {
        BodyKind::Empty
    } else {
        BodyKind::Text
    };
    BodyAnalysis {
        preview: ResponseBodyPreview {
            kind,
            encoding: BodyEncoding::Utf8,
            preview: decode_text(UTF_8, &bytes[..end]),
            preview_truncated,
            total_bytes,
        },
        encoding: BodyEncoding::Utf8,
        charset: UTF_8,
    }
}

/// Build a bounded base64 preview from already-redacted binary bytes.
pub fn binary_preview(bytes: &[u8], preview_limit_bytes: usize) -> (String, bool) {
    let end = preview_limit_bytes.min(bytes.len());
    (
        STANDARD.encode(&bytes[..end]),
        bytes.len() > preview_limit_bytes,
    )
}

/// Encode a slice of the cached body for a `http_response_chunk` response.
pub fn chunk_data(encoding: BodyEncoding, charset: &'static Encoding, bytes: &[u8]) -> String {
    match encoding {
        BodyEncoding::Utf8 => decode_text(charset, bytes),
        BodyEncoding::Base64 => STANDARD.encode(bytes),
    }
}

pub(crate) fn decode_text(charset: &'static Encoding, bytes: &[u8]) -> String {
    if ptr::eq(charset, UTF_8) {
        String::from_utf8_lossy(bytes).into_owned()
    } else {
        let (text, _, _) = charset.decode(bytes);
        text.into_owned()
    }
}

fn preview_end(bytes: &[u8], limit: usize, charset: &'static Encoding) -> usize {
    let end = limit.min(bytes.len());
    if ptr::eq(charset, UTF_8) && end < bytes.len() {
        floor_char_boundary(bytes, end)
    } else {
        end
    }
}

fn floor_char_boundary(bytes: &[u8], mut index: usize) -> usize {
    while index > 0 && (bytes[index] & 0b1100_0000) == 0b1000_0000 {
        index -= 1;
    }
    index
}

fn media_type_name(content_type: &str) -> String {
    content_type
        .split(';')
        .next()
        .unwrap_or(content_type)
        .trim()
        .to_ascii_lowercase()
}

fn charset_from_content_type(content_type: &str) -> Option<&'static Encoding> {
    for parameter in content_type.split(';').skip(1) {
        let Some((name, value)) = parameter.split_once('=') else {
            continue;
        };
        if name.trim().eq_ignore_ascii_case("charset") {
            let label = value
                .trim()
                .trim_matches(|character| character == '"' || character == '\'');
            return Encoding::for_label(label.as_bytes());
        }
    }
    None
}

fn is_textual(media_type: &str) -> bool {
    media_type.starts_with("text/")
        || matches!(
            media_type,
            "application/json"
                | "application/xml"
                | "application/javascript"
                | "application/x-javascript"
                | "application/ecmascript"
                | "application/x-www-form-urlencoded"
                | "application/graphql"
                | "application/yaml"
                | "application/x-yaml"
                | "application/toml"
                | "application/sql"
        )
        || media_type.ends_with("+json")
        || media_type.ends_with("+xml")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_body_is_empty() {
        let analysis = analyze(Some("text/plain"), &[], 1024);
        assert_eq!(analysis.preview.kind, BodyKind::Empty);
        assert_eq!(analysis.preview.encoding, BodyEncoding::Utf8);
        assert_eq!(analysis.preview.preview, "");
        assert_eq!(analysis.preview.total_bytes, 0);
        assert!(!analysis.preview.preview_truncated);
    }

    #[test]
    fn json_preview_is_truncated_at_the_limit() {
        let body = br#"{"hello":"world"}"#;
        let analysis = analyze(Some("application/json"), body, 8);
        assert_eq!(analysis.preview.kind, BodyKind::Text);
        assert_eq!(analysis.preview.encoding, BodyEncoding::Utf8);
        assert_eq!(analysis.preview.preview, "{\"hello\"");
        assert_eq!(
            analysis.preview.total_bytes,
            u64::try_from(body.len()).unwrap()
        );
        assert!(analysis.preview.preview_truncated);
    }

    #[test]
    fn utf8_preview_stops_at_a_character_boundary() {
        let analysis = analyze(Some("text/plain; charset=utf-8"), "aéb".as_bytes(), 2);
        assert_eq!(analysis.preview.kind, BodyKind::Text);
        assert_eq!(analysis.preview.preview, "a");
        assert!(analysis.preview.preview_truncated);
    }

    #[test]
    fn invalid_utf8_text_becomes_base64_binary() {
        let analysis = analyze(Some("text/plain"), &[0xFF], 1024);
        assert_eq!(analysis.preview.kind, BodyKind::Binary);
        assert_eq!(analysis.preview.encoding, BodyEncoding::Base64);
        assert_eq!(analysis.preview.preview, "/w==");
        assert_eq!(analysis.encoding, BodyEncoding::Base64);
    }

    #[test]
    fn content_type_charset_is_used_for_decoding() {
        let analysis = analyze(Some("text/plain; charset=windows-1252"), &[0xE9], 1024);
        assert_eq!(analysis.preview.kind, BodyKind::Text);
        assert_eq!(analysis.preview.preview, "é");
        assert_eq!(analysis.encoding, BodyEncoding::Utf8);
    }

    #[test]
    fn missing_content_type_uses_utf8_validity() {
        let text = analyze(None, "plain".as_bytes(), 1024);
        assert_eq!(text.preview.kind, BodyKind::Text);

        let binary = analyze(None, &[0xFF, 0xFE], 1024);
        assert_eq!(binary.preview.kind, BodyKind::Binary);
    }

    #[test]
    fn chunk_data_handles_split_utf8_without_panicking() {
        let bytes = "é".as_bytes();
        let data = chunk_data(BodyEncoding::Utf8, UTF_8, &bytes[..1]);
        assert_eq!(data, "\u{fffd}");
    }

    #[test]
    fn chunk_data_encodes_binary_as_base64() {
        let data = chunk_data(BodyEncoding::Base64, UTF_8, &[0xFF, 0xFE, 0x01]);
        assert_eq!(data, "//4B");
    }

    #[test]
    fn zero_preview_limit_returns_an_empty_preview() {
        let analysis = analyze(Some("application/json"), b"{}", 0);
        assert_eq!(analysis.preview.preview, "");
        assert!(analysis.preview.preview_truncated);
    }

    #[test]
    fn binary_preview_encodes_only_the_bounded_redacted_bytes() {
        let (preview, truncated) = binary_preview(b"\xFF[REDACTED]\xFE", 4);
        assert!(truncated);
        assert_eq!(preview, STANDARD.encode(b"\xFF[RE"));
        let (preview, truncated) = binary_preview(b"\xFF\x00", 16);
        assert!(!truncated);
        assert_eq!(preview, STANDARD.encode(b"\xFF\x00"));
    }
}
