//! GraphQL request payload construction.
//!
//! GraphQL requests are sent as a JSON object with a `query`, an optional
//! `operationName` and a `variables` object. Keeping the construction here
//! lets the HTTP client and snippet generator share one validated encoding.

use serde::Serialize;
use serde_json::{Map, Value};

use crate::error::{ErrorCode, FerroError, FerroResult};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GraphqlPayload<'a> {
    query: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    operation_name: Option<&'a str>,
    variables: Value,
}

/// Build the compact JSON payload for a GraphQL request body.
///
/// Keys are emitted in a stable order (`query`, optional `operationName`,
/// `variables`) so sent bodies and snippets are deterministic. Invalid
/// variables never echo their contents in errors, since they may hold secrets.
pub fn build_payload(query: &str, variables: &str, operation_name: &str) -> FerroResult<String> {
    if query.trim().is_empty() {
        return Err(FerroError::new(
            ErrorCode::InvalidInput,
            "Enter a GraphQL query before sending the request",
        ));
    }

    let variables_value = parse_variables(variables)?;
    let operation_name = operation_name.trim();
    let payload = GraphqlPayload {
        query,
        operation_name: (!operation_name.is_empty()).then_some(operation_name),
        variables: variables_value,
    };
    serde_json::to_string(&payload).map_err(|error| {
        FerroError::new(ErrorCode::Internal, "Could not build the GraphQL payload")
            .with_detail(error.to_string())
    })
}

fn parse_variables(raw: &str) -> FerroResult<Value> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(Value::Object(Map::new()));
    }
    let value: Value = serde_json::from_str(trimmed).map_err(|_| {
        FerroError::new(
            ErrorCode::InvalidInput,
            "GraphQL variables must be a valid JSON object",
        )
    })?;
    if !value.is_object() {
        return Err(FerroError::new(
            ErrorCode::InvalidInput,
            "GraphQL variables must be a JSON object",
        ));
    }
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::request::RequestBody;

    #[test]
    fn builds_a_compact_payload_with_operation_name() {
        let payload = build_payload(
            "query Viewer($id: ID!) { viewer(id: $id) { id } }",
            "{ \"id\": 1 }",
            "Viewer",
        )
        .expect("payload");
        assert_eq!(
            payload,
            r#"{"query":"query Viewer($id: ID!) { viewer(id: $id) { id } }","operationName":"Viewer","variables":{"id":1}}"#
        );
    }

    #[test]
    fn empty_variables_become_an_empty_object_and_blank_operation_names_are_omitted() {
        let payload = build_payload("  query { viewer { id } }  ", "   ", "   ").expect("payload");
        assert_eq!(
            payload,
            r#"{"query":"  query { viewer { id } }  ","variables":{}}"#
        );
    }

    #[test]
    fn operation_names_are_trimmed_and_keep_key_order() {
        let payload = build_payload(
            "query Viewer { viewer { id } }",
            r#"{"b": 2, "a": 1}"#,
            "  Viewer  ",
        )
        .expect("payload");
        assert!(payload.starts_with(
            r#"{"query":"query Viewer { viewer { id } }","operationName":"Viewer","variables":"#
        ));
        let value: Value = serde_json::from_str(&payload).expect("json");
        assert_eq!(value["variables"], serde_json::json!({"a": 1, "b": 2}));
    }

    #[test]
    fn rejects_an_empty_query() {
        for query in ["", "   ", "\n\t"] {
            let error = build_payload(query, "{}", "").expect_err("empty query");
            assert_eq!(error.code, ErrorCode::InvalidInput);
            assert_eq!(
                error.message,
                "Enter a GraphQL query before sending the request"
            );
        }
    }

    #[test]
    fn rejects_invalid_variables_without_echoing_their_contents() {
        let secret = r#"{"token":"super-secret-variable","oops": }"#;
        let error = build_payload("query { viewer { id } }", secret, "").expect_err("bad json");
        assert_eq!(error.code, ErrorCode::InvalidInput);
        assert_eq!(
            error.message,
            "GraphQL variables must be a valid JSON object"
        );
        assert!(error.detail.is_none());
        assert!(!error.message.contains("super-secret-variable"));
    }

    #[test]
    fn rejects_non_object_variables() {
        for raw in ["[]", "\"text\"", "42", "true", "null"] {
            let error = build_payload("query { viewer { id } }", raw, "").expect_err("non-object");
            assert_eq!(error.code, ErrorCode::InvalidInput, "raw: {raw}");
            assert_eq!(error.message, "GraphQL variables must be a JSON object");
        }
    }

    #[test]
    fn graphql_body_round_trips_through_serde() {
        let body = RequestBody::Graphql {
            query: "query { viewer { id } }".to_owned(),
            variables: r#"{"id":1}"#.to_owned(),
            operation_name: "Viewer".to_owned(),
        };
        let value = serde_json::to_value(&body).expect("serialize");
        assert_eq!(
            value,
            serde_json::json!({
                "type": "graphql",
                "query": "query { viewer { id } }",
                "variables": "{\"id\":1}",
                "operationName": "Viewer"
            })
        );
        assert_eq!(
            serde_json::from_value::<RequestBody>(value).expect("deserialize"),
            body
        );

        let omitted = RequestBody::Graphql {
            query: "query { viewer { id } }".to_owned(),
            variables: String::new(),
            operation_name: String::new(),
        };
        let value = serde_json::to_value(&omitted).expect("serialize");
        assert_eq!(
            value,
            serde_json::json!({
                "type": "graphql",
                "query": "query { viewer { id } }",
                "variables": ""
            })
        );
        assert!(value.get("operationName").is_none());
        assert_eq!(
            serde_json::from_value::<RequestBody>(value).expect("deserialize"),
            omitted
        );

        let minimal: RequestBody =
            serde_json::from_value(serde_json::json!({"type": "graphql", "query": "query { id }"}))
                .expect("defaults");
        assert_eq!(
            minimal,
            RequestBody::Graphql {
                query: "query { id }".to_owned(),
                variables: String::new(),
                operation_name: String::new(),
            }
        );
    }
}
