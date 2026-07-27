use std::fs;
use std::io::{BufRead, BufReader};

use anyhow::{Context, Result, bail};
use chrono::{DateTime, SecondsFormat, Utc};
use reqwest::Method;
use reqwest::blocking::{Client, RequestBuilder, Response};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::Url;

use crate::config::Settings;

pub struct GatewayClient {
    base_url: Url,
    api_token: Option<String>,
    client: Client,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnAccepted {
    pub job_id: String,
    pub turn_id: String,
    pub session_id: String,
    pub events_url: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    pub id: String,
    pub status: String,
    pub version: String,
    pub updated_at: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TurnRequest<'a> {
    input: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    session_id: Option<&'a str>,
}

#[derive(Serialize)]
struct SkillRequest<'a> {
    content: &'a str,
}

#[derive(Deserialize)]
struct HealthResponse {
    status: String,
}

#[derive(Deserialize)]
struct SessionsResponse {
    sessions: Vec<SessionSummary>,
}

#[derive(Deserialize)]
struct SessionResponse {
    session: Value,
}

#[derive(Deserialize)]
struct SkillsResponse {
    skills: Vec<String>,
}

#[derive(Deserialize)]
struct SkillResponse {
    skill: Skill,
}

#[derive(Deserialize)]
struct Skill {
    content: String,
}

impl GatewayClient {
    pub fn new(settings: &Settings) -> Result<Self> {
        let mut builder = Client::builder()
            .connect_timeout(settings.gateway_connect_timeout)
            .timeout(settings.gateway_timeout);

        if let Some(path) = &settings.gateway_ca_cert_file {
            let pem = fs::read(path)
                .with_context(|| format!("GATEWAY_CA_CERT_READ_FAILED:{}", path.display()))?;
            let certificate =
                reqwest::Certificate::from_pem(&pem).context("GATEWAY_CA_CERT_INVALID")?;
            builder = builder.add_root_certificate(certificate);
        }

        Ok(Self {
            base_url: settings.gateway_url.clone(),
            api_token: settings.gateway_api_token.clone(),
            client: builder.build().context("GATEWAY_CLIENT_FAILED")?,
        })
    }

    pub fn health(&self) -> Result<()> {
        let response: HealthResponse = self.send_json(
            self.client.get(self.endpoint(&["health"])?),
            "GATEWAY_HEALTH_FAILED",
        )?;
        if response.status != "ok" {
            bail!("GATEWAY_UNHEALTHY");
        }
        Ok(())
    }

    pub fn submit_turn(&self, input: &str, session_id: Option<&str>) -> Result<TurnAccepted> {
        let request = self.authorized(
            self.client
                .post(self.endpoint(&["v1", "turns"])?)
                .json(&TurnRequest { input, session_id }),
        )?;
        self.send_json(request, "GATEWAY_TURN_SUBMIT_FAILED")
    }

    pub fn wait_for_result<F>(&self, events_url: &str, mut on_delta: F) -> Result<String>
    where
        F: FnMut(&str) -> Result<()>,
    {
        let url = resolve_events_url(&self.base_url, events_url)?;
        let response = self
            .authorized(self.client.get(url))?
            .send()
            .map_err(|error| request_error("GATEWAY_SSE_REQUEST_FAILED", &error))?;
        let response = ensure_success(response, "GATEWAY_SSE_REQUEST_FAILED")?;

        let mut event_name = String::new();
        let mut event_data = String::new();
        for line in BufReader::new(response).lines() {
            let line = line.context("GATEWAY_SSE_READ_FAILED")?;
            if line.is_empty() {
                if !event_name.is_empty() {
                    if let Some(delta) = response_delta(&event_name, &event_data)? {
                        on_delta(&delta)?;
                    }
                    if let Some(result) = terminal_event(&event_name, &event_data)? {
                        return Ok(result);
                    }
                }
                event_name.clear();
                event_data.clear();
                continue;
            }
            if let Some(value) = line.strip_prefix("event:") {
                event_name = value.trim().to_owned();
            } else if let Some(value) = line.strip_prefix("data:") {
                if !event_data.is_empty() {
                    event_data.push('\n');
                }
                event_data.push_str(value.trim_start());
            }
        }
        bail!("GATEWAY_STREAM_ENDED");
    }

    pub fn list_sessions(&self) -> Result<Vec<SessionSummary>> {
        let request = self.authorized(self.client.get(self.endpoint(&["v1", "sessions"])?))?;
        let response: SessionsResponse = self.send_json(request, "GATEWAY_SESSION_LIST_FAILED")?;
        Ok(response.sessions)
    }

    pub fn get_session(&self, session_id: &str) -> Result<Value> {
        let request = self.authorized(
            self.client
                .get(self.endpoint(&["v1", "sessions", session_id])?),
        )?;
        let response: SessionResponse = self.send_json(request, "GATEWAY_SESSION_GET_FAILED")?;
        Ok(response.session)
    }

    pub fn list_skills(&self) -> Result<Vec<String>> {
        let request = self.authorized(self.client.get(self.endpoint(&["v1", "skills"])?))?;
        let response: SkillsResponse = self.send_json(request, "GATEWAY_SKILL_LIST_FAILED")?;
        Ok(response.skills)
    }

    pub fn get_skill(&self, name: &str) -> Result<String> {
        let request = self.authorized(self.client.get(self.endpoint(&["v1", "skills", name])?))?;
        let response: SkillResponse = self.send_json(request, "GATEWAY_SKILL_GET_FAILED")?;
        Ok(response.skill.content)
    }

    pub fn put_skill(&self, name: &str, content: &str) -> Result<()> {
        let request = self.authorized(
            self.client
                .request(Method::PUT, self.endpoint(&["v1", "skills", name])?)
                .json(&SkillRequest { content }),
        )?;
        let _: SkillResponse = self.send_json(request, "GATEWAY_SKILL_PUT_FAILED")?;
        Ok(())
    }

    fn authorized(&self, request: RequestBuilder) -> Result<RequestBuilder> {
        let token = self
            .api_token
            .as_deref()
            .context("GATEWAY_API_TOKEN_REQUIRED")?;
        Ok(request.bearer_auth(token))
    }

    fn endpoint(&self, segments: &[&str]) -> Result<Url> {
        let mut url = self.base_url.clone();
        {
            let mut path = url
                .path_segments_mut()
                .map_err(|_| anyhow::anyhow!("GATEWAY_URL_INVALID"))?;
            path.pop_if_empty();
            for segment in segments {
                path.push(segment);
            }
        }
        Ok(url)
    }

    fn send_json<T>(&self, request: RequestBuilder, context: &str) -> Result<T>
    where
        T: DeserializeOwned,
    {
        let response = request
            .send()
            .map_err(|error| request_error(context, &error))?;
        let response = ensure_success(response, context)?;
        response.json().with_context(|| context.to_owned())
    }
}

impl SessionSummary {
    pub fn formatted_updated_at(&self) -> String {
        self.updated_at
            .parse::<i64>()
            .ok()
            .and_then(DateTime::<Utc>::from_timestamp_millis)
            .map(|value| value.to_rfc3339_opts(SecondsFormat::Millis, true))
            .unwrap_or_else(|| self.updated_at.clone())
    }
}

fn ensure_success(response: Response, context: &str) -> Result<Response> {
    if response.status().is_success() {
        return Ok(response);
    }

    let status = response.status();
    let body = response.text().unwrap_or_default();
    if let Ok(value) = serde_json::from_str::<Value>(&body)
        && let Some(error) = value.get("error").and_then(Value::as_str)
    {
        bail!("{error}");
    }
    bail!("{context}: HTTP {status}");
}

fn request_error(context: &str, error: &reqwest::Error) -> anyhow::Error {
    let mut message = format!("{context}: {error}");
    let mut source = std::error::Error::source(error);
    while let Some(cause) = source {
        message.push_str(": ");
        message.push_str(&cause.to_string());
        source = cause.source();
    }
    anyhow::anyhow!("{message}")
}

fn resolve_events_url(base_url: &Url, value: &str) -> Result<Url> {
    let url = base_url
        .join(value)
        .map_err(|_| anyhow::anyhow!("GATEWAY_EVENTS_URL_INVALID"))?;
    if url.origin() != base_url.origin() || url.scheme() != "https" {
        bail!("GATEWAY_EVENTS_URL_INVALID");
    }
    Ok(url)
}

fn terminal_event(event: &str, data: &str) -> Result<Option<String>> {
    let value: Value = serde_json::from_str(data).context("GATEWAY_SSE_INVALID_EVENT")?;
    match event {
        "completed" => Ok(Some(display_json_value(
            value.get("result").unwrap_or(&Value::Null),
        ))),
        "failed" | "error" => {
            let error = value
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("JOB_FAILED");
            bail!("{error}");
        }
        _ => Ok(None),
    }
}

fn response_delta(event: &str, data: &str) -> Result<Option<String>> {
    if event != "response.output_text.delta" {
        return Ok(None);
    }
    let value: Value = serde_json::from_str(data).context("GATEWAY_SSE_INVALID_EVENT")?;
    value
        .get("delta")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .map(Some)
        .context("GATEWAY_SSE_INVALID_EVENT")
}

fn display_json_value(value: &Value) -> String {
    match value {
        Value::String(value) => value.clone(),
        value => value.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::{resolve_events_url, response_delta, terminal_event};
    use url::Url;

    #[test]
    fn reads_completed_sse_results() {
        assert_eq!(
            terminal_event("completed", r#"{"result":"done"}"#)
                .unwrap()
                .as_deref(),
            Some("done"),
        );
    }

    #[test]
    fn propagates_failed_sse_results() {
        assert_eq!(
            terminal_event("failed", r#"{"error":"SESSION_LOCKED"}"#)
                .unwrap_err()
                .to_string(),
            "SESSION_LOCKED",
        );
    }

    #[test]
    fn reads_responses_api_text_deltas() {
        assert_eq!(
            response_delta("response.output_text.delta", r#"{"delta":"hello"}"#,)
                .unwrap()
                .as_deref(),
            Some("hello"),
        );
        assert_eq!(response_delta("state", "{}").unwrap(), None);
        assert_eq!(
            response_delta("response.output_text.delta", r#"{"delta":42}"#)
                .unwrap_err()
                .to_string(),
            "GATEWAY_SSE_INVALID_EVENT",
        );
    }

    #[test]
    fn rejects_cross_origin_sse_urls_before_authorization() {
        let base = Url::parse("https://gateway.example").unwrap();
        assert_eq!(
            resolve_events_url(&base, "https://attacker.example/events")
                .unwrap_err()
                .to_string(),
            "GATEWAY_EVENTS_URL_INVALID",
        );
    }
}
