//! Fetches, browses and caches AutoEq's measurement/target catalogue directly from
//! GitHub — everything `cageq-core` needed the Python sidecar for on the catalogue
//! side (`fetch_raw_curves`, `list_headphones`, `list_targets`, `measurement_curves`).
//!
//! Two halves: [`fetch_curve`] answers "given a known catalogue path, what's the
//! curve" (a plain file fetch + CSV parse); [`index`] answers "what paths exist at
//! all" (a GitHub tree-API index build, with each measurement source's own
//! `name_index.tsv` enriching the result with its rig). A headphone/target picked
//! from [`index::build_index`]/[`index::list_targets`] is exactly the path
//! [`fetch_curve`] expects.

mod csv_parse;
pub mod index;

use std::io::Read;
use std::path::PathBuf;
use std::time::Duration;

use ureq::tls::{RootCerts, TlsConfig, TlsProvider};

pub use csv_parse::{parse_csv, CsvError};

const GH_RAW: &str = "https://raw.githubusercontent.com/jaakkopasanen/AutoEq/master";
const HTTP_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, thiserror::Error)]
pub enum CatalogError {
    #[error("network error fetching {url}: {source}")]
    Http { url: String, source: Box<ureq::Error> },
    /// A 403 with `X-RateLimit-Remaining: 0`, or a 429 — distinguished from a generic
    /// [`CatalogError::Http`] (a 404, DNS failure, etc.) so callers can tell "you're
    /// rate-limited, try later" from "something is actually broken".
    #[error("GitHub rate limit hit fetching {url}{}", retry_after.as_deref().map(|s| format!(" (retry after {s})")).unwrap_or_default())]
    RateLimited { url: String, retry_after: Option<String> },
    #[error("cache I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("CSV parse error: {0}")]
    Csv(#[from] CsvError),
    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
    /// GitHub's recursive tree API silently cuts a listing short past ~100k
    /// entries/~7MB and sets `"truncated": true` instead of failing the request.
    #[error("GitHub truncated the recursive tree listing for {sha} — catalogue would be incomplete")]
    TruncatedTree { sha: String },
}

/// `_cache_dir` (`sidecar_dsp.py:99-102`): `$CAGEQ_CACHE_DIR`, else the system temp
/// dir's `cageq-cache` subdirectory — the *same* directory the Python sidecar already
/// uses, so a file fetched by either side stays cached for the other.
pub(crate) fn cache_dir() -> std::io::Result<PathBuf> {
    let d = std::env::var("CAGEQ_CACHE_DIR").map(PathBuf::from).unwrap_or_else(|_| std::env::temp_dir().join("cageq-cache"));
    std::fs::create_dir_all(&d)?;
    Ok(d)
}

/// Matches `urllib.parse.quote`'s default (`safe='/'`): percent-encode everything
/// except unreserved characters and the path separator, segment by segment so `/`
/// itself is never encoded.
fn urlencode_path(path: &str) -> String {
    path.split('/').map(percent_encode_segment).collect::<Vec<_>>().join("/")
}

fn percent_encode_segment(seg: &str) -> String {
    let mut out = String::with_capacity(seg.len());
    for b in seg.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

pub(crate) fn http_get_binary(url: &str) -> Result<Vec<u8>, CatalogError> {
    // Windows' TLS and its certificate store (see Cargo.toml).
    let tls = TlsConfig::builder().provider(TlsProvider::NativeTls).root_certs(RootCerts::PlatformVerifier).build();
    let failed = |e| CatalogError::Http { url: url.to_string(), source: Box::new(e) };
    let resp = ureq::get(url)
        .header("User-Agent", "CAGEq")
        .header("Accept", "application/vnd.github+json")
        .config()
        .tls_config(tls)
        .timeout_global(Some(HTTP_TIMEOUT))
        // As an error, a status comes without its headers, and those tell a rate limit from the rest.
        .http_status_as_error(false)
        .build()
        .call()
        .map_err(failed)?;
    let code = resp.status().as_u16();
    if code >= 400 {
        let header = |name: &str| resp.headers().get(name).and_then(|v| v.to_str().ok());
        if code == 429 || (code == 403 && header("x-ratelimit-remaining") == Some("0")) {
            let retry_after = header("retry-after").or_else(|| header("x-ratelimit-reset")).map(str::to_string);
            return Err(CatalogError::RateLimited { url: url.to_string(), retry_after });
        }
        return Err(failed(ureq::Error::StatusCode(code)));
    }
    let mut buf = Vec::new();
    resp.into_body().into_reader().read_to_end(&mut buf)?;
    Ok(buf)
}

/// `_cached_download` (`sidecar_dsp.py:114-124`): fetch a repo-relative file from
/// raw.githubusercontent, cached by path — the exact same cache-key scheme (`/`/`\`
/// folded to `__`) so it reads and writes the same on-disk cache files the sidecar's
/// own `_cached_download` does.
pub(crate) fn cached_download(rel_path: &str) -> Result<Vec<u8>, CatalogError> {
    download(rel_path, false)
}

/// [`cached_download`], or with `refresh` a fresh download whatever the cache holds (a refresh of
/// the catalogue has to see files that changed upstream, not the copy cached the first time).
///
/// The cache is written beside the file and renamed into place, so an app killed mid-write
/// can't leave a truncated copy that every later fetch would trust; and a cache that can't be
/// written (a full disk, a name Windows won't take) costs only the caching, not the fetch.
pub(crate) fn download(rel_path: &str, refresh: bool) -> Result<Vec<u8>, CatalogError> {
    let safe = rel_path.replace(['/', '\\'], "__");
    let cache_path = cache_dir()?.join("files").join(&safe);
    if !refresh && let Ok(data) = std::fs::read(&cache_path) {
        return Ok(data);
    }
    let url = format!("{GH_RAW}/{}", urlencode_path(rel_path));
    let data = http_get_binary(&url)?;
    if let Err(e) = write_cache(&cache_path, &data) {
        eprintln!("[cageq-catalog] could not cache {rel_path}: {e}");
    }
    Ok(data)
}

fn write_cache(path: &std::path::Path, data: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    // A name of its own per write: two threads fetching the same file at once must not write into,
    // or rename away, each other's half-written copy.
    static WRITES: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    let n = WRITES.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(format!(".tmp-{}-{n}", std::process::id()));
    std::fs::write(&tmp, data)?;
    std::fs::rename(&tmp, path).inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })
}

/// `FrequencyResponse.read_csv`'s own decode fallback (`frequency_response.py:108-113`):
/// UTF-8 first, then windows-1252 on failure — a handful of older measurement files use
/// it (curly quotes, degree signs typed in a legacy codepage) rather than UTF-8.
pub(crate) fn decode_text(bytes: &[u8]) -> String {
    match std::str::from_utf8(bytes) {
        Ok(s) => s.to_string(),
        Err(_) => {
            let (text, _, _) = encoding_rs::WINDOWS_1252.decode(bytes);
            text.into_owned()
        }
    }
}

/// Fetch and parse a measurement or target CSV by its repo-relative path — as returned
/// by the sidecar's `list_headphones`/`list_targets` catalogue (e.g.
/// `"measurements/oratory1990/data/over-ear/Sennheiser HD 600.csv"` or
/// `"targets/Harman over-ear 2018.csv"`). See the module doc for the boundary: this
/// crate fetches a *known* path, it doesn't browse the catalogue to find one.
pub fn fetch_curve(rel_path: &str) -> Result<(Vec<f64>, Vec<f64>), CatalogError> {
    let bytes = cached_download(rel_path)?;
    let text = decode_text(&bytes);
    let (frequency, raw) = parse_csv(&text)?;
    Ok(sort_by_frequency(frequency, raw))
}

/// `FrequencyResponse.__init__` sorts every column by frequency (`_sort`,
/// `frequency_response.py`) before any interpolation runs; `parse_csv` itself doesn't
/// (that's this function's job, not the parser's), and `cageq_peq_solver::grid`'s
/// interpolation binary-searches assuming ascending order.
fn sort_by_frequency(frequency: Vec<f64>, raw: Vec<f64>) -> (Vec<f64>, Vec<f64>) {
    let mut pairs: Vec<(f64, f64)> = frequency.into_iter().zip(raw).collect();
    pairs.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap());
    pairs.into_iter().unzip()
}

#[cfg(test)]
mod http_tests {
    use super::*;
    use std::io::Write;

    /// Answers one request with `reply`, whole, and returns what `http_get_binary` makes of it.
    fn get(reply: &'static [u8]) -> Result<Vec<u8>, CatalogError> {
        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/file", server.local_addr().unwrap());
        let answer = std::thread::spawn(move || {
            let (mut conn, _) = server.accept().unwrap();
            let mut request = Vec::new();
            let mut buf = [0; 1024];
            while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                let n = conn.read(&mut buf).unwrap();
                request.extend_from_slice(&buf[..n]);
            }
            conn.write_all(reply).unwrap();
            String::from_utf8(request).unwrap().to_lowercase()
        });
        let result = http_get_binary(&url);
        // GitHub refuses requests without a user agent.
        assert!(answer.join().unwrap().contains("user-agent: cageq\r\n"));
        result
    }

    #[test]
    fn a_reply_is_its_body() {
        assert_eq!(get(b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello").unwrap(), b"hello");
    }

    #[test]
    fn a_rate_limit_is_told_from_other_errors() {
        let retry = |reply| match get(reply) {
            Err(CatalogError::RateLimited { retry_after, .. }) => retry_after,
            other => panic!("not a rate limit: {other:?}"),
        };
        assert_eq!(retry(b"HTTP/1.1 429 Too Many Requests\r\nRetry-After: 60\r\nContent-Length: 0\r\n\r\n").as_deref(), Some("60"));
        let used_up = b"HTTP/1.1 403 Forbidden\r\nX-RateLimit-Remaining: 0\r\nX-RateLimit-Reset: 1700000000\r\nContent-Length: 0\r\n\r\n";
        assert_eq!(retry(used_up).as_deref(), Some("1700000000"));

        for reply in [
            &b"HTTP/1.1 403 Forbidden\r\nX-RateLimit-Remaining: 12\r\nContent-Length: 0\r\n\r\n"[..],
            b"HTTP/1.1 404 Not Found\r\nContent-Length: 9\r\n\r\nnot found",
            b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\n\r\n",
        ] {
            assert!(matches!(get(reply), Err(CatalogError::Http { .. })));
        }
    }

    #[test]
    fn a_reply_cut_short_is_an_error() {
        assert!(get(b"HTTP/1.1 200 OK\r\nContent-Length: 50\r\n\r\nhello").is_err());
    }
}
