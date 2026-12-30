use std::fmt;
use std::io;

use serde_json::{Map, Value, json};

/// A failure with a code from the library's closed list and plain parameters, never a sentence.
#[derive(Clone, Debug, PartialEq)]
pub struct Refused {
    pub code: String,
    pub params: Map<String, Value>,
}

impl Refused {
    pub fn new(code: &str) -> Self {
        Self {
            code: code.to_string(),
            params: Map::new(),
        }
    }

    /// The refusal with one more parameter.
    #[must_use]
    pub fn with(mut self, name: &str, value: impl Into<Value>) -> Self {
        self.params.insert(name.to_string(), value.into());
        self
    }

    /// The answer the frontend reads: `{ok: false, code, params}`.
    pub fn answer(&self) -> Value {
        json!({ "ok": false, "code": self.code, "params": self.params })
    }
}

impl From<&io::Error> for Refused {
    /// What an operating system error means to the library.
    fn from(error: &io::Error) -> Self {
        Self::new(match error.kind() {
            io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded => "no-space",
            io::ErrorKind::PermissionDenied | io::ErrorKind::ReadOnlyFilesystem => "no-access",
            _ => "unavailable",
        })
    }
}

#[derive(Debug)]
pub enum Error {
    /// Refused by a check: the code says why.
    Refused(Refused),
    /// Refused by the system: a full disk, no access, a file that went away.
    Io(io::Error),
    /// A value JSON cannot hold, or a shape no check expected.
    Invalid,
}

impl Error {
    pub fn refusal(&self) -> Refused {
        match self {
            Self::Refused(refused) => refused.clone(),
            Self::Io(error) => Refused::from(error),
            Self::Invalid => Refused::new("unavailable"),
        }
    }

    /// The answer the frontend reads, as the Python methods give it.
    pub fn answer(&self) -> Value {
        self.refusal().answer()
    }

    pub(crate) fn is_refused(&self) -> bool {
        matches!(self, Self::Refused(_))
    }

    pub(crate) fn is_io(&self) -> bool {
        matches!(self, Self::Io(_))
    }

    pub(crate) fn has_code(&self, code: &str) -> bool {
        matches!(self, Self::Refused(refused) if refused.code == code)
    }
}

impl From<Refused> for Error {
    fn from(refused: Refused) -> Self {
        Self::Refused(refused)
    }
}

impl From<io::Error> for Error {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Refused(refused) => write!(f, "refused: {}", refused.code),
            Self::Io(error) => write!(f, "{error}"),
            Self::Invalid => f.write_str("invalid value"),
        }
    }
}

impl std::error::Error for Error {}
