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

//! A local STS for tests: answers `AssumeRole` and `GetCallerIdentity` and records each request
//! as it left the node.

use std::{collections::HashMap, sync::Arc};

use parking_lot::Mutex;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};
use url::form_urlencoded;

pub const NODE_ARN: &str = "arn:aws:iam::123456789012:role/openobserve-node";
pub const SESSION_KEY_ID: &str = "ASIAFAKESESSION";
pub const SESSION_SECRET: &str = "fake-session-secret";
pub const SESSION_TOKEN: &str = "fake-session-token";
/// 2030-01-01T00:00:00Z, the expiry of every session this fake grants.
pub const SESSION_EXPIRY: i64 = 1_893_456_000;

/// One request as it reached the fake.
#[derive(Clone, Debug)]
pub struct StsRequest {
    pub authorization: String,
    pub form: HashMap<String, String>,
}

#[derive(Clone)]
pub struct FakeSts {
    pub url: String,
    state: Arc<Mutex<State>>,
}

impl FakeSts {
    pub async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let fake = Self {
            url: format!("http://{}", listener.local_addr().unwrap()),
            state: Arc::default(),
        };
        let server = fake.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let server = server.clone();
                tokio::spawn(async move { server.serve(stream).await });
            }
        });
        fake
    }

    /// `external_id` is the `sts:ExternalId` the role's trust policy requires; `None` requires
    /// none.
    pub fn trust(&self, role_arn: &str, external_id: Option<&str>) {
        self.state
            .lock()
            .roles
            .insert(role_arn.to_owned(), external_id.map(str::to_owned));
    }

    /// Every later call gets this status line and a short error body.
    pub fn fail_with(&self, status: &'static str) {
        self.state.lock().failure = Some(status);
    }

    /// Every later 2xx reply is padded past the response cap.
    pub fn pad_replies(&self) {
        self.state.lock().padded = true;
    }

    pub fn requests(&self) -> Vec<StsRequest> {
        self.state.lock().requests.clone()
    }

    async fn serve(&self, mut stream: TcpStream) {
        let Some((head, body)) = read_request(&mut stream).await else {
            return;
        };
        let form: HashMap<String, String> = form_urlencoded::parse(&body).into_owned().collect();
        let (status, mut reply) = self.answer(&form);
        if self.state.lock().padded && status.starts_with('2') {
            reply.push_str(&" ".repeat(super::MAX_RESPONSE_BYTES));
        }
        self.state.lock().requests.push(StsRequest {
            authorization: header(&head, "authorization"),
            form,
        });
        let response = format!(
            "HTTP/1.1 {status}\r\ncontent-type: text/xml\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{reply}",
            reply.len()
        );
        let _ = stream.write_all(response.as_bytes()).await;
    }

    fn answer(&self, form: &HashMap<String, String>) -> (&'static str, String) {
        if let Some(status) = self.state.lock().failure {
            return (status, access_denied());
        }
        let field = |name: &str| form.get(name).map(String::as_str);
        match field("Action") {
            Some("GetCallerIdentity") => ("200 OK", caller_identity()),
            Some("AssumeRole") => {
                let trusted = match self.state.lock().roles.get(field("RoleArn").unwrap_or("")) {
                    Some(None) => true,
                    Some(Some(required)) => field("ExternalId") == Some(required.as_str()),
                    None => false,
                };
                if trusted {
                    (
                        "200 OK",
                        assumed_role(field("RoleSessionName").unwrap_or("")),
                    )
                } else {
                    ("403 Forbidden", access_denied())
                }
            }
            _ => ("400 Bad Request", String::new()),
        }
    }
}

#[derive(Default)]
struct State {
    roles: HashMap<String, Option<String>>,
    requests: Vec<StsRequest>,
    failure: Option<&'static str>,
    padded: bool,
}

async fn read_request(stream: &mut TcpStream) -> Option<(String, Vec<u8>)> {
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 4096];
    let end = loop {
        if let Some(end) = buffer.windows(4).position(|w| w == b"\r\n\r\n") {
            break end;
        }
        let read = stream.read(&mut chunk).await.ok()?;
        if read == 0 {
            return None;
        }
        buffer.extend_from_slice(&chunk[..read]);
    };
    let head = String::from_utf8_lossy(&buffer[..end]).into_owned();
    let length: usize = header(&head, "content-length").parse().unwrap_or(0);
    let mut body = buffer[end + 4..].to_vec();
    while body.len() < length {
        let read = stream.read(&mut chunk).await.ok()?;
        if read == 0 {
            return None;
        }
        body.extend_from_slice(&chunk[..read]);
    }
    Some((head, body))
}

fn header(head: &str, name: &str) -> String {
    head.lines()
        .filter_map(|line| line.split_once(':'))
        .find(|(key, _)| key.trim().eq_ignore_ascii_case(name))
        .map(|(_, value)| value.trim().to_owned())
        .unwrap_or_default()
}

fn caller_identity() -> String {
    format!(
        "<GetCallerIdentityResponse xmlns=\"https://sts.amazonaws.com/doc/2011-06-15/\">\
         <GetCallerIdentityResult><Arn>{NODE_ARN}</Arn><UserId>AROANODE</UserId>\
         <Account>123456789012</Account></GetCallerIdentityResult>\
         <ResponseMetadata><RequestId>r-1</RequestId></ResponseMetadata></GetCallerIdentityResponse>"
    )
}

fn assumed_role(session_name: &str) -> String {
    format!(
        "<AssumeRoleResponse xmlns=\"https://sts.amazonaws.com/doc/2011-06-15/\"><AssumeRoleResult>\
         <Credentials><AccessKeyId>{SESSION_KEY_ID}</AccessKeyId>\
         <SecretAccessKey>{SESSION_SECRET}</SecretAccessKey><SessionToken>{SESSION_TOKEN}</SessionToken>\
         <Expiration>2030-01-01T00:00:00Z</Expiration></Credentials>\
         <AssumedRoleUser><AssumedRoleId>AROAROLE:{session_name}</AssumedRoleId>\
         <Arn>arn:aws:sts::123456789012:assumed-role/role/{session_name}</Arn></AssumedRoleUser>\
         </AssumeRoleResult><ResponseMetadata><RequestId>r-2</RequestId></ResponseMetadata>\
         </AssumeRoleResponse>"
    )
}

fn access_denied() -> String {
    "<ErrorResponse xmlns=\"https://sts.amazonaws.com/doc/2011-06-15/\"><Error><Type>Sender</Type>\
     <Code>AccessDenied</Code><Message>not authorized</Message></Error><RequestId>r-3</RequestId>\
     </ErrorResponse>"
        .to_owned()
}
