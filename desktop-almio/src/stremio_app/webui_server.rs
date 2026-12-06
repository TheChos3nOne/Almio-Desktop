use crate::stremio_app::constants::DEFAULT_WEBUI_PORT;
use std::{
    fs,
    io::{self, Read, Write},
    net::{TcpListener, TcpStream},
    path::{Path, PathBuf},
    sync::Arc,
    thread,
    time::Duration,
};
use urlencoding::decode;

const MAX_REQUEST_HEADER_BYTES: usize = 16 * 1024;

pub struct WebUiServer {
    base_url: String,
}

impl WebUiServer {
    pub fn start(root_dir: PathBuf) -> io::Result<Self> {
        let root_dir = Arc::new(fs::canonicalize(&root_dir).unwrap_or(root_dir));
        let listener = TcpListener::bind(("127.0.0.1", DEFAULT_WEBUI_PORT))
            .or_else(|_| TcpListener::bind(("127.0.0.1", 0)))?;
        let port = listener.local_addr()?.port();
        let base_url = format!("http://127.0.0.1:{port}/");

        thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let root = Arc::clone(&root_dir);
                thread::spawn(move || {
                    let _ = handle_connection(stream, &root);
                });
            }
        });

        Ok(Self { base_url })
    }

    pub fn url(&self) -> &str {
        &self.base_url
    }
}

fn handle_connection(mut stream: TcpStream, root_dir: &Path) -> io::Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(5))).ok();

    let mut buffer = Vec::with_capacity(2048);
    let mut chunk = [0u8; 1024];
    loop {
        let n = stream.read(&mut chunk)?;
        if n == 0 {
            break;
        }
        buffer.extend_from_slice(&chunk[..n]);
        if buffer.windows(4).any(|w| w == b"\r\n\r\n") || buffer.len() >= MAX_REQUEST_HEADER_BYTES
        {
            break;
        }
    }

    let request = String::from_utf8_lossy(&buffer);
    let first_line = request.lines().next().unwrap_or("");
    let mut parts = first_line.split_whitespace();
    let method = parts.next().unwrap_or("GET");
    let raw_target = parts.next().unwrap_or("/");

    if method == "OPTIONS" {
        let headers = concat!(
            "HTTP/1.1 204 No Content\r\n",
            "Access-Control-Allow-Origin: *\r\n",
            "Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\n",
            "Access-Control-Allow-Headers: Content-Type\r\n",
            "Content-Length: 0\r\n",
            "Connection: close\r\n\r\n",
        );
        return stream.write_all(headers.as_bytes());
    }

    if method != "GET" && method != "HEAD" {
        return send_status(&mut stream, "405 Method Not Allowed", b"Method Not Allowed", method == "HEAD");
    }

    let raw_path = raw_target.split('?').next().unwrap_or("/");
    let decoded_path = decode(raw_path)
        .map(|cow| cow.into_owned())
        .unwrap_or_else(|_| raw_path.to_string());

    let mut segments = Vec::new();
    for segment in decoded_path.split(['/', '\\']) {
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." {
            return send_status(&mut stream, "403 Forbidden", b"Forbidden", method == "HEAD");
        }
        segments.push(segment);
    }

    if matches!(
        segments.as_slice(),
        ["service-worker.js"] | ["service-worker.js.map"]
    ) {
        return send_status(&mut stream, "404 Not Found", b"Not Found", method == "HEAD");
    }

    let mut target_path = if segments.is_empty() {
        root_dir.join("index.html")
    } else {
        let mut p = root_dir.to_path_buf();
        for seg in &segments {
            p.push(seg);
        }
        p
    };

    if !target_path.is_file() {
        target_path = root_dir.join("index.html");
    }

    let body = match fs::read(&target_path) {
        Ok(bytes) => bytes,
        Err(_) => {
            return send_status(&mut stream, "404 Not Found", b"Not Found", method == "HEAD");
        }
    };

    let content_type = content_type_for(&target_path);
    let is_index = target_path
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.eq_ignore_ascii_case("index.html"));

    let mut headers = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET, HEAD, OPTIONS\r\n",
        body.len()
    );
    if is_index {
        headers.push_str("Cache-Control: no-cache, no-store, must-revalidate\r\n");
    }
    headers.push_str("Connection: close\r\n\r\n");

    stream.write_all(headers.as_bytes())?;
    if method != "HEAD" {
        stream.write_all(&body)?;
    }
    Ok(())
}

fn send_status(
    stream: &mut TcpStream,
    status: &str,
    body: &[u8],
    head_only: bool,
) -> io::Result<()> {
    let headers = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(headers.as_bytes())?;
    if !head_only {
        stream.write_all(body)?;
    }
    Ok(())
}

fn content_type_for(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.to_ascii_lowercase())
        .as_deref()
    {
        Some("html") => "text/html; charset=utf-8",
        Some("js" | "mjs") => "application/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json") => "application/json; charset=utf-8",
        Some("webmanifest") => "application/manifest+json; charset=utf-8",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("svg") => "image/svg+xml",
        Some("ico") => "image/x-icon",
        Some("wasm") => "application/wasm",
        Some("ttf") => "font/ttf",
        Some("woff") => "font/woff",
        Some("woff2") => "font/woff2",
        Some("txt") => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_webui_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "almio-webui-test-{name}-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("assets")).unwrap();
        fs::write(dir.join("index.html"), b"<html><title>Almio</title></html>").unwrap();
        fs::write(dir.join("assets").join("app.js"), b"console.log('almio');").unwrap();
        fs::write(dir.join("assets").join("core.wasm"), b"\0asm").unwrap();
        dir
    }

    fn http_get(base_url: &str, path: &str) -> (String, Vec<u8>) {
        let addr = base_url
            .trim_start_matches("http://")
            .trim_end_matches('/');
        let mut stream = TcpStream::connect(addr).unwrap();
        let req = format!("GET {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n");
        stream.write_all(req.as_bytes()).unwrap();
        let mut raw = Vec::new();
        stream.read_to_end(&mut raw).unwrap();
        let split = raw.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
        let headers = String::from_utf8_lossy(&raw[..split]).into_owned();
        let body = raw[split + 4..].to_vec();
        (headers, body)
    }

    #[test]
    fn serves_index_assets_spa_fallback_and_blocks_sw_and_traversal() {
        let dir = temp_webui_dir("suite");
        let server = WebUiServer::start(dir.clone()).unwrap();

        let (headers, body) = http_get(server.url(), "/");
        assert!(headers.starts_with("HTTP/1.1 200 OK"), "{headers}");
        assert!(headers.contains("Content-Type: text/html; charset=utf-8"));
        assert!(headers.contains("Cache-Control: no-cache, no-store, must-revalidate"));
        assert_eq!(body, b"<html><title>Almio</title></html>");

        let (js_headers, js_body) = http_get(server.url(), "/assets/app.js");
        assert!(js_headers.starts_with("HTTP/1.1 200 OK"));
        assert!(js_headers.contains("Content-Type: application/javascript; charset=utf-8"));
        assert_eq!(js_body, b"console.log('almio');");

        let (wasm_headers, wasm_body) = http_get(server.url(), "/assets/core.wasm");
        assert!(wasm_headers.contains("Content-Type: application/wasm"));
        assert_eq!(wasm_body, b"\0asm");

        let (sw_headers, _) = http_get(server.url(), "/service-worker.js");
        assert!(sw_headers.starts_with("HTTP/1.1 404 Not Found"), "{sw_headers}");

        let (spa_headers, spa_body) = http_get(server.url(), "/detail/movie/tt123");
        assert!(spa_headers.starts_with("HTTP/1.1 200 OK"));
        assert_eq!(spa_body, b"<html><title>Almio</title></html>");

        let (trav_headers, _) = http_get(server.url(), "/../../Windows/win.ini");
        assert!(trav_headers.starts_with("HTTP/1.1 403 Forbidden"), "{trav_headers}");

        let _ = fs::remove_dir_all(&dir);
    }
}
