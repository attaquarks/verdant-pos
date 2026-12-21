#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::{Deserialize, Serialize};
use std::time::Duration;
#[cfg(windows)]
use tauri::Manager;

// Fixture only: no caller-selected filesystem path, arbitrary HTTP, shell,
// remote content, production host or privileged credentials.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FixtureRequest { url: String, method: String, body: Option<String>, authorization: Option<String>, expected_scope: Option<String> }
#[derive(Serialize)]
struct FixtureResponse { status: u16, body: String }

#[tauri::command]
async fn fixture_request(request: FixtureRequest) -> Result<FixtureResponse, &'static str> {
    let is_auth = request.url == "http://127.0.0.1:54321/auth/v1/token?grant_type=password" && request.method == "POST";
    let is_catalog = request.url == "http://127.0.0.1:3000/api/native/v1/catalog" && request.method == "GET";
    // This updated native app never sends an unscoped write.
    let is_credits = request.method == "GET" && request.url.strip_prefix("http://127.0.0.1:3000/api/native/v1/credits?page=")
        .map_or(false, |page| !page.is_empty() && page.len() <= 4 && page.bytes().all(|b| b.is_ascii_digit())
            && page.parse::<u32>().map_or(false, |n| (1..=1000).contains(&n)));
    let scoped = request.url.strip_prefix("http://127.0.0.1:3000/api/native/v1/recovery/");
    let is_recovery = match (request.method.as_str(), scoped) {
        ("POST", Some("sales" | "expenses" | "credits")) => true,
        ("GET", Some(id)) => id.len() == 36 && id.bytes().enumerate().all(|(i, b)| {
            if [8, 13, 18, 23].contains(&i) { b == b'-' } else { b.is_ascii_hexdigit() }
        }),
        _ => false,
    };
    if !(is_auth || is_catalog || is_credits || is_recovery) { return Err("Endpoint is not allowed in the test app."); }
    match &request.expected_scope {
        #[cfg(windows)]
        Some(scope) if is_recovery && verdant_fixture_recovery_store::valid_scope(scope) => (),
        None if !is_recovery => (),
        _ => return Err("Unexpected or missing transaction scope."),
    }
    if request.body.as_ref().map_or(false, |v| v.len() > 32768) { return Err("Request is too large."); }
    if request.method == "GET" && request.body.is_some() { return Err("Unexpected request body."); }
    let client = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(15)).build().map_err(|_| "Test connection unavailable.")?;
    let mut req = if request.method == "POST" { client.post(&request.url) } else { client.get(&request.url) };
    if is_auth {
        if request.authorization.is_some() { return Err("Unexpected authorization."); }
        req = req.header("apikey", "sb_publishable_verdant_e2e_local_only");
    } else {
        let auth = request.authorization.as_deref().ok_or("Sign in to continue.")?;
        if !auth.starts_with("Bearer ") || auth.len() > 8200 || !auth.is_ascii() { return Err("Invalid authorization."); }
        req = req.header("Authorization", auth);
    }
    if let Some(scope) = request.expected_scope { req = req.header("X-Verdant-Fixture-Scope", scope); }
    if let Some(body) = request.body { req = req.header("Content-Type", "application/json").body(body); }
    let mut response = req.send().await.map_err(|_| "Test connection unavailable.")?;
    let status = response.status().as_u16();
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "Test response unavailable.")? {
        if bytes.len() + chunk.len() > 262144 { return Err("Test response too large."); }
        bytes.extend_from_slice(&chunk);
    }
    let body = String::from_utf8(bytes).map_err(|_| "Invalid test response.")?;
    Ok(FixtureResponse { status, body })
}

#[cfg(windows)]
#[tauri::command]
async fn recovery_read(window: tauri::WebviewWindow, scope: String) -> Result<Option<String>, &'static str> {
    if window.label() != "main" { return Err("Protected fixture storage is unavailable."); }
    let dir = window.path().app_local_data_dir().map_err(|_| "Protected fixture storage is unavailable.")?;
    tauri::async_runtime::spawn_blocking(move || verdant_fixture_recovery_store::read(&dir, &scope))
        .await.map_err(|_| "Protected fixture storage is unavailable.")?
}

#[cfg(windows)]
#[tauri::command]
async fn recovery_replace(window: tauri::WebviewWindow, scope: String, expected: Option<String>, replacement: Option<String>) -> Result<bool, &'static str> {
    if window.label() != "main" { return Err("Protected fixture storage is unavailable."); }
    let dir = window.path().app_local_data_dir().map_err(|_| "Protected fixture storage is unavailable.")?;
    tauri::async_runtime::spawn_blocking(move || verdant_fixture_recovery_store::compare_and_swap(&dir, &scope, expected.as_deref(), replacement.as_deref()))
        .await.map_err(|_| "Protected fixture storage is unavailable.")?
}

fn main() {
    let builder = tauri::Builder::default();
    #[cfg(windows)]
    let builder = builder.invoke_handler(tauri::generate_handler![fixture_request, recovery_read, recovery_replace]);
    #[cfg(not(windows))]
    let builder = builder.invoke_handler(tauri::generate_handler![fixture_request]);
    builder.run(tauri::generate_context!()).expect("Could not start Verdant POS test app");
}
