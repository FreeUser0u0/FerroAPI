//! cURL command import.

use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::models::import::{ImportFormat, ImportPlan, ImportWarning, PlannedRequest};
use crate::models::request::{
    AuthConfig, HttpMethod, KeyValuePair, MultipartField, MultipartFieldKind, RequestBody,
    RequestFile, RequestTransport,
};

use super::naming::{clean_display_name, safe_relative_file};

const MAX_TEXT_BYTES: usize = 1024 * 1024;

pub fn parse(input: &str) -> FerroResult<ImportPlan> {
    if input.len() > MAX_TEXT_BYTES {
        return Err(FerroError::new(
            ErrorCode::InvalidInput,
            "cURL commands must be 1 MiB or smaller",
        ));
    }
    let tokens = tokenize(input)?;
    if tokens.is_empty() {
        return Err(FerroError::new(
            ErrorCode::InvalidInput,
            "Paste a cURL command first",
        ));
    }

    let mut warnings = Vec::new();
    let mut method: Option<HttpMethod> = None;
    let mut headers: Vec<KeyValuePair> = Vec::new();
    let mut content_type: Option<String> = None;
    let mut data: Vec<String> = Vec::new();
    let mut forms: Vec<String> = Vec::new();
    let mut url: Option<String> = None;
    let mut user: Option<String> = None;
    let mut get = false;
    let mut force_json = false;
    let mut timeout_ms: Option<u64> = None;

    let mut index = usize::from(is_curl_command(&tokens[0]));
    while index < tokens.len() {
        let token = tokens[index].clone();
        let (flag, inline) = split_option(&token);
        let value = |index: &mut usize| -> String {
            if let Some(value) = inline.clone() {
                return value;
            }
            *index += 1;
            tokens.get(*index).cloned().unwrap_or_default()
        };

        if let Some(short) = short_inline_value(&token) {
            match short.0 {
                'X' => method = Some(parse_method(&short.1)),
                'H' => add_header(&short.1, &mut headers, &mut content_type, &mut warnings),
                'd' => data.push(short.1),
                'F' => forms.push(short.1),
                'u' => user = Some(short.1),
                _ => warnings.push(ImportWarning::new("cURL", "An option was ignored.")),
            }
            index += 1;
            continue;
        }

        match flag.as_str() {
            "-X" | "--request" => method = Some(parse_method(&value(&mut index))),
            "-H" | "--header" => add_header(
                &value(&mut index),
                &mut headers,
                &mut content_type,
                &mut warnings,
            ),
            "-d" | "--data" | "--data-raw" | "--data-ascii" | "--data-binary"
            | "--data-urlencode" => {
                let payload = value(&mut index);
                if let Some(file) = payload.strip_prefix('@') {
                    warnings.push(ImportWarning::new(
                        file,
                        "File data from cURL was skipped. Attach the file in the body editor.",
                    ));
                } else {
                    data.push(payload);
                }
            }
            "--json" => {
                force_json = true;
                data.push(value(&mut index));
            }
            "-F" | "--form" => forms.push(value(&mut index)),
            "-u" | "--user" => user = Some(value(&mut index)),
            "--url" => url = Some(value(&mut index)),
            "-G" | "--get" => get = true,
            "-I" | "--head" => method = Some(HttpMethod::Head),
            "--max-time" => {
                if let Ok(seconds) = value(&mut index).parse::<f64>()
                    && seconds > 0.0
                {
                    timeout_ms = Some((seconds * 1000.0).round() as u64);
                }
            }
            "-k" | "--insecure" => warnings.push(ImportWarning::new(
                "cURL",
                "TLS verification is always enforced and cannot be disabled.",
            )),
            "--compressed" => warnings.push(ImportWarning::new(
                "cURL",
                "Compressed responses are already supported.",
            )),
            "-s"
            | "--silent"
            | "-S"
            | "--show-error"
            | "-v"
            | "--verbose"
            | "-i"
            | "--include"
            | "-L"
            | "--location"
            | "-o"
            | "--output"
            | "-A"
            | "--user-agent"
            | "-e"
            | "--referer"
            | "-b"
            | "--cookie"
            | "-c"
            | "--cookie-jar"
            | "-w"
            | "--write-out"
            | "--http1.1"
            | "--http2"
            | "--no-progress-meter" => {}
            option if option.starts_with("--") => warnings.push(ImportWarning::new(
                "cURL",
                format!("The option {option} is not supported and was ignored."),
            )),
            option if option.starts_with('-') && option.len() > 1 => {
                warnings.push(ImportWarning::new(
                    "cURL",
                    format!("The option {option} is not supported and was ignored."),
                ));
            }
            _ => {
                if url.is_some() {
                    warnings.push(ImportWarning::new(
                        "cURL",
                        "Only the first URL in the command was imported.",
                    ));
                } else {
                    url = Some(token.clone());
                }
            }
        }
        index += 1;
    }

    let raw_url =
        url.ok_or_else(|| FerroError::new(ErrorCode::InvalidInput, "The cURL command has no URL"))?;
    let raw_url = normalize_url(&raw_url);
    let source_name = url_label(&raw_url);
    let mut plan = ImportPlan::new(ImportFormat::Curl, source_name.clone());
    plan.warnings = warnings;

    let mut params = Vec::new();
    let mut body = RequestBody::None;
    if get {
        for pair in data.join("&").split('&').filter(|pair| !pair.is_empty()) {
            let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
            params.push(KeyValuePair {
                key: key.to_owned(),
                value: value.to_owned(),
                enabled: true,
            });
        }
    } else if !forms.is_empty() {
        let fields = forms
            .iter()
            .map(|form| parse_form(form, &raw_url, &mut plan.warnings))
            .collect();
        body = RequestBody::Multipart { fields };
    } else if !data.is_empty() {
        body = build_body(&data.join("&"), content_type.as_deref(), force_json);
    }

    let method = method.unwrap_or(
        if get || (matches!(&body, RequestBody::None) && params.is_empty()) {
            HttpMethod::Get
        } else {
            HttpMethod::Post
        },
    );
    let auth = match user {
        Some(user) => {
            let (username, password) = user.split_once(':').unwrap_or((&user, ""));
            AuthConfig::Basic {
                username: username.to_owned(),
                password: password.to_owned(),
            }
        }
        None => AuthConfig::None,
    };
    let name = clean_display_name(&request_name(&raw_url), "cURL request");
    let request = RequestFile {
        version: 1,
        transport: RequestTransport::Http,
        method,
        url: raw_url,
        params,
        headers,
        auth,
        body,
        settings: crate::models::request::RequestSettings {
            timeout_ms,
            follow_redirects: None,
        },
        description: None,
        extra: serde_json::Map::new(),
    };
    plan.requests.push(PlannedRequest {
        folder: String::new(),
        name,
        request,
    });
    Ok(plan)
}

fn is_curl_command(token: &str) -> bool {
    let name = token.to_ascii_lowercase();
    name == "curl" || name == "curl.exe"
}

fn split_option(token: &str) -> (String, Option<String>) {
    if token.starts_with("--")
        && let Some((flag, value)) = token.split_once('=')
    {
        return (flag.to_owned(), Some(value.to_owned()));
    }
    (token.to_owned(), None)
}

fn short_inline_value(token: &str) -> Option<(char, String)> {
    if token.starts_with("--") || token.len() < 3 || !token.starts_with('-') {
        return None;
    }
    let mut characters = token.chars();
    characters.next()?;
    let flag = characters.next()?;
    if !matches!(flag, 'X' | 'H' | 'd' | 'F' | 'u') {
        return None;
    }
    let value = characters.as_str();
    if value.is_empty() {
        None
    } else {
        Some((flag, value.to_owned()))
    }
}

fn add_header(
    raw: &str,
    headers: &mut Vec<KeyValuePair>,
    content_type: &mut Option<String>,
    warnings: &mut Vec<ImportWarning>,
) {
    if let Some(file) = raw.strip_prefix('@') {
        warnings.push(ImportWarning::new(
            file,
            "Headers loaded from a cURL header file were skipped.",
        ));
        return;
    }
    let Some((key, value)) = raw.split_once(':') else {
        if let Some(key) = raw.strip_suffix(';') {
            headers.push(KeyValuePair {
                key: key.trim().to_owned(),
                value: String::new(),
                enabled: true,
            });
        }
        return;
    };
    let key = key.trim();
    if key.is_empty()
        || key.eq_ignore_ascii_case("host")
        || key.eq_ignore_ascii_case("content-length")
    {
        return;
    }
    let value = value.trim_start();
    if key.eq_ignore_ascii_case("content-type") {
        *content_type = Some(value.to_owned());
        return;
    }
    headers.push(KeyValuePair {
        key: key.to_owned(),
        value: value.to_owned(),
        enabled: true,
    });
}

fn build_body(raw: &str, content_type: Option<&str>, force_json: bool) -> RequestBody {
    let content_type = content_type.unwrap_or_default().to_ascii_lowercase();
    if force_json || content_type.contains("json") {
        RequestBody::Json {
            raw: raw.to_owned(),
        }
    } else if content_type.contains("xml") {
        RequestBody::Xml {
            raw: raw.to_owned(),
        }
    } else if content_type.contains("x-www-form-urlencoded") {
        RequestBody::FormUrlEncoded {
            fields: raw
                .split('&')
                .filter(|pair| !pair.is_empty())
                .map(|pair| {
                    let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
                    KeyValuePair {
                        key: key.to_owned(),
                        value: value.to_owned(),
                        enabled: true,
                    }
                })
                .collect(),
        }
    } else if raw.trim_start().starts_with(['{', '[']) {
        RequestBody::Json {
            raw: raw.to_owned(),
        }
    } else {
        RequestBody::Text {
            raw: raw.to_owned(),
        }
    }
}

fn parse_form(raw: &str, path: &str, warnings: &mut Vec<ImportWarning>) -> MultipartField {
    let (key, value) = raw.split_once('=').unwrap_or((raw, ""));
    let value = value.trim_matches('"');
    if let Some(file) = value.strip_prefix('@') {
        let file = file.split(';').next().unwrap_or(file).trim_matches('"');
        let safe = safe_relative_file(file);
        if safe.is_none() {
            warnings.push(ImportWarning::new(
                path,
                "A cURL file part pointed outside the workspace. Attach a workspace file instead.",
            ));
        }
        return MultipartField {
            key: key.to_owned(),
            value: String::new(),
            enabled: safe.is_some(),
            kind: MultipartFieldKind::File,
            file_path: safe,
        };
    }
    MultipartField {
        key: key.to_owned(),
        value: value.split(';').next().unwrap_or(value).to_owned(),
        enabled: true,
        kind: MultipartFieldKind::Text,
        file_path: None,
    }
}

fn normalize_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.starts_with("http://")
        || trimmed.starts_with("https://")
        || trimmed.contains("://")
        || trimmed.contains("{{")
    {
        trimmed.to_owned()
    } else {
        format!("http://{trimmed}")
    }
}

fn url_label(raw: &str) -> String {
    if let Ok(url) = url::Url::parse(raw)
        && let Some(host) = url.host_str()
    {
        return host.to_owned();
    }
    "cURL request".to_owned()
}

fn request_name(raw: &str) -> String {
    if let Ok(url) = url::Url::parse(raw) {
        let path = url.path().trim_matches('/');
        if let Some(segment) = path
            .rsplit('/')
            .next()
            .filter(|segment| !segment.is_empty())
        {
            return segment.to_owned();
        }
        if let Some(host) = url.host_str() {
            return host.to_owned();
        }
    }
    "cURL request".to_owned()
}

fn parse_method(raw: &str) -> HttpMethod {
    match raw.trim().to_ascii_uppercase().as_str() {
        "POST" => HttpMethod::Post,
        "PUT" => HttpMethod::Put,
        "PATCH" => HttpMethod::Patch,
        "DELETE" => HttpMethod::Delete,
        "HEAD" => HttpMethod::Head,
        "OPTIONS" => HttpMethod::Options,
        _ => HttpMethod::Get,
    }
}

fn tokenize(input: &str) -> FerroResult<Vec<String>> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut chars = input.chars().peekable();
    let mut quote: Option<char> = None;
    let mut started = false;
    while let Some(character) = chars.next() {
        match quote {
            Some(delimiter) => {
                if character == delimiter {
                    quote = None;
                } else if character == '\\' && delimiter == '"' {
                    if let Some(next) = chars.next() {
                        current.push(next);
                    }
                } else {
                    current.push(character);
                }
            }
            None => match character {
                '\'' | '"' => {
                    quote = Some(character);
                    started = true;
                }
                '\\' => match chars.next() {
                    Some('\r') => {
                        if chars.peek() == Some(&'\n') {
                            chars.next();
                        }
                    }
                    Some('\n') => {}
                    Some(next) => {
                        current.push(next);
                        started = true;
                    }
                    None => {}
                },
                character if character.is_whitespace() => {
                    if started || !current.is_empty() {
                        tokens.push(std::mem::take(&mut current));
                        started = false;
                    }
                }
                _ => {
                    current.push(character);
                    started = true;
                }
            },
        }
    }
    if quote.is_some() {
        return Err(FerroError::new(
            ErrorCode::Parse,
            "The cURL command has an unclosed quote",
        ));
    }
    if started || !current.is_empty() {
        tokens.push(current);
    }
    Ok(tokens)
}

#[cfg(test)]
mod tests {
    use super::{parse, tokenize};
    use crate::models::request::{AuthConfig, HttpMethod, RequestBody};

    #[test]
    fn tokenizes_single_and_double_quotes() {
        assert_eq!(
            tokenize(r#"curl -H 'X-Test: a b' "https://example.test?a=1""#).expect("tokens"),
            vec!["curl", "-H", "X-Test: a b", "https://example.test?a=1"]
        );
    }

    #[test]
    fn parses_a_post_with_json_and_auth() {
        let plan = parse(
            r#"curl -X POST https://api.example.test/users \
                -H 'Content-Type: application/json' \
                -H 'X-Test: yes' \
                -u ada:secret \
                -d '{"name":"Ada"}'"#,
        )
        .expect("parse");
        let request = &plan.requests[0].request;
        assert_eq!(request.method, HttpMethod::Post);
        assert_eq!(request.headers.len(), 1);
        assert!(matches!(request.auth, AuthConfig::Basic { .. }));
        assert!(matches!(request.body, RequestBody::Json { .. }));
    }

    #[test]
    fn turns_get_data_into_query_parameters() {
        let plan = parse("curl -G https://example.test/search -d q=rust -d page=2").expect("parse");
        let request = &plan.requests[0].request;
        assert_eq!(request.method, HttpMethod::Get);
        assert_eq!(request.params.len(), 2);
        assert!(matches!(request.body, RequestBody::None));
    }

    #[test]
    fn parses_multipart_text_and_file_parts() {
        let plan = parse(
            "curl https://example.test/upload -F name=Ada -F 'avatar=@data/avatar.png;type=image/png'",
        )
        .expect("parse");
        let RequestBody::Multipart { fields } = &plan.requests[0].request.body else {
            panic!("expected multipart");
        };
        assert_eq!(fields.len(), 2);
        assert_eq!(fields[1].file_path.as_deref(), Some("data/avatar.png"));
    }

    #[test]
    fn warns_about_unsupported_options() {
        let plan = parse("curl -k --unknown https://example.test").expect("parse");
        assert_eq!(plan.warnings.len(), 2);
    }
}
