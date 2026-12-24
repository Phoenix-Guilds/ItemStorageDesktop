use base64::{engine::general_purpose, Engine as _};
use reqwest::header::{HeaderMap, HeaderValue, ACCEPT, AUTHORIZATION, CONTENT_TYPE, USER_AGENT};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

static GITHUB_AUTH_RETRY_AFTER_UNIX: AtomicU64 = AtomicU64::new(0);
static GITHUB_ANONYMOUS_RETRY_AFTER_UNIX: AtomicU64 = AtomicU64::new(0);

fn github_client() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
}

fn github_content_payload(
    message: &str,
    content: &str,
    remote_sha: Option<String>,
) -> serde_json::Value {
    let mut body = serde_json::json!({
        "message": message,
        "content": content,
        "branch": "data"
    });
    if let Some(sha) = remote_sha {
        body["sha"] = serde_json::Value::String(sha);
    }
    body
}

async fn github_json_request(
    request: reqwest::RequestBuilder,
    authenticated: bool,
) -> Result<serde_json::Value, Box<dyn std::error::Error + Send + Sync>> {
    let response = send_github_request(request, authenticated).await?;
    let status = response.status();
    let body = response.text().await?;
    let json: serde_json::Value = serde_json::from_str(&body)
        .map_err(|_| format!("GitHub Error ({}): {}", status, body))?;
    if !status.is_success() {
        let message = json["message"].as_str().unwrap_or(&body);
        return Err(format!("GitHub Error ({}): {}", status, message).into());
    }
    Ok(json)
}

async fn send_github_request(
    request: reqwest::RequestBuilder,
    authenticated: bool,
) -> Result<reqwest::Response, Box<dyn std::error::Error + Send + Sync>> {
    wait_for_github_rate_limit(authenticated)?;
    let response = request.send().await?;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    if let Some(retry_at) = github_retry_until(response.status(), response.headers(), now) {
        let retry_after = github_retry_state(authenticated);
        let mut current = retry_after.load(Ordering::Relaxed);
        while retry_at > current {
            match retry_after.compare_exchange_weak(
                current,
                retry_at,
                Ordering::Relaxed,
                Ordering::Relaxed,
            ) {
                Ok(_) => break,
                Err(updated) => current = updated,
            }
        }
    }
    Ok(response)
}

fn github_retry_state(authenticated: bool) -> &'static AtomicU64 {
    if authenticated {
        &GITHUB_AUTH_RETRY_AFTER_UNIX
    } else {
        &GITHUB_ANONYMOUS_RETRY_AFTER_UNIX
    }
}

fn wait_for_github_rate_limit(authenticated: bool) -> Result<(), std::io::Error> {
    let retry_after = github_retry_state(authenticated);
    loop {
        let retry_at = retry_after.load(Ordering::Relaxed);
        if retry_at == 0 {
            return Ok(());
        }
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        if retry_at <= now {
            let _ = retry_after.compare_exchange(retry_at, 0, Ordering::Relaxed, Ordering::Relaxed);
            continue;
        }
        return Err(std::io::Error::new(
            std::io::ErrorKind::WouldBlock,
            format!("Лимит запросов GitHub активен; повторить после Unix-времени {retry_at}"),
        ));
    }
}

fn github_retry_until(status: reqwest::StatusCode, headers: &HeaderMap, now: u64) -> Option<u64> {
    let retry_after = headers
        .get("retry-after")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok());
    if matches!(status.as_u16(), 403 | 429) {
        if let Some(seconds) = retry_after {
            return Some(now.saturating_add(seconds.max(1)));
        }
    }

    let remaining = headers
        .get("x-ratelimit-remaining")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok());
    if remaining == Some(0) {
        let reset = headers
            .get("x-ratelimit-reset")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<u64>().ok());
        return Some(
            reset
                .filter(|reset| *reset > now)
                .unwrap_or_else(|| now.saturating_add(60)),
        );
    }
    if status.as_u16() == 429 {
        return Some(now.saturating_add(60));
    }
    None
}

async fn upload_large_file_via_git_api(
    client: &reqwest::Client,
    token: &str,
    file_content: &str,
    path_in_repo: &str,
    message: &str,
    expected_parent_sha: Option<&str>,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let api_root = "https://api.github.com/repos/Phoenix-Guilds/ItemStorageBrowser";
    let authenticated = !token.is_empty();
    let headers = {
        let mut headers = get_gh_headers(token);
        headers.insert(ACCEPT, HeaderValue::from_static("application/vnd.github+json"));
        headers
    };

    let reference = github_json_request(
        client
            .get(format!("{api_root}/git/ref/heads/data"))
            .headers(headers.clone()),
        authenticated,
    )
    .await?;
    let parent_sha = reference["object"]["sha"]
        .as_str()
        .ok_or("GitHub не вернул SHA ветки data")?;
    if expected_parent_sha.is_some_and(|expected| expected != parent_sha) {
        return Err("Ветка GitHub изменилась во время синхронизации; повторите попытку.".into());
    }

    let blob = github_json_request(
        client
            .post(format!("{api_root}/git/blobs"))
            .headers(headers.clone())
            .json(&serde_json::json!({
                "content": general_purpose::STANDARD.encode(file_content),
                "encoding": "base64"
            })),
        authenticated,
    )
    .await?;
    let blob_sha = blob["sha"].as_str().ok_or("GitHub не вернул SHA blob")?;

    let commit = github_json_request(
        client
            .get(format!("{api_root}/git/commits/{parent_sha}"))
            .headers(headers.clone()),
        authenticated,
    )
    .await?;
    let base_tree_sha = commit["tree"]["sha"]
        .as_str()
        .ok_or("GitHub не вернул SHA дерева")?;

    let tree = github_json_request(
        client
            .post(format!("{api_root}/git/trees"))
            .headers(headers.clone())
            .json(&serde_json::json!({
                "base_tree": base_tree_sha,
                "tree": [{
                    "path": path_in_repo,
                    "mode": "100644",
                    "type": "blob",
                    "sha": blob_sha
                }]
            })),
        authenticated,
    )
    .await?;
    let tree_sha = tree["sha"].as_str().ok_or("GitHub не вернул SHA дерева")?;

    let new_commit = github_json_request(
        client
            .post(format!("{api_root}/git/commits"))
            .headers(headers.clone())
            .json(&serde_json::json!({
                "message": message,
                "tree": tree_sha,
                "parents": [parent_sha]
            })),
        authenticated,
    )
    .await?;
    let new_commit_sha = new_commit["sha"].as_str().ok_or("GitHub не вернул SHA commit")?;

    github_json_request(
        client
            .patch(format!("{api_root}/git/refs/heads/data"))
            .headers(headers)
            .json(&serde_json::json!({
                "sha": new_commit_sha,
                "force": false
            })),
        authenticated,
    )
    .await?;

    Ok(())
}

pub fn get_gh_headers(token: &str) -> HeaderMap {
    let mut headers = HeaderMap::new();

    headers.insert(
        USER_AGENT,
        HeaderValue::from_static("ItemStorageBrowser-Manager"),
    );
    headers.insert(
        "x-github-api-version",
        HeaderValue::from_static("2022-11-28"),
    );

    if !token.is_empty() {
        if let Ok(auth) = HeaderValue::from_str(&format!("token {}", token)) {
            headers.insert(AUTHORIZATION, auth);
        }
    }

    headers
}

pub async fn validate_token(
    token: &str,
) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
    let client = github_client();

    let response = send_github_request(
        client
            .get("https://api.github.com/user")
            .headers(get_gh_headers(token)),
        !token.is_empty(),
    )
    .await?;

    let status = response.status();
    if status.is_success() {
        Ok(true)
    } else if status == reqwest::StatusCode::UNAUTHORIZED {
        Ok(false)
    } else {
        Err(format!("GitHub вернул статус {} при проверке токена", status).into())
    }
}

// Новая функция: получаем время последнего коммита файла (в Unix timestamp)
pub async fn get_remote_file_time(
    token: &str,
    path: &str,
) -> Result<u64, Box<dyn std::error::Error + Send + Sync>> {
    let client = github_client();
    let url = format!(
        "https://api.github.com/repos/Phoenix-Guilds/ItemStorageBrowser/commits?path={}&sha=data&per_page=1",
        path
    );

    let resp = send_github_request(
        client.get(&url).headers(get_gh_headers(token)),
        !token.is_empty(),
    )
    .await?;
    let status = resp.status();
    if !status.is_success() {
        let body = resp.text().await.unwrap_or_default();
        return Err(format!("GitHub Error ({}): {}", status, body).into());
    }
    let commits: serde_json::Value = resp.json().await?;

    let date_str = commits[0]["commit"]["committer"]["date"]
        .as_str()
        .ok_or("Не удалось получить дату коммита")?;

    let datetime = chrono::DateTime::parse_from_rfc3339(date_str)?;
    Ok(datetime.timestamp() as u64)
}

pub async fn get_file_sha(
    token: &str,
    path_in_repo: &str,
) -> Result<Option<String>, Box<dyn std::error::Error + Send + Sync>> {
    let client = github_client();
    let url = format!(
        "https://api.github.com/repos/Phoenix-Guilds/ItemStorageBrowser/contents/{}?ref=data",
        path_in_repo
    );
    let resp = send_github_request(
        client.get(&url).headers(get_gh_headers(token)),
        !token.is_empty(),
    )
    .await?;

    if resp.status().is_success() {
        let json: serde_json::Value = resp.json().await?;
        Ok(json["sha"].as_str().map(|s| s.to_string()))
    } else if resp.status() == reqwest::StatusCode::NOT_FOUND {
        Ok(None)
    } else {
        Err(format!("GitHub Error: {}", resp.status()).into())
    }
}

pub async fn download_raw_from_github(
    token: &str,
    path_in_repo: &str,
) -> Result<Option<String>, Box<dyn std::error::Error + Send + Sync>> {
    let client = github_client();
    let url = format!(
        "https://api.github.com/repos/Phoenix-Guilds/ItemStorageBrowser/contents/{}?ref=data",
        path_in_repo
    );

    let mut headers = get_gh_headers(token);
    headers.insert(
        reqwest::header::ACCEPT,
        HeaderValue::from_static("application/vnd.github.v3.raw"),
    );

    let resp = send_github_request(client.get(&url).headers(headers), !token.is_empty()).await?;
    match resp.status() {
        reqwest::StatusCode::OK => Ok(Some(resp.text().await?)),
        reqwest::StatusCode::NOT_FOUND => Ok(None),
        status => {
            let body = resp.text().await.unwrap_or_default();
            Err(format!("Ошибка скачивания: {} {}", status, body).into())
        }
    }
}

pub async fn download_public_raw_from_github(
    path_in_repo: &str,
) -> Result<Option<String>, Box<dyn std::error::Error + Send + Sync>> {
    let url = format!(
        "https://raw.githubusercontent.com/Phoenix-Guilds/ItemStorageBrowser/data/{path_in_repo}"
    );
    let response = github_client()
        .get(url)
        .header(reqwest::header::CACHE_CONTROL, "no-cache")
        .header(USER_AGENT, "ItemStorageBrowser-Manager")
        .send()
        .await?;
    match response.status() {
        reqwest::StatusCode::OK => Ok(Some(response.text().await?)),
        reqwest::StatusCode::NOT_FOUND => Ok(None),
        status => Err(format!("Ошибка скачивания публичного файла: {status}").into()),
    }
}

pub async fn upload_to_github(
    token: &str,
    file_content: &str,
    path_in_repo: &str,
    message: &str,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(30))
        .build()?;
    if file_content.len() > 900_000 {
        return upload_large_file_via_git_api(
            &client,
            token,
            file_content,
            path_in_repo,
            message,
            None,
        )
        .await;
    }
    let url = format!(
        "https://api.github.com/repos/Phoenix-Guilds/ItemStorageBrowser/contents/{}",
        path_in_repo
    );

    let remote_sha = get_file_sha(token, path_in_repo).await?;
    let payload = github_content_payload(
        message,
        &general_purpose::STANDARD.encode(file_content),
        remote_sha,
    );

    let payload_bytes = serde_json::to_vec(&payload)?;
    if !payload_bytes.starts_with(b"{") {
        return Err("GitHub payload is not a JSON object".into());
    }
    let payload_len = payload_bytes.len();
    let put_resp = send_github_request(
        client
            .put(&url)
            .headers({
                let mut headers = get_gh_headers(token);
                headers.insert(ACCEPT, HeaderValue::from_static("application/vnd.github+json"));
                headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
                headers
            })
            .body(payload_bytes),
        !token.is_empty(),
    )
    .await?;

    if put_resp.status().is_success() {
        Ok(())
    } else {
        let status = put_resp.status();
        let request_id = put_resp
            .headers()
            .get("x-github-request-id")
            .and_then(|value| value.to_str().ok())
            .unwrap_or("unknown")
            .to_string();
        let response_body = put_resp.text().await?;
        let message = serde_json::from_str::<serde_json::Value>(&response_body)
            .ok()
            .and_then(|body| body["message"].as_str().map(str::to_owned))
            .unwrap_or(response_body);
        Err(format!(
            "GitHub Error ({}): {} (request {}, payload {} bytes)",
            status, message, request_id, payload_len
        )
        .into())
    }
}

pub async fn upload_to_github_snapshot(
    token: &str,
    file_content: &str,
    path_in_repo: &str,
    message: &str,
    expected_file_sha: &str,
    expected_branch_sha: &str,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(30))
        .build()?;
    if file_content.len() > 900_000 {
        return upload_large_file_via_git_api(
            &client,
            token,
            file_content,
            path_in_repo,
            message,
            Some(expected_branch_sha),
        )
        .await;
    }

    let url = format!(
        "https://api.github.com/repos/Phoenix-Guilds/ItemStorageBrowser/contents/{}",
        path_in_repo
    );
    let payload = github_content_payload(
        message,
        &general_purpose::STANDARD.encode(file_content),
        Some(expected_file_sha.to_string()),
    );
    let response = send_github_request(
        client
            .put(&url)
            .headers({
                let mut headers = get_gh_headers(token);
                headers.insert(ACCEPT, HeaderValue::from_static("application/vnd.github+json"));
                headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
                headers
            })
            .json(&payload),
        !token.is_empty(),
    )
    .await?;
    if response.status().is_success() {
        Ok(())
    } else {
        let status = response.status();
        let body = response.text().await?;
        Err(format!("GitHub Error ({}): {}", status, body).into())
    }
}

pub struct RemoteFileSnapshot {
    pub content: String,
    pub file_sha: String,
    pub branch_sha: String,
}

pub async fn download_file_snapshot(
    token: &str,
    path_in_repo: &str,
) -> Result<RemoteFileSnapshot, Box<dyn std::error::Error + Send + Sync>> {
    let client = github_client();
    let api_root = "https://api.github.com/repos/Phoenix-Guilds/ItemStorageBrowser";
    let reference = github_json_request(
        client
            .get(format!("{api_root}/git/ref/heads/data"))
            .headers(get_gh_headers(token)),
        !token.is_empty(),
    )
    .await?;
    let branch_sha = reference["object"]["sha"]
        .as_str()
        .ok_or("GitHub не вернул SHA ветки data")?
        .to_string();
    let file = github_json_request(
        client
            .get(format!(
                "{api_root}/contents/{path_in_repo}?ref={branch_sha}"
            ))
            .headers({
                let mut headers = get_gh_headers(token);
                headers.insert(ACCEPT, HeaderValue::from_static("application/vnd.github+json"));
                headers
            }),
        !token.is_empty(),
    )
    .await?;
    let file_sha = file["sha"]
        .as_str()
        .ok_or("GitHub не вернул SHA файла ItemStorageDB.lua")?
        .to_string();
    let encoded = file["content"].as_str().unwrap_or("").trim();
    let content = if encoded.is_empty() {
        let url = format!("{api_root}/contents/{path_in_repo}?ref={branch_sha}");
        let mut headers = get_gh_headers(token);
        headers.insert(
            ACCEPT,
            HeaderValue::from_static("application/vnd.github.v3.raw"),
        );
        send_github_request(client.get(url).headers(headers), !token.is_empty())
            .await?
            .error_for_status()?
            .text()
            .await?
    } else {
        let compact: String = encoded
            .chars()
            .filter(|character| !character.is_whitespace())
            .collect();
        let bytes = general_purpose::STANDARD.decode(compact)?;
        String::from_utf8(bytes)?
    };
    if content.is_empty() {
        return Err("Скачанный файл пуст (0 байт)".into());
    }
    Ok(RemoteFileSnapshot {
        content,
        file_sha,
        branch_sha,
    })
}

pub async fn get_latest_release_version() -> Result<(String, String), Box<dyn std::error::Error + Send + Sync>> {
    get_latest_release("Phoenix-Guilds/ItemStorageDesktop").await
}

pub async fn get_latest_addon_release_version() -> Result<(String, String), Box<dyn std::error::Error + Send + Sync>> {
    get_latest_release("Phoenix-Guilds/ItemStorageBrowser").await
}

async fn get_latest_release(
    repository: &str,
) -> Result<(String, String), Box<dyn std::error::Error + Send + Sync>> {
    let client = github_client();
    let url = format!("https://github.com/{repository}/releases/latest");
    let response = client
        .get(url)
        .header(USER_AGENT, "ItemStorageBrowser-Manager")
        .send()
        .await?
        .error_for_status()?;
    parse_latest_release_url(repository, response.url())
}

fn parse_latest_release_url(
    repository: &str,
    url: &reqwest::Url,
) -> Result<(String, String), Box<dyn std::error::Error + Send + Sync>> {
    let expected_path = format!("/{repository}/releases/tag/");
    let tag = url
        .path()
        .strip_prefix(&expected_path)
        .filter(|tag| !tag.is_empty() && !tag.contains('/'))
        .ok_or("GitHub не перенаправил на страницу последнего релиза")?;
    Ok((tag.to_string(), url.as_str().to_string()))
}

#[cfg(test)]
mod tests {
    use super::github_content_payload;

    #[test]
    fn github_content_payload_is_json_object() {
        let payload = github_content_payload("msg", "dGVzdA==", None);
        let bytes = serde_json::to_vec(&payload).unwrap();
        let value: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert!(value.is_object());
        assert_eq!(value["message"], "msg");
        assert_eq!(value["content"], "dGVzdA==");
    }
}
