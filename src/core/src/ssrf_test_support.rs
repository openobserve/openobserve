// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

//! Runs a test in a child process, because the SSRF allowlist is read once per process.

use std::{future::Future, process::Command};

/// Runs the test at `path` (a `module_path!` path) in a child process that runs `task`.
pub(crate) fn isolated<F: Future<Output = ()>>(
    path: &str,
    envs: &[(&str, &str)],
    task: impl FnOnce() -> F,
) {
    let test = path.split_once("::").map_or(path, |(_, test)| test);
    if std::env::var("O2_SSRF_ISOLATED_TEST").as_deref() == Ok(test) {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(task());
        return;
    }
    let mut command = Command::new(std::env::current_exe().unwrap());
    for (name, _) in std::env::vars().filter(|(name, _)| name.contains("SSRF")) {
        command.env_remove(name);
    }
    let output = command
        .args(["--exact", test, "--nocapture"])
        .env("O2_SSRF_ISOLATED_TEST", test)
        .envs(envs.iter().copied())
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success() && stdout.contains("1 passed"),
        "{test} failed in its child process:\n{stdout}\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

/// Base URL of a local server that answers `secret` with 200 on `/ok` and with 500 elsewhere.
pub(crate) async fn secret_server() -> String {
    use tokio::io::AsyncWriteExt;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            let request = read_request(&mut sock).await;
            let status = if request.contains(" /ok ") {
                "200 OK"
            } else {
                "500 Internal Server Error"
            };
            let reply = format!(
                "HTTP/1.1 {status}\r\nContent-Length: 6\r\nConnection: close\r\n\r\nsecret"
            );
            let _ = sock.write_all(reply.as_bytes()).await;
        }
    });
    format!("http://127.0.0.1:{port}")
}

/// Base URL of a local server that echoes the `x-key` header it got: 200 on `/ok`, 401 elsewhere.
pub(crate) async fn echo_server() -> String {
    use tokio::io::AsyncWriteExt;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            let request = read_request(&mut sock).await;
            let status = if request.contains(" /ok ") {
                "200 OK"
            } else {
                "401 Unauthorized"
            };
            let key = request
                .lines()
                .find_map(|line| line.strip_prefix("x-key: "))
                .unwrap_or_default();
            let body = format!("invalid token {key}");
            let reply = format!(
                "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = sock.write_all(reply.as_bytes()).await;
        }
    });
    format!("http://127.0.0.1:{port}")
}

/// Base URL of a local server that accepts every connection and never answers.
pub(crate) async fn hanging_server() -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let mut held = Vec::new();
        while let Ok((sock, _)) = listener.accept().await {
            held.push(sock);
        }
    });
    format!("http://127.0.0.1:{port}")
}

/// Base URL of a local server that answers 200 with a head promising more body than it sends.
pub(crate) async fn truncated_server() -> String {
    use tokio::io::AsyncWriteExt;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            read_request(&mut sock).await;
            let reply = "HTTP/1.1 200 OK\r\nContent-Length: 100\r\nConnection: close\r\n\r\nsecret";
            let _ = sock.write_all(reply.as_bytes()).await;
        }
    });
    format!("http://127.0.0.1:{port}")
}

/// Base URL of a local server that answers 200 and keeps each raw request head, bytes unchanged.
#[cfg(not(feature = "enterprise"))]
pub(crate) async fn capture_server() -> (String, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
    use tokio::io::AsyncWriteExt;
    let heads = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let kept = heads.clone();
    tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            let head = read_request(&mut sock).await;
            kept.lock().unwrap().push(head);
            let reply = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok";
            let _ = sock.write_all(reply.as_bytes()).await;
        }
    });
    (format!("http://127.0.0.1:{port}"), heads)
}

/// Base URL of a local HTTPS server for `localhost` that answers 401 with the `x-key` header it
/// got, and the values it got; its certificate is written to `cert_file` as PEM, for
/// `SSL_CERT_FILE`.
#[cfg(feature = "enterprise")]
pub(crate) async fn tls_echo_server(
    cert_file: &std::path::Path,
) -> (String, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
    let key = |head: &str, _: &str| {
        head.lines()
            .find_map(|line| line.strip_prefix("x-key: "))
            .unwrap_or_default()
            .to_string()
    };
    tls_server(cert_file, key).await
}

/// [`tls_echo_server`] that answers with, and keeps, the request body.
#[cfg(feature = "enterprise")]
pub(crate) async fn tls_body_echo_server(
    cert_file: &std::path::Path,
) -> (String, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
    tls_server(cert_file, |_, body| body.to_string()).await
}

#[cfg(feature = "enterprise")]
async fn tls_server(
    cert_file: &std::path::Path,
    pick: fn(&str, &str) -> String,
) -> (String, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
    use std::sync::Arc;

    use tokio::io::AsyncWriteExt;
    let made = rcgen::generate_simple_self_signed(vec!["localhost".to_string()]).unwrap();
    std::fs::write(cert_file, made.cert.pem()).unwrap();
    let key = rustls::pki_types::PrivateKeyDer::try_from(made.signing_key.serialize_der()).unwrap();
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let config = rustls::ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(vec![made.cert.der().clone()], key)
        .unwrap();
    let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(config));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
    let kept = seen.clone();
    tokio::spawn(async move {
        while let Ok((tcp, _)) = listener.accept().await {
            let Ok(mut sock) = acceptor.accept(tcp).await else {
                continue;
            };
            let (head, body) = read_request_with_body(&mut sock).await;
            let key = pick(&head, &body);
            let body = format!("invalid token {key}");
            kept.lock().unwrap().push(key);
            let reply = format!(
                "HTTP/1.1 401 Unauthorized\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = sock.write_all(reply.as_bytes()).await;
            let _ = sock.shutdown().await;
        }
    });
    (format!("https://localhost:{port}"), seen)
}

/// The request line and headers; the body is drained so the client never sees a reset.
async fn read_request(sock: &mut (impl tokio::io::AsyncRead + Unpin)) -> String {
    read_request_with_body(sock).await.0
}

/// The request line and headers, and the body.
async fn read_request_with_body(
    sock: &mut (impl tokio::io::AsyncRead + Unpin),
) -> (String, String) {
    use tokio::io::AsyncReadExt;
    let mut buf = Vec::new();
    let mut chunk = [0u8; 8192];
    let head_end = loop {
        if let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break end + 4;
        }
        match sock.read(&mut chunk).await {
            Ok(0) | Err(_) => return (String::from_utf8_lossy(&buf).into_owned(), String::new()),
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
        }
    };
    let head = String::from_utf8_lossy(&buf[..head_end]).into_owned();
    let length = head
        .lines()
        .find_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.eq_ignore_ascii_case("content-length")
                .then(|| value.trim().parse::<usize>().ok())?
        })
        .unwrap_or(0);
    while buf.len() < head_end + length {
        match sock.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
        }
    }
    let end = buf.len().min(head_end + length);
    (
        head,
        String::from_utf8_lossy(&buf[head_end..end]).into_owned(),
    )
}
