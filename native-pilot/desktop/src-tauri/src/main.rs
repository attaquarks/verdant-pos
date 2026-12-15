#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::{Deserialize, Serialize};
use std::time::Duration;

// This bridge is intentionally fixture-only, with no arbitrary HTTP, filesystem,
// shell, remote content, production host or privileged credentials.
#[derive(Deserialize)]
struct FixtureRequest { url: String, method: String, body: Option<String>, authorization: Option<String> }
#[derive(Serialize)]
struct FixtureResponse { status: u16, body: String }

#[tauri::command]
async fn fixture_request(request: FixtureRequest) -> Result<FixtureResponse, &'static str> {
    let is_auth = request.url == "http://127.0.0.1:54321/auth/v1/token?grant_type=password" && request.method == "POST";
    let is_catalog = request.url == "http://127.0.0.1:3000/api/native/v1/catalog" && request.method == "GET";
    let is_sale = request.url == "http://127.0.0.1:3000/api/native/v1/sales" && request.method == "POST";
    let is_expense = request.url == "http://127.0.0.1:3000/api/native/v1/expenses" && request.method == "POST";
    let is_collection = request.url == "http://127.0.0.1:3000/api/native/v1/credits" && request.method == "POST";
    let is_credits = request.method == "GET" && request.url.strip_prefix("http://127.0.0.1:3000/api/native/v1/credits?page=")
        .map_or(false, |page| !page.is_empty() && page.len() <= 4 && page.bytes().all(|b| b.is_ascii_digit())
            && page.parse::<u32>().map_or(false, |n| (1..=1000).contains(&n)));
    let is_status = request.method == "GET" && request.url.strip_prefix("http://127.0.0.1:3000/api/native/v1/transactions/")
        .map_or(false, |id| id.len() == 36 && id.bytes().enumerate().all(|(i, b)| {
            if [8, 13, 18, 23].contains(&i) { b == b'-' } else { b.is_ascii_hexdigit() }
        }));
    if !(is_auth || is_catalog || is_sale || is_expense || is_collection || is_credits || is_status) { return Err("Endpoint is not allowed in the test app."); }
    if request.body.as_ref().map_or(false, |v| v.len() > 32768) { return Err("Request is too large."); }
    if (is_catalog || is_credits || is_status) && request.body.is_some() { return Err("Unexpected request body."); }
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

fn main() {
    tauri::Builder::default().invoke_handler(tauri::generate_handler![fixture_request])
        .run(tauri::generate_context!()).expect("Could not start Verdant POS test app");
}
