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

use std::str::FromStr;

use arrow::error::ArrowError;
use async_nats::{error::Error as NatsError, jetstream};
use config::{meta::feature::Feature, utils::json};
use parquet::errors::ParquetError;
use thiserror::Error as ThisError;
pub mod grpc;

/// Defines `$err!` (an `Err`) and `$error!` (the bare `Error`) for `ErrorCodes::$code`, each
/// taking `format!` arguments; nested macros need `$` passed in as a token.
macro_rules! make_error {
    ($err:ident, $error:ident, $code:ident) => {
        make_error!(@inner ($), $err, $error, $code);
    };
    (@inner ($d:tt), $err:ident, $error:ident, $code:ident) => {
        #[macro_export]
        macro_rules! $error {
            ($d($d args:tt)*) => {
                $crate::errors::Error::ErrorCode($crate::errors::ErrorCodes::$code(
                    ::std::format!($d($d args)*),
                ))
            };
        }

        #[macro_export]
        macro_rules! $err {
            ($d($d args:tt)*) => {
                ::std::result::Result::Err($crate::errors::Error::ErrorCode(
                    $crate::errors::ErrorCodes::$code(::std::format!($d($d args)*)),
                ))
            };
        }
    };
}

make_error!(bad_sql_err, bad_sql_error, SearchSQLNotValid);
make_error!(no_stream_err, no_stream_error, SearchStreamNotFound);

/// The `error_code` every answer to a permission-service outage carries.
pub const AUTHZ_UNAVAILABLE: &str = "authz_unavailable";

pub type Result<T, E = Error> = std::result::Result<T, E>;

#[derive(ThisError, Debug)]
#[allow(clippy::large_enum_variant)]
pub enum Error {
    #[error("IoError# {0}")]
    IoError(#[from] std::io::Error),
    #[error("DbError# {0}")]
    DbError(#[from] DbError),
    #[error("FromStrError# {0}")]
    FromStrError(#[from] FromStrError),
    #[error("FromI16Error# {0}")]
    FromI16Error(#[from] FromI16Error),
    #[error("SerdeJsonError# {0}")]
    SerdeJsonError(#[from] json::Error),
    #[error("ArrowError# {0}")]
    ArrowError(#[from] ArrowError),
    #[error("ParquetError# {0}")]
    ParquetError(#[from] ParquetError),
    #[error("ObjectStoreError# {0}")]
    ObjectStoreError(#[from] object_store::Error),
    #[error("WatchError# watcher is exists {0}")]
    WatcherExists(String),
    #[error("StringUTF8Error# {0}")]
    StringUTF8Error(#[from] std::string::FromUtf8Error),
    #[error("SqlxError# {0}")]
    SqlxError(#[from] sqlx::Error),
    #[error("Error# {0}")]
    NatsKJetstreamContextRequestError(#[from] NatsError<jetstream::context::RequestErrorKind>),
    #[error("Error# {0}")]
    NatsJetstreamContextCreateKeyValueError(
        #[from] NatsError<jetstream::context::CreateKeyValueErrorKind>,
    ),
    #[error("Error# {0}")]
    NatsJetstreamKvEntryError(#[from] NatsError<jetstream::kv::EntryErrorKind>),
    #[error("Error# {0}")]
    NatsKJetstreamKvPutError(#[from] NatsError<jetstream::kv::PutErrorKind>),
    #[error("Error# {0}")]
    NatsKJetstreamKvUpdateError(#[from] NatsError<jetstream::kv::UpdateErrorKind>),
    #[error("Error# {0}")]
    NatsKJetstreamKvWatchError(#[from] NatsError<jetstream::kv::WatchErrorKind>),
    #[error("Error# {0}")]
    NatsKJetstreamKvWatcherError(#[from] NatsError<jetstream::kv::WatcherErrorKind>),
    #[error("Error# {0}")]
    NatsKJetstreamKvStatusError(#[from] NatsError<jetstream::kv::StatusErrorKind>),
    #[error("Error# {0}")]
    NatsKJetstreamCreateStreamError(#[from] NatsError<jetstream::context::CreateStreamErrorKind>),
    #[error("Error# {0}")]
    NatsKJetstreamGetStreamError(#[from] NatsError<jetstream::context::GetStreamErrorKind>),
    #[error("Error# {0}")]
    NatsKJetstreamPublishError(#[from] NatsError<jetstream::context::PublishErrorKind>),
    #[error("Error# {0}")]
    NatsKJetstreamStreamConsumerError(#[from] NatsError<jetstream::stream::ConsumerErrorKind>),
    #[error("Error# {0}")]
    NatsKJetstreamConsumerStreamError(#[from] NatsError<jetstream::consumer::StreamErrorKind>),
    #[error("Error# {0}")]
    Message(String),
    #[error("DuplicateName# {0}")]
    DuplicateName(String),
    #[error("ReadOnly# {0}")]
    ReadOnly(String),
    #[error("ErrorCode# {0}")]
    ErrorCode(#[from] ErrorCodes),
    #[error("Not implemented")]
    NotImplemented,
    #[error("Unknown error")]
    Unknown,
    #[error("Error# {0}")]
    Reqwest(#[from] reqwest::Error),
    #[error("Error# {0}")]
    ResourceError(String),
    #[error("Error# {0}")]
    IngestionError(String),
    #[error("PayloadTooLarge# {0}")]
    PayloadTooLarge(String),
    /// Carried inside an `anyhow::Error`, whose `OtherError` wrapper adds the `Error# ` prefix.
    #[error("{0}")]
    ColumnsLimitExceeded(String),
    #[error("Error# {0}")]
    WalFileError(String),
    #[error("Error# {0}")]
    OtherError(#[from] anyhow::Error),
    #[error("Expired Trial Period")]
    TrialPeriodExpired,
    #[error("dist lock {0} is not held any more")]
    LockLost(String),
    #[error("QueueError# {0}")]
    QueueError(#[from] QueueError),
    #[error("{0}")]
    Ingestion(#[from] IngestionError),
}

unsafe impl Send for Error {}

#[derive(ThisError, Debug)]
pub enum QueueError {
    #[error("queue topic {0} not found, create it first")]
    TopicNotFound(String),
    #[error("queue topic {0} already exists with a different configuration")]
    TopicConfigConflict(String),
    #[error("queue topic {0} already has an active consumer")]
    ConsumerAlreadyActive(String),
    #[error(
        "queue message too large: requested {requested_bytes} bytes exceeds the total queue capacity {limit_bytes} bytes"
    )]
    MessageTooLarge {
        requested_bytes: u64,
        limit_bytes: u64,
    },
    #[error(
        "queue full: requested {requested_bytes} bytes, used {used_bytes} of {limit_bytes} bytes"
    )]
    QueueFull {
        requested_bytes: u64,
        used_bytes: u64,
        limit_bytes: u64,
    },
    #[error("queue is closed")]
    QueueClosed,
}

/// Admission refusals that callers map to a status of their own instead of a generic 4xx/5xx.
#[derive(ThisError, Debug)]
pub enum IngestionError {
    #[error("Organization [{0}] is {1}")]
    OrgBlocked(String, OrgBlockKind),
}

/// Why every gate refuses the org; callers map both kinds alike, only the text differs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OrgBlockKind {
    Blocked,
    Deleted,
}

impl std::fmt::Display for OrgBlockKind {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Blocked => "blocked",
            Self::Deleted => "deleted",
        })
    }
}

#[derive(ThisError, Debug)]
#[error("cannot parse \"{value}\" as {ty}")]
pub struct FromStrError {
    pub value: String,
    pub ty: String,
}

#[derive(ThisError, Debug)]
#[error("cannot convert \"{value}\" to {ty}")]
pub struct FromI16Error {
    pub value: i16,
    pub ty: String,
}

#[derive(ThisError, Debug)]
pub enum DbError {
    #[error("key {0} does not exist")]
    KeyNotExists(String),
    #[error("error {0} performing operation on key {1}")]
    DBOperError(String, String),
    #[error("Unique constraint violation")]
    UniqueViolation,
    #[error("SeaORMError# {0}")]
    SeaORMError(String),
    #[error("error getting dashboard")]
    GetDashboardError(#[from] GetDashboardError),
    #[error("PutDashboard# {0}")]
    PutDashboard(#[from] PutDashboardError),
    #[error("DestinationError# {0}")]
    DestinationError(#[from] DestinationError),
    #[error("TemplateError# {0}")]
    TemplateError(#[from] TemplateError),
    #[error("PutAlert# {0}")]
    PutAlert(#[from] PutAlertError),
    #[error("PutAnomalyConfig# {0}")]
    PutAnomalyConfig(#[from] PutAnomalyConfigError),
}

#[derive(ThisError, Debug)]
pub enum GetDashboardError {
    #[error("dashboard in DB has version {0} which cannot be deserialized")]
    UnsupportedVersion(i32),
}

#[derive(ThisError, Debug)]
pub enum PutDashboardError {
    #[error("error putting dashboard with folder that does not exist")]
    FolderDoesNotExist,
    #[error("error putting dashboard with missing dashboard_id")]
    MissingDashboardId,
    #[error("error putting dashboard with missing title")]
    MissingTitle,
    #[error("error putting dashboard with missing owner")]
    MissingOwner,
    #[error("error putting dashboard with missing inner data for version {0}")]
    MissingInnerData(i32),
    #[error("error updating dashboard that does not exist in the folder")]
    NotFound,
    #[error("error putting dashboard changed by a concurrent write")]
    Conflict,
}

#[derive(ThisError, Debug)]
pub enum PutAnomalyConfigError {
    #[error("error creating anomaly config with folder that does not exist")]
    FolderDoesNotExist,
}

#[derive(ThisError, Debug)]
pub enum PutAlertError {
    #[error("cannot provide alert ID when creating an alert")]
    CreateAlertSetID,
    #[error("must provide alert ID when updating an alert")]
    UpdateAlertMissingID,
    #[error("alert to update not found")]
    UpdateAlertNotFound,
    #[error("error putting alert with folder that does not exist")]
    FolderDoesNotExist,
    #[error("cannot convert {0} into a trigger threshold operator")]
    IntoTriggerThresholdOperator(config::meta::alerts::Operator),
}

#[derive(ThisError, Debug)]
pub enum DestinationError {
    #[error("alert destination template not found")]
    AlertDestTemplateNotFound,
    #[error("alert destination in DB has empty template id")]
    AlertDestEmptyTemplateId,
    #[error("error converting destination id: {0}")]
    ConvertingId(String),
}

#[derive(ThisError, Debug)]
pub enum TemplateError {
    #[error("error converting template id: {0}")]
    ConvertingId(String),
}

#[derive(ThisError, Debug, Clone)]
pub enum ErrorCodes {
    ServerInternalError(String),
    /// A transient server-side refusal, such as an overloaded node; carries the reason.
    ServiceUnavailable(String),
    /// The permission service could not answer; carries the outage reason label.
    AuthzUnavailable(String),
    SearchSQLNotValid(String),
    SearchStreamNotFound(String),
    FullTextSearchFieldNotFound,
    SearchFieldNotFound(String),
    SearchFunctionNotDefined(String),
    SearchParquetFileNotFound,
    SearchFieldHasNoCompatibleDataType(String),
    SearchSQLExecuteError(String),
    SearchCancelQuery(String),
    SearchTimeout(String),
    InvalidParams(String),
    RatelimitExceeded(String),
    SearchHistogramNotAvailable(String),
    /// The stream holds internal records that only their own API reads; carries the stream.
    SearchStreamProtected(String),
    /// The o2-ai replica holding a conversation is unreachable; carries the
    /// session id. Recoverable — the UI restores it into a fresh session.
    AiSessionOwnerUnavailable(String),
    /// Another turn is already running in this AI chat session; carries the
    /// session id. Retry once it finishes.
    AiChatSessionBusy(String),
    /// The installed license does not entitle these features; carries the comma-joined keys.
    LicenseFeatureNotEntitled(String),
    /// The org's contract does not entitle these features; carries the comma-joined keys.
    ContractFeatureNotEntitled(String),
    /// The org is over a contract usage limit: the comma-joined meters, blocked until `until`
    /// (epoch microseconds).
    ContractUsageLimitExceeded {
        meters: String,
        until: i64,
    },
}

impl From<config::meta::search::QueryOutOfRange> for Error {
    fn from(value: config::meta::search::QueryOutOfRange) -> Self {
        Error::ErrorCode(ErrorCodes::InvalidParams(value.to_string()))
    }
}

impl From<sea_orm::DbErr> for Error {
    fn from(value: sea_orm::DbErr) -> Self {
        Error::DbError(DbError::SeaORMError(value.to_string()))
    }
}

impl From<GetDashboardError> for Error {
    fn from(value: GetDashboardError) -> Self {
        Error::DbError(value.into())
    }
}

impl From<PutDashboardError> for Error {
    fn from(value: PutDashboardError) -> Self {
        Error::DbError(value.into())
    }
}

impl From<DestinationError> for Error {
    fn from(value: DestinationError) -> Self {
        Error::DbError(value.into())
    }
}

impl From<TemplateError> for Error {
    fn from(value: TemplateError) -> Self {
        Error::DbError(value.into())
    }
}

impl std::fmt::Display for ErrorCodes {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.to_json())
    }
}

impl Error {
    /// True when a batch was rejected for exceeding `ZO_COLS_PER_RECORD_LIMIT`.
    pub fn is_columns_limit_exceeded(&self) -> bool {
        match self {
            Error::ColumnsLimitExceeded(_) => true,
            Error::OtherError(e) => e
                .downcast_ref::<Error>()
                .is_some_and(Error::is_columns_limit_exceeded),
            _ => false,
        }
    }

    /// True for a PostgreSQL data exception (SQLSTATE class 22), which a retry cannot fix.
    pub fn is_data_exception(&self) -> bool {
        match self {
            Error::SqlxError(sqlx::Error::Database(e)) => e
                .code()
                .is_some_and(|code| code.len() == 5 && code.starts_with("22")),
            _ => false,
        }
    }

    /// An answer that means "over quota, retry later": an expired trial or a contract usage block.
    pub fn is_quota_refusal(&self) -> bool {
        matches!(
            self,
            Error::TrialPeriodExpired
                | Error::ErrorCode(ErrorCodes::ContractUsageLimitExceeded { .. })
        )
    }

    /// The HTTP status code this error maps to. This is the single source of
    /// truth shared by the HTTP response mapping and audit logging.
    pub fn http_status(&self) -> u16 {
        match self {
            Error::ErrorCode(code) => code.http_status(),
            Error::ResourceError(_) => 503,
            Error::Ingestion(IngestionError::OrgBlocked(..)) => 403,
            // A JSON deserialization failure means the client sent a malformed
            // request body, so surface it as 400 rather than a 500 server error.
            _ => 400,
        }
    }
}

impl ErrorCodes {
    /// The HTTP status code this error code maps to.
    pub fn http_status(&self) -> u16 {
        match self {
            ErrorCodes::SearchCancelQuery(_)
            | ErrorCodes::RatelimitExceeded(_)
            | ErrorCodes::ContractUsageLimitExceeded { .. } => 429,
            ErrorCodes::SearchTimeout(_) => 408,
            ErrorCodes::AiSessionOwnerUnavailable(_) | ErrorCodes::AiChatSessionBusy(_) => 409,
            ErrorCodes::LicenseFeatureNotEntitled(_)
            | ErrorCodes::ContractFeatureNotEntitled(_)
            | ErrorCodes::SearchStreamProtected(_) => 403,
            ErrorCodes::ServerInternalError(_) | ErrorCodes::SearchParquetFileNotFound => 500,
            ErrorCodes::ServiceUnavailable(_) | ErrorCodes::AuthzUnavailable(_) => 503,
            ErrorCodes::InvalidParams(_)
            | ErrorCodes::SearchSQLExecuteError(_)
            | ErrorCodes::SearchFieldHasNoCompatibleDataType(_)
            | ErrorCodes::SearchFunctionNotDefined(_)
            | ErrorCodes::FullTextSearchFieldNotFound
            | ErrorCodes::SearchFieldNotFound(_)
            | ErrorCodes::SearchSQLNotValid(_)
            | ErrorCodes::SearchStreamNotFound(_)
            | ErrorCodes::SearchHistogramNotAvailable(_) => 400,
        }
    }

    pub fn get_code(&self) -> u16 {
        match self {
            ErrorCodes::ServerInternalError(_) => 10001,
            ErrorCodes::ServiceUnavailable(_) => 10002,
            ErrorCodes::AuthzUnavailable(_) => 10003,
            ErrorCodes::SearchSQLNotValid(_) => 20001,
            ErrorCodes::SearchStreamNotFound(_) => 20002,
            ErrorCodes::FullTextSearchFieldNotFound => 20003,
            ErrorCodes::SearchFieldNotFound(_) => 20004,
            ErrorCodes::SearchFunctionNotDefined(_) => 20005,
            ErrorCodes::SearchParquetFileNotFound => 20006,
            ErrorCodes::SearchFieldHasNoCompatibleDataType(_) => 20007,
            ErrorCodes::SearchSQLExecuteError(_) => 20008,
            ErrorCodes::SearchCancelQuery(_) => 20009,
            ErrorCodes::SearchTimeout(_) => 20010,
            ErrorCodes::InvalidParams(_) => 20011,
            ErrorCodes::RatelimitExceeded(_) => 20012,
            ErrorCodes::SearchHistogramNotAvailable(_) => 20013,
            ErrorCodes::SearchStreamProtected(_) => 20014,
            ErrorCodes::AiSessionOwnerUnavailable(_) => 30001,
            ErrorCodes::AiChatSessionBusy(_) => 30002,
            ErrorCodes::LicenseFeatureNotEntitled(_) => 40001,
            ErrorCodes::ContractFeatureNotEntitled(_) => 40002,
            ErrorCodes::ContractUsageLimitExceeded { .. } => 40003,
        }
    }

    pub fn get_message(&self) -> String {
        match self {
            ErrorCodes::ServerInternalError(_) => "Server Internal Error".to_string(),
            ErrorCodes::ServiceUnavailable(_) => "Service unavailable".to_string(),
            ErrorCodes::AuthzUnavailable(_) => {
                "Permission service unavailable, try again".to_string()
            }
            ErrorCodes::SearchSQLNotValid(_) => "Search SQL not valid".to_string(),
            ErrorCodes::SearchStreamNotFound(stream) => {
                format!("Search stream not found: {stream}")
            }
            ErrorCodes::FullTextSearchFieldNotFound => {
                "Full text search field not found".to_string()
            }
            ErrorCodes::SearchFieldNotFound(field) => format!("Search field not found: {field}"),
            ErrorCodes::SearchFunctionNotDefined(func) => {
                format!("Search function not defined: {func}")
            }
            ErrorCodes::SearchParquetFileNotFound => "Search parquet file not found".to_string(),
            ErrorCodes::SearchFieldHasNoCompatibleDataType(field) => {
                format!("Search field has no compatible data type: {field}")
            }
            ErrorCodes::SearchSQLExecuteError(_) => "Search SQL execute error".to_string(),
            ErrorCodes::SearchCancelQuery(_) => "Search query was cancelled".to_string(),
            ErrorCodes::SearchTimeout(_) => "Search query timed out".to_string(),
            ErrorCodes::InvalidParams(_) => "Invalid parameters".to_string(),
            ErrorCodes::RatelimitExceeded(_) => "Ratelimit exceeded".to_string(),
            ErrorCodes::SearchHistogramNotAvailable(_) => {
                "Search histogram not available".to_string()
            }
            ErrorCodes::SearchStreamProtected(stream) => {
                format!("Stream {stream} holds internal records and cannot be searched")
            }
            ErrorCodes::AiSessionOwnerUnavailable(_) => {
                "The replica serving this conversation is unavailable".to_string()
            }
            ErrorCodes::AiChatSessionBusy(_) => {
                "Another turn is already running in this conversation".to_string()
            }
            ErrorCodes::LicenseFeatureNotEntitled(features) => {
                let names: Vec<&str> = features
                    .split(", ")
                    .map(|key| Feature::from_str(key).map_or(key, |f| f.display_name()))
                    .collect();
                format!(
                    "Features not included in your license: {}",
                    names.join(", ")
                )
            }
            ErrorCodes::ContractFeatureNotEntitled(features) => {
                format!("Features not included in your contract: {features}")
            }
            ErrorCodes::ContractUsageLimitExceeded { meters, until } => {
                let until = chrono::DateTime::from_timestamp_micros(*until).map_or_else(
                    || until.to_string(),
                    |t| t.format("%Y-%m-%d %H:%M UTC").to_string(),
                );
                format!(
                    "Usage limit exceeded on your contract ({meters}). Metered features are blocked until {until}. Contact your account manager."
                )
            }
        }
    }

    pub fn get_inner_message(&self) -> String {
        match self {
            ErrorCodes::ServerInternalError(msg) => msg.to_owned(),
            ErrorCodes::ServiceUnavailable(reason) => reason.to_owned(),
            ErrorCodes::AuthzUnavailable(reason) => reason.to_owned(),
            ErrorCodes::SearchSQLNotValid(sql) => sql.to_owned(),
            ErrorCodes::SearchStreamNotFound(stream) => stream.to_owned(),
            ErrorCodes::FullTextSearchFieldNotFound => "".to_string(),
            ErrorCodes::SearchFieldNotFound(field) => field.to_owned(),
            ErrorCodes::SearchFunctionNotDefined(func) => func.to_owned(),
            ErrorCodes::SearchParquetFileNotFound => "".to_string(),
            ErrorCodes::SearchFieldHasNoCompatibleDataType(field) => field.to_owned(),
            ErrorCodes::SearchSQLExecuteError(msg) => msg.to_owned(),
            ErrorCodes::SearchCancelQuery(msg) => msg.to_owned(),
            ErrorCodes::SearchTimeout(msg) => msg.to_owned(),
            ErrorCodes::InvalidParams(msg) => msg.to_owned(),
            ErrorCodes::RatelimitExceeded(msg) => msg.to_owned(),
            ErrorCodes::SearchHistogramNotAvailable(msg) => msg.to_owned(),
            ErrorCodes::SearchStreamProtected(stream) => stream.to_owned(),
            ErrorCodes::AiSessionOwnerUnavailable(session_id) => session_id.to_owned(),
            ErrorCodes::AiChatSessionBusy(session_id) => session_id.to_owned(),
            ErrorCodes::LicenseFeatureNotEntitled(features) => features.to_owned(),
            ErrorCodes::ContractFeatureNotEntitled(features) => features.to_owned(),
            // `from_json` reads both back; a meter name never holds a `|`
            ErrorCodes::ContractUsageLimitExceeded { meters, until } => format!("{meters}|{until}"),
        }
    }

    pub fn get_error_detail(&self) -> String {
        match self {
            ErrorCodes::ServerInternalError(msg) => msg.to_owned(),
            ErrorCodes::ServiceUnavailable(reason) => reason.to_owned(),
            // A stream `error` event has no error-code field, so the detail names the outage.
            ErrorCodes::AuthzUnavailable(_) => AUTHZ_UNAVAILABLE.to_string(),
            ErrorCodes::SearchSQLNotValid(sql) => sql.to_owned(),
            ErrorCodes::SearchStreamNotFound(_) => "".to_string(),
            ErrorCodes::FullTextSearchFieldNotFound => "".to_string(),
            ErrorCodes::SearchFieldNotFound(_) => "".to_string(),
            ErrorCodes::SearchFunctionNotDefined(_) => "".to_string(),
            ErrorCodes::SearchParquetFileNotFound => "".to_string(),
            ErrorCodes::SearchFieldHasNoCompatibleDataType(_) => "".to_string(),
            ErrorCodes::SearchSQLExecuteError(msg) => msg.to_owned(),
            ErrorCodes::SearchCancelQuery(msg) => msg.to_string(),
            ErrorCodes::SearchTimeout(msg) => msg.to_owned(),
            ErrorCodes::InvalidParams(msg) => msg.to_owned(),
            ErrorCodes::RatelimitExceeded(msg) => msg.to_owned(),
            ErrorCodes::SearchHistogramNotAvailable(msg) => msg.to_owned(),
            ErrorCodes::SearchStreamProtected(_) => "".to_string(),
            ErrorCodes::AiSessionOwnerUnavailable(session_id) => session_id.to_owned(),
            ErrorCodes::AiChatSessionBusy(session_id) => session_id.to_owned(),
            ErrorCodes::LicenseFeatureNotEntitled(features) => features.to_owned(),
            ErrorCodes::ContractFeatureNotEntitled(features) => features.to_owned(),
            ErrorCodes::ContractUsageLimitExceeded { meters, .. } => meters.to_owned(),
        }
    }

    pub fn to_json(&self) -> String {
        let mut map = json::Map::new();
        map.insert("code".to_string(), json::Value::from(self.get_code()));
        map.insert("message".to_string(), json::Value::from(self.get_message()));
        map.insert(
            "inner".to_string(),
            json::Value::from(self.get_inner_message()),
        );
        json::Value::Object(map).to_string()
    }

    pub fn from_json(json: &str) -> Result<ErrorCodes> {
        let val: json::Value = match json::from_str(json) {
            Ok(val) => val,
            Err(_) => return Ok(ErrorCodes::ServerInternalError(json.to_string())),
        };
        let map = match val.as_object() {
            Some(map) => map,
            None => return Ok(ErrorCodes::ServerInternalError(json.to_string())),
        };
        let code = match map.get("code") {
            Some(code) => match code.as_i64() {
                Some(code) => code as u16,
                None => return Ok(ErrorCodes::ServerInternalError(json.to_string())),
            },
            None => return Ok(ErrorCodes::ServerInternalError(json.to_string())),
        };
        let message = match map.get("inner") {
            Some(message) => match message {
                json::Value::String(message) => message.to_owned(),
                _ => message.to_string(),
            },
            None => return Ok(ErrorCodes::ServerInternalError(json.to_string())),
        };
        match code {
            10001 => Ok(ErrorCodes::ServerInternalError(message)),
            10002 => Ok(ErrorCodes::ServiceUnavailable(message)),
            10003 => Ok(ErrorCodes::AuthzUnavailable(message)),
            20001 => Ok(ErrorCodes::SearchSQLNotValid(message)),
            20002 => Ok(ErrorCodes::SearchStreamNotFound(message)),
            20003 => Ok(ErrorCodes::FullTextSearchFieldNotFound),
            20004 => Ok(ErrorCodes::SearchFieldNotFound(message)),
            20005 => Ok(ErrorCodes::SearchFunctionNotDefined(message)),
            20006 => Ok(ErrorCodes::SearchParquetFileNotFound),
            20007 => Ok(ErrorCodes::SearchFieldHasNoCompatibleDataType(message)),
            20008 => Ok(ErrorCodes::SearchSQLExecuteError(message)),
            20009 => Ok(ErrorCodes::SearchCancelQuery(message)),
            20010 => Ok(ErrorCodes::SearchTimeout(message)),
            20011 => Ok(ErrorCodes::InvalidParams(message)),
            20012 => Ok(ErrorCodes::RatelimitExceeded(message)),
            20013 => Ok(ErrorCodes::SearchHistogramNotAvailable(message)),
            20014 => Ok(ErrorCodes::SearchStreamProtected(message)),
            30001 => Ok(ErrorCodes::AiSessionOwnerUnavailable(message)),
            30002 => Ok(ErrorCodes::AiChatSessionBusy(message)),
            40001 => Ok(ErrorCodes::LicenseFeatureNotEntitled(message)),
            40002 => Ok(ErrorCodes::ContractFeatureNotEntitled(message)),
            40003 => {
                let (meters, until) = message.rsplit_once('|').unwrap_or((&message, "0"));
                Ok(ErrorCodes::ContractUsageLimitExceeded {
                    meters: meters.to_string(),
                    until: until.parse().unwrap_or_default(),
                })
            }
            _ => Ok(ErrorCodes::ServerInternalError(json.to_string())),
        }
    }
}

#[derive(ThisError, Debug)]
pub enum JwtError {
    #[error("No matching JWK found for the given kid")]
    KeyNotExists(),
    #[error("Token doesn't have a {0} field")]
    MissingAttribute(String),
    #[error("Token can't be verified")]
    ValidationFailed(),
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_error() {
        let err = Error::Message("Ni! Try again.".to_string());
        assert_eq!("Error# Ni! Try again.", &err.to_string());

        let err = Error::from(DbError::KeyNotExists("/another/shrubbery".to_string()));
        assert_eq!(
            "DbError# key /another/shrubbery does not exist",
            &err.to_string()
        );
    }

    #[test]
    fn test_error_codes_get_code() {
        assert_eq!(
            ErrorCodes::ServerInternalError("x".into()).get_code(),
            10001
        );
        assert_eq!(ErrorCodes::SearchSQLNotValid("x".into()).get_code(), 20001);
        assert_eq!(
            ErrorCodes::SearchStreamNotFound("x".into()).get_code(),
            20002
        );
        assert_eq!(ErrorCodes::FullTextSearchFieldNotFound.get_code(), 20003);
        assert_eq!(
            ErrorCodes::SearchFieldNotFound("x".into()).get_code(),
            20004
        );
        assert_eq!(
            ErrorCodes::SearchFunctionNotDefined("x".into()).get_code(),
            20005
        );
        assert_eq!(ErrorCodes::SearchParquetFileNotFound.get_code(), 20006);
        assert_eq!(
            ErrorCodes::SearchFieldHasNoCompatibleDataType("x".into()).get_code(),
            20007
        );
        assert_eq!(
            ErrorCodes::SearchSQLExecuteError("x".into()).get_code(),
            20008
        );
        assert_eq!(ErrorCodes::SearchCancelQuery("x".into()).get_code(), 20009);
        assert_eq!(ErrorCodes::SearchTimeout("x".into()).get_code(), 20010);
        assert_eq!(ErrorCodes::InvalidParams("x".into()).get_code(), 20011);
        assert_eq!(ErrorCodes::RatelimitExceeded("x".into()).get_code(), 20012);
        assert_eq!(
            ErrorCodes::SearchHistogramNotAvailable("x".into()).get_code(),
            20013
        );
    }

    #[test]
    fn test_license_feature_not_entitled() {
        let err = ErrorCodes::LicenseFeatureNotEntitled("oncall, incidents".into());
        assert_eq!(err.get_code(), 40001);
        assert_eq!(err.http_status(), 403);
        assert_eq!(err.get_error_detail(), "oncall, incidents");
        assert_eq!(
            err.get_message(),
            "Features not included in your license: On-Call, Incidents"
        );
        match ErrorCodes::from_json(&err.to_json()).unwrap() {
            ErrorCodes::LicenseFeatureNotEntitled(keys) => assert_eq!(keys, "oncall, incidents"),
            other => panic!("round trip lost the variant: {other:?}"),
        }
    }

    #[test]
    fn test_contract_feature_not_entitled() {
        let err = ErrorCodes::ContractFeatureNotEntitled("oncall".into());
        assert_eq!(err.get_code(), 40002);
        assert_eq!(err.http_status(), 403);
        assert_eq!(err.get_error_detail(), "oncall");
        assert_eq!(
            err.get_message(),
            "Features not included in your contract: oncall"
        );
        match ErrorCodes::from_json(&err.to_json()).unwrap() {
            ErrorCodes::ContractFeatureNotEntitled(keys) => assert_eq!(keys, "oncall"),
            other => panic!("round trip lost the variant: {other:?}"),
        }
    }

    #[test]
    fn test_contract_usage_limit_exceeded() {
        let err = ErrorCodes::ContractUsageLimitExceeded {
            meters: "ingestion, query".into(),
            until: 1_793_577_600_000_000,
        };
        assert_eq!(err.get_code(), 40003);
        assert_eq!(err.http_status(), 429);
        assert_eq!(err.get_error_detail(), "ingestion, query");
        assert_eq!(
            err.get_message(),
            "Usage limit exceeded on your contract (ingestion, query). Metered features are blocked until 2026-11-02 00:00 UTC. Contact your account manager."
        );
        match ErrorCodes::from_json(&err.to_json()).unwrap() {
            ErrorCodes::ContractUsageLimitExceeded { meters, until } => {
                assert_eq!(
                    (meters.as_str(), until),
                    ("ingestion, query", 1_793_577_600_000_000)
                )
            }
            other => panic!("round trip lost the variant: {other:?}"),
        }
        let refusal = Error::ErrorCode(err);
        assert!(refusal.is_quota_refusal());
        assert_eq!(refusal.http_status(), 429);
        assert!(Error::TrialPeriodExpired.is_quota_refusal());
        assert!(
            !Error::ErrorCode(ErrorCodes::ContractFeatureNotEntitled("x".into()))
                .is_quota_refusal()
        );
    }

    #[test]
    fn test_license_feature_not_entitled_keeps_an_unknown_key() {
        let err = ErrorCodes::LicenseFeatureNotEntitled("rum, not_a_feature".into());
        assert_eq!(
            err.get_message(),
            "Features not included in your license: Real User Monitoring, not_a_feature"
        );
        assert_eq!(err.get_error_detail(), "rum, not_a_feature");
    }

    #[test]
    fn a_protected_stream_refusal_is_a_403_with_its_own_code() {
        let err = ErrorCodes::SearchStreamProtected("s".into());
        assert_eq!(err.http_status(), 403);
        assert_eq!(
            Error::ErrorCode(ErrorCodes::SearchStreamProtected("s".into())).http_status(),
            403
        );
        assert_eq!(err.get_code(), 20014);
        assert_eq!(err.get_inner_message(), "s");
        assert_eq!(err.get_error_detail(), "");
        assert_eq!(
            err.get_message(),
            "Stream s holds internal records and cannot be searched"
        );
        match ErrorCodes::from_json(&err.to_json()).unwrap() {
            ErrorCodes::SearchStreamProtected(stream) => assert_eq!(stream, "s"),
            other => panic!("round trip lost the variant: {other:?}"),
        }
    }

    #[test]
    fn an_authz_outage_is_a_503_that_keeps_its_reason_and_names_itself() {
        let err = ErrorCodes::AuthzUnavailable("server:502".into());
        assert_eq!(err.http_status(), 503);
        assert_eq!(err.get_code(), 10003);
        assert_eq!(
            err.get_message(),
            "Permission service unavailable, try again"
        );
        assert_eq!(err.get_error_detail(), AUTHZ_UNAVAILABLE);
        match ErrorCodes::from_json(&err.to_json()).unwrap() {
            ErrorCodes::AuthzUnavailable(reason) => assert_eq!(reason, "server:502"),
            other => panic!("round trip lost the variant: {other:?}"),
        }
    }

    #[test]
    fn test_error_codes_get_message() {
        assert_eq!(
            ErrorCodes::SearchStreamNotFound("nginx".into()).get_message(),
            "Search stream not found: nginx"
        );
        assert_eq!(
            ErrorCodes::SearchFieldNotFound("level".into()).get_message(),
            "Search field not found: level"
        );
        assert_eq!(
            ErrorCodes::FullTextSearchFieldNotFound.get_message(),
            "Full text search field not found"
        );
        assert_eq!(
            ErrorCodes::ServerInternalError("oops".into()).get_message(),
            "Server Internal Error"
        );
    }

    #[test]
    fn test_error_codes_get_inner_message() {
        assert_eq!(
            ErrorCodes::SearchSQLNotValid("bad sql".into()).get_inner_message(),
            "bad sql"
        );
        assert_eq!(
            ErrorCodes::FullTextSearchFieldNotFound.get_inner_message(),
            ""
        );
        assert_eq!(
            ErrorCodes::SearchParquetFileNotFound.get_inner_message(),
            ""
        );
        assert_eq!(
            ErrorCodes::InvalidParams("missing field".into()).get_inner_message(),
            "missing field"
        );
    }

    #[test]
    fn test_error_codes_get_error_detail() {
        // variants where detail equals inner message
        assert_eq!(
            ErrorCodes::SearchSQLExecuteError("timeout".into()).get_error_detail(),
            "timeout"
        );
        // variants where detail is always empty
        assert_eq!(
            ErrorCodes::SearchStreamNotFound("stream".into()).get_error_detail(),
            ""
        );
        assert_eq!(
            ErrorCodes::FullTextSearchFieldNotFound.get_error_detail(),
            ""
        );
    }

    #[test]
    fn test_error_codes_to_json_and_from_json_roundtrip() {
        let variants = vec![
            ErrorCodes::ServerInternalError("internal msg".into()),
            ErrorCodes::SearchSQLNotValid("SELECT bad".into()),
            ErrorCodes::SearchStreamNotFound("my_stream".into()),
            ErrorCodes::SearchSQLExecuteError("exec err".into()),
            ErrorCodes::SearchCancelQuery("cancelled".into()),
            ErrorCodes::SearchTimeout("timed out".into()),
        ];

        for ec in variants {
            let json = ec.to_json();
            let restored = ErrorCodes::from_json(&json).unwrap();
            assert_eq!(ec.get_code(), restored.get_code());
            assert_eq!(ec.get_inner_message(), restored.get_inner_message());
        }
    }

    #[test]
    fn test_error_codes_from_json_invalid_input() {
        // non-JSON → falls back to ServerInternalError
        let result = ErrorCodes::from_json("not json at all").unwrap();
        assert!(matches!(result, ErrorCodes::ServerInternalError(_)));

        // unknown code → falls back to ServerInternalError
        let unknown_json = r#"{"code":99999,"message":"x","inner":"y"}"#;
        let result = ErrorCodes::from_json(unknown_json).unwrap();
        assert!(matches!(result, ErrorCodes::ServerInternalError(_)));
    }

    #[test]
    fn test_error_codes_display() {
        let ec = ErrorCodes::InvalidParams("bad input".into());
        let s = ec.to_string();
        // Display delegates to to_json(), so it should be valid JSON
        let parsed: serde_json::Value = serde_json::from_str(&s).unwrap();
        assert_eq!(parsed["code"], 20011);
        assert_eq!(parsed["inner"], "bad input");
    }

    #[test]
    fn test_error_codes_from_json_round_trips_20011_to_20013() {
        for (code, expected) in [
            (
                20011,
                ErrorCodes::InvalidParams("invalid_params".to_string()),
            ),
            (
                20012,
                ErrorCodes::RatelimitExceeded("rate_exceeded".to_string()),
            ),
            (
                20013,
                ErrorCodes::SearchHistogramNotAvailable("histogram_unavail".to_string()),
            ),
        ] {
            let result = ErrorCodes::from_json(&expected.to_json()).unwrap();
            assert_eq!(result.get_code(), code);
            assert_eq!(result.get_inner_message(), expected.get_inner_message());
        }
    }

    #[test]
    fn test_from_get_dashboard_error_wraps_in_db_error() {
        let e = GetDashboardError::UnsupportedVersion(99);
        let err = Error::from(e);
        assert!(err.to_string().contains("DbError#"));
    }

    #[test]
    fn test_from_put_dashboard_error_wraps_in_db_error() {
        let e = PutDashboardError::FolderDoesNotExist;
        let err = Error::from(e);
        assert!(err.to_string().contains("DbError#"));
    }

    #[test]
    fn test_from_template_error_wraps_in_db_error() {
        let e = TemplateError::ConvertingId("bad-id".to_string());
        let err = Error::from(e);
        assert!(err.to_string().contains("DbError#"));
    }

    #[test]
    fn test_from_destination_error_wraps_in_db_error() {
        let e = DestinationError::AlertDestTemplateNotFound;
        let err = Error::from(e);
        assert!(err.to_string().contains("DbError#"));
    }

    #[test]
    fn test_error_codes_get_message_all_remaining_variants() {
        assert_eq!(
            ErrorCodes::SearchFunctionNotDefined("my_fn".into()).get_message(),
            "Search function not defined: my_fn"
        );
        assert_eq!(
            ErrorCodes::SearchParquetFileNotFound.get_message(),
            "Search parquet file not found"
        );
        assert_eq!(
            ErrorCodes::SearchFieldHasNoCompatibleDataType("ts".into()).get_message(),
            "Search field has no compatible data type: ts"
        );
        assert_eq!(
            ErrorCodes::SearchSQLExecuteError("err".into()).get_message(),
            "Search SQL execute error"
        );
        assert_eq!(
            ErrorCodes::RatelimitExceeded("too fast".into()).get_message(),
            "Ratelimit exceeded"
        );
        assert_eq!(
            ErrorCodes::SearchHistogramNotAvailable("msg".into()).get_message(),
            "Search histogram not available"
        );
    }

    #[test]
    fn test_a_blocked_or_deleted_org_is_forbidden_and_named_by_its_kind() {
        for (kind, text) in [
            (OrgBlockKind::Blocked, "Organization [t1] is blocked"),
            (OrgBlockKind::Deleted, "Organization [t1] is deleted"),
        ] {
            let e = Error::from(IngestionError::OrgBlocked("t1".into(), kind));
            assert_eq!(e.http_status(), 403, "{kind}");
            assert_eq!(e.to_string(), text);
        }
    }

    #[derive(Debug)]
    struct CodedDbError(&'static str);

    impl std::fmt::Display for CodedDbError {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str(self.0)
        }
    }

    impl std::error::Error for CodedDbError {}

    impl sqlx::error::DatabaseError for CodedDbError {
        fn message(&self) -> &str {
            self.0
        }

        fn code(&self) -> Option<std::borrow::Cow<'_, str>> {
            Some(self.0.into())
        }

        fn as_error(&self) -> &(dyn std::error::Error + Send + Sync + 'static) {
            self
        }

        fn as_error_mut(&mut self) -> &mut (dyn std::error::Error + Send + Sync + 'static) {
            self
        }

        fn into_error(self: Box<Self>) -> Box<dyn std::error::Error + Send + Sync + 'static> {
            self
        }

        fn kind(&self) -> sqlx::error::ErrorKind {
            sqlx::error::ErrorKind::Other
        }
    }

    fn db_error(code: &'static str) -> Error {
        Error::SqlxError(sqlx::Error::Database(Box::new(CodedDbError(code))))
    }

    #[test]
    fn test_is_data_exception() {
        // 22001: string_data_right_truncation, e.g. a stream key longer than VARCHAR(256)
        assert!(db_error("22001").is_data_exception());
        assert!(db_error("22P02").is_data_exception());
        // 40001 serialization_failure is transient; "22" alone is SQLite's SQLITE_NOLFS
        assert!(!db_error("40001").is_data_exception());
        assert!(!db_error("22").is_data_exception());
        assert!(!Error::Message("22001".to_string()).is_data_exception());
        // callers that return anyhow, such as the stats job, downcast to reach it
        let wrapped = anyhow::Error::from(db_error("22001"));
        assert!(
            wrapped
                .downcast_ref::<Error>()
                .is_some_and(Error::is_data_exception)
        );
    }
}
