use std::{convert::Infallible, sync::Arc, time::Duration};

use futures_util::stream;
use http_body_util::{combinators::UnsyncBoxBody, BodyExt, Full, Limited, StreamBody};
use hyper::{
    body::{Bytes, Frame, Incoming},
    header::{CONTENT_TYPE, HOST, ORIGIN},
    server::conn::http1,
    service::service_fn,
    Method, Request, Response, StatusCode,
};
use hyper_util::rt::{TokioIo, TokioTimer};
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};
use tauri_plugin_opener::OpenerExt;
use tokio::{net::TcpListener, sync::Semaphore, time};

const ADDRESS: &str = "127.0.0.1:38571";
const EXTENSION_ORIGIN: &str = "chrome-extension://mpcdacdfihfcfcdncjmphdohekadomeb";
type Body = UnsyncBoxBody<Bytes, Infallible>;

#[derive(Deserialize)]
struct Fragment {
    text: String,
    target_lang: String,
}

impl Fragment {
    fn is_valid(&self) -> bool {
        !self.text.trim().is_empty()
            && self.text.len() <= 4096
            && crate::prompt::is_supported_language(&self.target_lang)
    }
}

fn check_request<B>(req: &Request<B>) -> Result<(), (StatusCode, &'static str)> {
    let headers = req.headers();
    if headers.get(HOST).and_then(|h| h.to_str().ok()) != Some(ADDRESS)
        || headers.get(ORIGIN).and_then(|h| h.to_str().ok()) != Some(EXTENSION_ORIGIN)
    {
        return Err((StatusCode::FORBIDDEN, "Extension origin required"));
    }
    if req.uri().path_and_query().map(|p| p.as_str()) != Some("/translate") {
        return Err((StatusCode::NOT_FOUND, "Unknown endpoint"));
    }
    if req.method() == Method::OPTIONS {
        return Ok(());
    }
    if req.method() != Method::POST {
        return Err((StatusCode::METHOD_NOT_ALLOWED, "POST required"));
    }
    if headers
        .get(CONTENT_TYPE)
        .and_then(|h| h.to_str().ok())
        .and_then(|v| v.split(';').next())
        .map(str::trim)
        != Some("application/json")
    {
        return Err((StatusCode::UNSUPPORTED_MEDIA_TYPE, "JSON required"));
    }
    Ok(())
}

fn response(status: StatusCode, body: Body) -> Response<Body> {
    Response::builder()
        .status(status)
        .header(CONTENT_TYPE, "application/json")
        .header("cache-control", "no-store")
        .header("access-control-allow-origin", EXTENSION_ORIGIN)
        .header("access-control-allow-methods", "POST")
        .header("access-control-allow-headers", "Content-Type")
        .body(body)
        .expect("static headers")
}

fn json_response(status: StatusCode, value: Value) -> Response<Body> {
    response(
        status,
        Full::new(Bytes::from(value.to_string())).boxed_unsync(),
    )
}

async fn handle(app: AppHandle, req: Request<Incoming>) -> Response<Body> {
    if let Err((status, message)) = check_request(&req) {
        return json_response(status, json!({ "error": message }));
    }
    if req.method() == Method::OPTIONS {
        return response(
            StatusCode::NO_CONTENT,
            Full::new(Bytes::new()).boxed_unsync(),
        );
    }
    let read = Limited::new(req.into_body(), 32 * 1024).collect();
    let bytes = match time::timeout(Duration::from_secs(10), read).await {
        Ok(Ok(body)) => body.to_bytes(),
        Ok(Err(_)) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({"error":"Invalid request body"}),
            )
        }
        Err(_) => {
            return json_response(
                StatusCode::REQUEST_TIMEOUT,
                json!({"error":"Request timed out"}),
            )
        }
    };
    let fragment = match serde_json::from_slice::<Fragment>(&bytes) {
        Ok(fragment) if fragment.is_valid() => fragment,
        _ => {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({"error":"Invalid text or target language"}),
            )
        }
    };
    // Return headers immediately, including on a cold start. Leading JSON whitespace
    // keeps the extension's response stream active while the model loads.
    let translation = Box::pin(async move {
        match crate::commands::translate_page_text(&app, fragment.text, fragment.target_lang).await
        {
            Ok(text) => json!({"text":text}),
            Err(error) => json!({"error":error}),
        }
    });
    let frames = stream::unfold(Some(translation), |job| async move {
        let mut job = job?;
        let (bytes, next) = tokio::select! {
            result = &mut job => (Bytes::from(result.to_string()), None),
            _ = time::sleep(Duration::from_secs(8)) => (Bytes::from_static(b" "), Some(job)),
        };
        Some((Ok(Frame::data(bytes)), next))
    });
    response(StatusCode::OK, StreamBody::new(frames).boxed_unsync())
}

pub fn start(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let listener = match TcpListener::bind(ADDRESS).await {
            Ok(listener) => listener,
            Err(error) => {
                eprintln!("ブラウザ拡張の接続先 {ADDRESS} を開けません: {error}");
                return;
            }
        };
        let slots = Arc::new(Semaphore::new(32));
        while let Ok((socket, _)) = listener.accept().await {
            let Ok(slot) = slots.clone().try_acquire_owned() else {
                continue;
            };
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                let _slot = slot;
                let service = service_fn(move |req| {
                    let app = app.clone();
                    async move { Ok::<_, Infallible>(handle(app, req).await) }
                });
                let _ = http1::Builder::new()
                    .timer(TokioTimer::new())
                    .header_read_timeout(Duration::from_secs(10))
                    .max_buf_size(16 * 1024)
                    .serve_connection(TokioIo::new(socket), service)
                    .await;
            });
        }
    });
}

#[tauri::command]
pub fn open_browser_extension_folder(app: AppHandle) -> Result<(), String> {
    let folder = app
        .path()
        .resource_dir()
        .map_err(|e| e.to_string())?
        .join("browser-extension");
    #[cfg(debug_assertions)]
    let folder = if folder.join("manifest.json").is_file() {
        folder
    } else {
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../browser-extension")
    };
    app.opener()
        .open_path(folder.to_string_lossy(), None::<&str>)
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_bundled_extension_can_post_to_the_loopback_address() {
        let request = |host: &str, origin: &str| {
            Request::post("/translate")
                .header("host", host)
                .header("origin", origin)
                .header("content-type", "application/json")
                .body(())
                .unwrap()
        };
        assert!(check_request(&request(ADDRESS, EXTENSION_ORIGIN)).is_ok());
        assert!(check_request(&request("example.org", EXTENSION_ORIGIN)).is_err());
        assert!(check_request(&request(ADDRESS, "https://example.org")).is_err());
        let mut missing_origin = request(ADDRESS, EXTENSION_ORIGIN);
        missing_origin.headers_mut().remove("origin");
        assert!(check_request(&missing_origin).is_err());
    }

    #[test]
    fn page_fragments_require_text_and_a_supported_target() {
        for (text, lang, valid) in [
            ("Bonjour", "ja", true),
            ("  ", "ja", false),
            ("a", "auto", false),
        ] {
            assert_eq!(
                Fragment {
                    text: text.into(),
                    target_lang: lang.into()
                }
                .is_valid(),
                valid
            );
        }
        assert!(!Fragment {
            text: "文".repeat(1400),
            target_lang: "en".into()
        }
        .is_valid());
    }
}
