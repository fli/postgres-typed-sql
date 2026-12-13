//! Immutable, checked view of a prepared SQL pack. JavaScript establishes the
//! trusted digest and verifies the inventory before exposing a project.
use napi::bindgen_prelude::{BufferSlice, Error, Result};
use napi_derive::napi;
use serde_json::Value;
use sha2::{Digest, Sha256};

fn invalid() -> Error {
    Error::from_reason("Invalid prepared SQL artifact.")
}

struct Entry {
    path: String,
    hash: [u8; 32],
    start: usize,
    middle: usize,
    end: usize,
}

#[napi]
pub struct Reader {
    data: Vec<u8>,
    entries: Vec<Entry>,
}

impl Reader {
    fn checked(&self, index: u32, content: &[u8]) -> Result<&Entry> {
        let entry = self.entries.get(index as usize).ok_or_else(invalid)?;
        if Sha256::digest(content)[..] != entry.hash {
            return Err(Error::from_reason(format!(
                "Prepared SQL source does not match: {}",
                entry.path
            )));
        }
        Ok(entry)
    }
}

#[napi]
impl Reader {
    #[napi(constructor)]
    pub fn new(data: BufferSlice<'_>, identity: String) -> Result<Self> {
        let end = data.iter().position(|b| *b == b'\n').ok_or_else(invalid)?;
        let header: Value = serde_json::from_slice(&data[..end]).map_err(|_| invalid())?;
        if header["version"] != 2 || header["configIdentity"] != identity {
            return Err(Error::from_reason("Prepared SQL project identity changed."));
        }
        let mut entries = Vec::new();
        let mut start = end + 1;
        for row in header["files"].as_array().ok_or_else(invalid)? {
            let path = row[0].as_str().ok_or_else(invalid)?.to_owned();
            let hex = row[1]
                .as_str()
                .filter(|s| s.len() == 64 && s.is_ascii())
                .ok_or_else(invalid)?;
            let mut hash = [0; 32];
            for (i, byte) in hash.iter_mut().enumerate() {
                *byte = u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).map_err(|_| invalid())?;
            }
            let size = |i: usize| {
                row[i]
                    .as_u64()
                    .and_then(|n| usize::try_from(n).ok())
                    .filter(|n| *n > 0)
                    .ok_or_else(invalid)
            };
            let middle = start.checked_add(size(2)?).ok_or_else(invalid)?;
            let end = middle
                .checked_add(size(3)?)
                .filter(|n| *n <= data.len())
                .ok_or_else(invalid)?;
            entries.push(Entry {
                path,
                hash,
                start,
                middle,
                end,
            });
            start = end;
        }
        if start != data.len() {
            return Err(invalid());
        }
        Ok(Self {
            data: data.to_vec(),
            entries,
        })
    }

    #[napi]
    pub fn paths(&self) -> Vec<String> {
        self.entries
            .iter()
            .map(|entry| entry.path.clone())
            .collect()
    }

    #[napi]
    pub fn verify(&self, index: u32, content: BufferSlice<'_>) -> Result<()> {
        self.checked(index, &content).map(|_| ())
    }

    #[napi]
    pub fn read(&self, index: u32, content: String, declarations: bool) -> Result<String> {
        let entry = self.checked(index, content.as_bytes())?;
        let range = if declarations {
            entry.middle..entry.end
        } else {
            entry.start..entry.middle
        };
        String::from_utf8(self.data[range].to_vec()).map_err(|_| invalid())
    }
}
