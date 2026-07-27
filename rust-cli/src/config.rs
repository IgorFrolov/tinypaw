use std::env;
use std::fs;
use std::path::PathBuf;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use url::Url;

const DEFAULT_GATEWAY_URL: &str = "https://localhost:8443";

pub struct Settings {
    pub gateway_url: Url,
    pub gateway_api_token: Option<String>,
    pub gateway_ca_cert_file: Option<PathBuf>,
    pub gateway_connect_timeout: Duration,
    pub gateway_timeout: Duration,
}

impl Settings {
    pub fn from_env() -> Result<Self> {
        let gateway_api_token = match non_empty_env("GATEWAY_API_TOKEN") {
            Some(token) => Some(token),
            None => read_optional_secret("GATEWAY_API_TOKEN_FILE")?,
        };
        let gateway_ca_cert_file = non_empty_env("GATEWAY_CA_CERT_FILE")
            .or_else(|| non_empty_env("GATEWAY_TLS_CERT_FILE"))
            .map(PathBuf::from);

        Ok(Self {
            gateway_url: normalize_gateway_url(
                &env::var("GATEWAY_URL").unwrap_or_else(|_| DEFAULT_GATEWAY_URL.to_owned()),
            )?,
            gateway_api_token,
            gateway_ca_cert_file,
            gateway_connect_timeout: Duration::from_millis(env_number(
                "GATEWAY_CONNECT_TIMEOUT_MS",
                3000_u64,
            )?),
            gateway_timeout: Duration::from_millis(env_number("JOB_TIMEOUT_MS", 120_000_u64)?),
        })
    }
}

pub fn normalize_gateway_url(value: &str) -> Result<Url> {
    let mut url = Url::parse(value).map_err(|_| anyhow::anyhow!("GATEWAY_URL_INVALID"))?;
    if url.cannot_be_a_base() || url.host_str().is_none() {
        bail!("GATEWAY_URL_INVALID");
    }
    if url.scheme() != "https" {
        bail!("GATEWAY_HTTPS_REQUIRED");
    }
    if url.query().is_some() || url.fragment().is_some() {
        bail!("GATEWAY_URL_INVALID");
    }

    let path = url.path().trim_end_matches('/').to_owned();
    url.set_path(&path);
    Ok(url)
}

fn read_optional_secret(env_name: &str) -> Result<Option<String>> {
    let Some(path) = non_empty_env(env_name) else {
        return Ok(None);
    };
    let secret = fs::read_to_string(&path)
        .with_context(|| format!("{env_name}_READ_FAILED:{path}"))?
        .trim()
        .to_owned();
    Ok((!secret.is_empty()).then_some(secret))
}

fn non_empty_env(name: &str) -> Option<String> {
    env::var(name)
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

fn env_number<T>(name: &str, default: T) -> Result<T>
where
    T: std::str::FromStr,
    T::Err: std::fmt::Display,
{
    match env::var(name) {
        Ok(value) if !value.is_empty() => value
            .parse()
            .map_err(|error| anyhow::anyhow!("INVALID_ENV:{name}: {error}")),
        _ => Ok(default),
    }
}

#[cfg(test)]
mod tests {
    use super::normalize_gateway_url;

    #[test]
    fn normalizes_trailing_slashes() {
        assert_eq!(
            normalize_gateway_url("https://gateway.example:8443/")
                .unwrap()
                .as_str(),
            "https://gateway.example:8443/",
        );
    }

    #[test]
    fn preserves_an_https_path_prefix() {
        assert_eq!(
            normalize_gateway_url("https://gateway.example/tinypaw/")
                .unwrap()
                .as_str(),
            "https://gateway.example/tinypaw",
        );
    }

    #[test]
    fn rejects_cleartext_and_invalid_urls() {
        assert_eq!(
            normalize_gateway_url("http://localhost:8443")
                .unwrap_err()
                .to_string(),
            "GATEWAY_HTTPS_REQUIRED",
        );
        assert_eq!(
            normalize_gateway_url("not a URL").unwrap_err().to_string(),
            "GATEWAY_URL_INVALID",
        );
    }
}
