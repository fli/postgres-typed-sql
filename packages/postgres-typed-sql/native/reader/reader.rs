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

// Run one task on the libuv pool, with bounded work sharing for many files.
// A read error sends the caller back through the portable diagnostic path.
#[napi]
pub fn hash_sources(paths: Vec<String>) -> napi::bindgen_prelude::AsyncTask<HashSources> {
    napi::bindgen_prelude::AsyncTask::new(HashSources(paths))
}

pub struct HashSources(Vec<String>);

#[napi]
impl napi::Task for HashSources {
    type Output = Vec<String>;
    type JsValue = Vec<String>;

    fn compute(&mut self) -> Result<Self::Output> {
        if self.0.is_empty() {
            return Ok(Vec::new());
        }
        let workers = std::thread::available_parallelism()
            .map_or(1, usize::from)
            .min(4)
            .min(self.0.len().div_ceil(64));
        std::thread::scope(|scope| {
            let jobs: Vec<_> = self
                .0
                .chunks(self.0.len().div_ceil(workers))
                .map(|chunk| {
                    scope.spawn(move || {
                        chunk
                            .iter()
                            .map(|path| {
                                let bytes = std::fs::read(path).map_err(|_| invalid())?;
                                std::str::from_utf8(&bytes).map_err(|_| invalid())?;
                                const DIGITS: &[u8] = b"0123456789abcdef";
                                let mut hex = String::with_capacity(64);
                                for &b in Sha256::digest(&bytes).iter() {
                                    hex.push(DIGITS[(b >> 4) as usize] as char);
                                    hex.push(DIGITS[(b & 15) as usize] as char);
                                }
                                Ok(hex)
                            })
                            .collect::<Result<Vec<String>>>()
                    })
                })
                .collect();
            let mut hashes = Vec::with_capacity(self.0.len());
            for job in jobs {
                hashes.extend(job.join().map_err(|_| invalid())??);
            }
            Ok(hashes)
        })
    }

    fn resolve(&mut self, _env: napi::Env, hashes: Self::Output) -> Result<Self::JsValue> {
        Ok(hashes)
    }
}

#[napi]
pub fn inventory(roots: Vec<String>, ignored: Vec<String>) -> Result<Vec<String>> {
    use std::collections::HashSet;
    use std::path::{Path, PathBuf};
    fn walk(
        root: &Path,
        ignored: &[String],
        seen: &mut HashSet<PathBuf>,
        files: &mut Vec<String>,
    ) -> std::io::Result<()> {
        for entry in std::fs::read_dir(root)? {
            let item = entry?;
            let kind = item.file_type()?;
            let name = item
                .file_name()
                .into_string()
                .map_err(|_| std::io::ErrorKind::InvalidData)?;
            let path = item.path();
            if kind.is_dir() && !name.starts_with('.') && !ignored.contains(&name) {
                walk(&path, ignored, seen, files)?;
            } else if kind.is_file()
                && name.ends_with(".typed.sql")
                && seen.insert(path.canonicalize()?)
            {
                files.push(
                    path.into_os_string()
                        .into_string()
                        .map_err(|_| std::io::ErrorKind::InvalidData)?,
                );
            }
        }
        Ok(())
    }
    let mut seen = HashSet::new();
    let mut files = Vec::new();
    for root in roots {
        walk(Path::new(&root), &ignored, &mut seen, &mut files).map_err(|_| invalid())?;
    }
    Ok(files)
}
