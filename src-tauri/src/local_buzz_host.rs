//! Local Buzz Host: install, start, inspect, pair, and stop a local `buzz-host`
//! daemon on this computer for the opt-in "Host on this computer" toggle in
//! Self-hosted Agents (`local.buzz-host`).
//!
//! Portable installs follow the exact layout of `buzz-host`'s `install.sh`:
//!   - `~/.local/share/buzz-host/runtime/<version>` with `runtime/current -> <version>`
//!   - `~/.local/bin/buzz-host -> ~/.local/share/buzz-host/runtime/current/bin/buzz-host`
//!
//! Externally deployed installs (`deploy.sh` from a source checkout into
//! `~/.local/lib/buzz-host`) are detected read-only and never overwritten,
//! restarted, or stopped. `deploy.sh` never removes a `.bundle-id` stamp left by
//! an earlier portable install, so the stamp alone proves nothing: an install is
//! Buzz-managed only while its server file is byte-identical to the one in the
//! installed bundle that the stamp names.
//!
//! Quitting Buzz Desktop intentionally leaves `buzz-host` running as an OS service
//! (`systemd --user` / `launchd`). Only turning "Host on this computer" off runs
//! `buzz-host down`.

use futures_util::StreamExt as _;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt as _, AsyncRead, AsyncWriteExt as _, BufReader};
use tokio::process::Command;

const DEFAULT_RELEASE_BASE_URL: &str =
    "https://github.com/ytheesh96/buzz-host/releases/latest/download";
const DEFAULT_GUEST_PORT: u16 = 8467;
const DEFAULT_TAILSCALE_PATH: &str = "/_buzz-host";
const MAX_LINE_LEN: usize = 2048;
const MAX_SHA256SUMS_BYTES: usize = 64 * 1024;
const MAX_BUNDLE_BYTES: u64 = 512 * 1024 * 1024;
const UP_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const DOWN_TIMEOUT: Duration = Duration::from_secs(60);
const QUICK_TIMEOUT: Duration = Duration::from_secs(20);
// `up --tailscale-serve` may wait on `tailscale status` (30 s), `tailscale serve`
// (60 s), and the restarted server's health check (30 s).
const SERVE_TIMEOUT: Duration = Duration::from_secs(3 * 60);
const HEALTH_TIMEOUT: Duration = Duration::from_secs(2);
const PROGRESS_THROTTLE: Duration = Duration::from_millis(120);

/// Serializes mutating local `buzz-host` lifecycle operations (`up`, `down`,
/// `restart`, `tailscale-serve`) so fast toggles never race.
#[derive(Clone, Default)]
pub struct LocalBuzzHost {
    op_lock: Arc<tokio::sync::Mutex<()>>,
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum InstallKind {
    None,
    Portable,
    External,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalDiscoveryStatus {
    pub enabled: bool,
    pub relays: Vec<String>,
    pub attested: bool,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalAgentSummary {
    pub pubkey: String,
    pub name: String,
    #[serde(default)]
    pub runtime: String,
    pub state: String,
    /// Stopped by hand, not along with buzz-host. Absent when it can't tell.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub left_stopped: Option<bool>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalHostStatus {
    pub supported: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unsupported_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    pub install_kind: InstallKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    /// Short git commit of a `deploy.sh` install, from its `.git-deploy` stamp.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_revision: Option<String>,
    pub running: bool,
    pub healthy: bool,
    pub guest_port: u16,
    pub loopback_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub public_guest_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub iroh_node_id: Option<String>,
    pub tailscale_available: bool,
    pub tailscale_serve_active: bool,
    pub has_up_token: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub discovery: Option<LocalDiscoveryStatus>,
    pub agents: Vec<LocalAgentSummary>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum LocalHostProgress {
    Step {
        step: &'static str,
    },
    Download {
        #[serde(rename = "downloadedBytes")]
        downloaded_bytes: u64,
        #[serde(rename = "totalBytes", skip_serializing_if = "Option::is_none")]
        total_bytes: Option<u64>,
    },
    Log {
        line: String,
    },
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalHostUpResult {
    pub install_kind: InstallKind,
    pub installed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    pub url: String,
    pub loopback_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pubkey: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<String>,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalHostDownResult {
    pub install_kind: InstallKind,
    pub stopped: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalHostPairResult {
    pub url: String,
    pub pairing_url: String,
    pub deep_link: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub iroh_node_id: Option<String>,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
struct CliUpResult {
    version: String,
    url: String,
    token: String,
    #[serde(default)]
    pubkey: Option<String>,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
struct CliStatusOutput {
    #[serde(default)]
    version: Option<String>,
    server: CliServerStatus,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    iroh: Option<CliIrohStatus>,
    #[serde(default)]
    discovery: Option<CliDiscoveryStatus>,
    #[serde(default)]
    agents: Vec<CliAgentEntry>,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
struct CliServerStatus {
    state: String,
    #[serde(default)]
    listeners: Vec<CliListenerStatus>,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
struct CliListenerStatus {
    role: String,
    port: u16,
    healthy: bool,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
struct CliIrohStatus {
    node_id: String,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
struct CliDiscoveryStatus {
    enabled: bool,
    #[serde(default)]
    relays: Vec<String>,
    #[serde(default)]
    owner: Option<CliDiscoveryOwner>,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
struct CliDiscoveryOwner {
    attested: bool,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
struct CliAgentEntry {
    pubkey: String,
    name: String,
    #[serde(default)]
    runtime: Option<String>,
    state: String,
    #[serde(default)]
    left_stopped: Option<bool>,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
struct CliPairOutput {
    url: String,
    pairing_url: String,
    deep_link: String,
    #[serde(default)]
    iroh: Option<CliIrohStatus>,
}

#[derive(Deserialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
struct LocalConfigFile {
    #[serde(default)]
    guest_port: Option<u16>,
    #[serde(default)]
    public_guest_url: Option<String>,
    #[serde(default)]
    discovery: Option<bool>,
    #[serde(default)]
    owner_pubkey: Option<String>,
    #[serde(default)]
    owner_auth: Option<Vec<String>>,
    #[serde(default)]
    discovery_relays: Option<Vec<String>>,
}

#[derive(Deserialize, Debug)]
struct UpTokenFile {
    token: String,
}

fn host_target_for(os: &str, arch: &str) -> Result<&'static str, String> {
    match (os, arch) {
        ("linux", "x86_64") => Ok("linux-x64"),
        ("linux", "aarch64") => Ok("linux-arm64"),
        ("macos", "aarch64") => Ok("darwin-arm64"),
        _ => Err(format!(
            "Local Buzz Host supports Linux (x64, arm64) and Apple Silicon macOS (this computer is {os} {arch})."
        )),
    }
}

fn current_target() -> Result<&'static str, String> {
    host_target_for(std::env::consts::OS, std::env::consts::ARCH)
}

fn release_base_url() -> String {
    std::env::var("BUZZ_HOST_RELEASE_BASE_URL")
        .ok()
        .map(|value| value.trim().trim_end_matches('/').to_owned())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| DEFAULT_RELEASE_BASE_URL.to_owned())
}

fn local_paths(home: &Path) -> HostPaths {
    HostPaths {
        bin_dir: home.join(".local/bin"),
        cli_bin: home.join(".local/bin/buzz-host"),
        runtime_dir: home.join(".local/share/buzz-host/runtime"),
        lib_server: home.join(".local/lib/buzz-host/buzz-host.mjs"),
        bundle_stamp: home.join(".local/lib/buzz-host/.bundle-id"),
        config_file: home.join(".config/buzz-host/config.json"),
        up_token_file: home.join(".config/buzz-host/up-token.json"),
        machine_id_file: home.join(".local/share/buzz-host/machine-id"),
    }
}

struct HostPaths {
    bin_dir: PathBuf,
    cli_bin: PathBuf,
    runtime_dir: PathBuf,
    lib_server: PathBuf,
    bundle_stamp: PathBuf,
    config_file: PathBuf,
    up_token_file: PathBuf,
    machine_id_file: PathBuf,
}

#[cfg(unix)]
fn is_executable_file(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt as _;
    std::fs::metadata(path)
        .map(|meta| meta.is_file() && (meta.permissions().mode() & 0o111) != 0)
        .unwrap_or(false)
}

#[cfg(not(unix))]
fn is_executable_file(path: &Path) -> bool {
    path.is_file()
}

/// The first executable `program` on `effective_path`. (`host_command::resolve_program`
/// only searches PATH on macOS, where GUI apps lack the login shell's PATH.)
fn find_on_path(program: &str, effective_path: &OsStr) -> Option<PathBuf> {
    std::env::split_paths(effective_path)
        .map(|dir| dir.join(program))
        .find(|path| path.is_absolute() && is_executable_file(path))
}

fn resolve_portable_cli(paths: &HostPaths, effective_path: &OsStr) -> Option<PathBuf> {
    if is_executable_file(&paths.cli_bin) {
        return Some(paths.cli_bin.clone());
    }
    find_on_path("buzz-host", effective_path)
}

/// True when every server file `deploy.sh` copies into `lib_dir` (the top-level
/// `*.mjs` modules and `agent-run`, tests excluded) is byte-identical to the
/// bundle's own. A source `deploy.sh` run can replace any of them while leaving
/// `buzz-host.mjs` untouched, so the whole payload is compared.
fn lib_payload_matches_bundle(lib_dir: &Path, bundle_server: &Path) -> bool {
    let Ok(entries) = std::fs::read_dir(bundle_server) else {
        return false;
    };
    let mut compared_server = false;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        let is_payload =
            name == "agent-run" || (name.ends_with(".mjs") && !name.ends_with(".test.mjs"));
        if !is_payload || !entry.file_type().is_ok_and(|kind| kind.is_file()) {
            continue;
        }
        let deployed = lib_dir.join(name);
        if name == "buzz-host.mjs" {
            compared_server = true;
        } else if !deployed.exists() {
            continue;
        }
        match (std::fs::read(&deployed), std::fs::read(entry.path())) {
            (Ok(deployed), Ok(bundled)) if deployed == bundled => {}
            _ => return false,
        }
    }
    compared_server
}

/// True when `~/.local/lib/buzz-host` is what `buzz-host up` deployed from a
/// bundle in `runtime_dir`: the `.bundle-id` stamp names an installed bundle and
/// the deployed server files are byte-identical to that bundle's own. A source
/// `deploy.sh` run replaces server files and leaves any older stamp behind, so
/// it fails the byte comparison. The previous bundle is kept on upgrade, so an
/// upgrade whose `up` failed still matches.
fn lib_matches_installed_bundle(paths: &HostPaths) -> bool {
    let Some(stamp) = read_trimmed_file(&paths.bundle_stamp) else {
        return false;
    };
    let Some(lib_dir) = paths.lib_server.parent() else {
        return false;
    };
    let Ok(entries) = std::fs::read_dir(&paths.runtime_dir) else {
        return false;
    };
    entries.flatten().any(|entry| {
        let dir = entry.path();
        std::fs::symlink_metadata(&dir)
            .map(|meta| meta.is_dir())
            .unwrap_or(false)
            && read_trimmed_file(&dir.join("BUNDLE_ID")).as_deref() == Some(stamp.as_str())
            && lib_payload_matches_bundle(lib_dir, &dir.join("server"))
    })
}

/// `buzz-host up` deploys a bundle into `~/.local/lib/buzz-host` and stamps it
/// with `.bundle-id`; `deploy.sh` from a source checkout installs the same
/// directory. Anything that is not provably a Buzz-managed bundle deploy is
/// external, even when some `buzz-host` CLI is on PATH: running that CLI's `up`
/// would redeploy over it.
fn detect_install(paths: &HostPaths, effective_path: &OsStr) -> (InstallKind, Option<PathBuf>) {
    let lib_installed = paths.lib_server.is_file();
    if lib_installed && !lib_matches_installed_bundle(paths) {
        return (InstallKind::External, None);
    }
    match resolve_portable_cli(paths, effective_path) {
        Some(cli) => (InstallKind::Portable, Some(cli)),
        None if lib_installed => (InstallKind::External, None),
        None => (InstallKind::None, None),
    }
}

fn read_config(path: &Path) -> LocalConfigFile {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<LocalConfigFile>(&raw).ok())
        .unwrap_or_default()
}

fn read_up_token(path: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(path).ok()?;
    let parsed = serde_json::from_str::<UpTokenFile>(&raw).ok()?;
    let token = parsed.token.trim();
    if token.starts_with("bha_")
        && token.len() <= 256
        && token.bytes().all(|b| b.is_ascii_graphic())
    {
        Some(token.to_owned())
    } else {
        None
    }
}

fn read_trimmed_file(path: &Path) -> Option<String> {
    std::fs::read_to_string(path)
        .ok()
        .map(|text| text.trim().to_owned())
        .filter(|text| !text.is_empty())
}

/// The short commit from a `deploy.sh` stamp (`git <sha>`), if it is one.
fn parse_git_deploy_stamp(raw: &str) -> Option<String> {
    let sha = raw.trim().strip_prefix("git ")?.trim();
    (sha.len() >= 7 && sha.bytes().all(|b| b.is_ascii_hexdigit()))
        .then(|| sha[..7].to_ascii_lowercase())
}

fn runtime_iroh_node_id() -> Option<String> {
    let dir = std::env::var_os("XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .or_else(|| {
            #[cfg(unix)]
            {
                let uid = nix::unistd::Uid::current().as_raw();
                if cfg!(target_os = "macos") {
                    Some(PathBuf::from(format!("/tmp/bh-{uid}")))
                } else {
                    Some(PathBuf::from(format!("/run/user/{uid}")))
                }
            }
            #[cfg(not(unix))]
            {
                None
            }
        })?;
    let raw = std::fs::read_to_string(dir.join("buzz-host/iroh-addr.json")).ok()?;
    let value: serde_json::Value = serde_json::from_str(&raw).ok()?;
    value
        .get("nodeId")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn is_tailscale_serve_url(url: &str) -> bool {
    url.starts_with("wss://") && url.contains(".ts.net")
}

fn base_command(program: &Path) -> Command {
    let mut command = Command::new(program);
    command
        .envs(
            crate::host_command::login_shell_environment()
                .iter()
                .cloned(),
        )
        .env("PATH", crate::host_command::effective_path())
        .kill_on_drop(true);
    command
}

async fn forward_lines(reader: impl AsyncRead + Unpin, on_line: &(dyn Fn(String) + Sync)) {
    let mut lines = BufReader::new(reader).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let line: String = line.chars().take(MAX_LINE_LEN).collect();
        if !line.trim().is_empty() {
            on_line(line);
        }
    }
}

struct CmdOutput {
    code: Option<i32>,
    stdout: String,
    last_stderr: String,
}

async fn run_command_streamed(
    mut command: Command,
    on_log: &(dyn Fn(String) + Sync),
) -> Result<CmdOutput, String> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command
        .spawn()
        .map_err(|error| format!("Could not start command: {error}"))?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let last_stderr = Mutex::new(String::new());
    let log = |line: String| {
        *last_stderr.lock().unwrap() = line.clone();
        on_log(line);
    };
    let read_out = async {
        let mut out = String::new();
        if let Some(stdout) = stdout {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if out.len() < 128 * 1024 {
                    out.push_str(&line);
                    out.push('\n');
                }
            }
        }
        out
    };
    let read_err = async {
        if let Some(stderr) = stderr {
            forward_lines(stderr, &log).await;
        }
    };
    let (out, ()) = tokio::join!(read_out, read_err);
    let status = child
        .wait()
        .await
        .map_err(|error| format!("Command failed: {error}"))?;
    Ok(CmdOutput {
        code: status.code(),
        stdout: out,
        last_stderr: last_stderr.into_inner().unwrap(),
    })
}

fn parse_up_output(stdout: &str) -> Result<CliUpResult, String> {
    let up = stdout
        .lines()
        .rev()
        .find_map(|line| serde_json::from_str::<CliUpResult>(line.trim()).ok())
        .ok_or("buzz-host up did not print its connection details.")?;
    let url_ok = (up.url.starts_with("ws://") || up.url.starts_with("wss://"))
        && up.url.len() <= 2048
        && !up.url.chars().any(|c| c.is_whitespace() || c.is_control());
    let token_ok = up.token.starts_with("bha_")
        && up.token.len() <= 256
        && up.token.bytes().all(|b| b.is_ascii_graphic());
    if !url_ok || !token_ok {
        return Err("buzz-host up printed an invalid URL or token.".into());
    }
    Ok(up)
}

fn parse_last_json<T: serde::de::DeserializeOwned>(stdout: &str) -> Option<T> {
    let trimmed = stdout.trim();
    if let Ok(parsed) = serde_json::from_str::<T>(trimmed) {
        return Some(parsed);
    }
    trimmed
        .lines()
        .rev()
        .find_map(|line| serde_json::from_str::<T>(line.trim()).ok())
}

fn is_lower_hex_64(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Parses a `SHA256SUMS` or `<asset>.sha256` file for `asset`, returning the
/// lowercase 64-char hex digest.
fn parse_sha256sums(text: &str, asset: &str) -> Result<String, String> {
    let mut single_hash: Option<String> = None;
    let mut non_empty_lines = 0usize;
    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        non_empty_lines += 1;
        let mut parts = line.split_whitespace();
        let Some(hex_raw) = parts.next() else {
            continue;
        };
        let hex = hex_raw.to_ascii_lowercase();
        if !is_lower_hex_64(&hex) {
            continue;
        }
        if let Some(file_raw) = parts.next() {
            let file = file_raw.trim_start_matches('*');
            let base = Path::new(file)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(file);
            if file == asset || base == asset {
                return Ok(hex);
            }
        } else {
            single_hash = Some(hex);
        }
    }
    if non_empty_lines == 1 {
        if let Some(hex) = single_hash {
            return Ok(hex);
        }
    }
    Err(format!("SHA256SUMS has no checksum for {asset}."))
}

fn sha256_file(path: &Path) -> Result<String, String> {
    use std::io::Read as _;
    let mut file = std::fs::File::open(path)
        .map_err(|error| format!("Could not read {}: {error}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|error| format!("Could not hash {}: {error}", path.display()))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex_lower(&hasher.finalize()))
}

fn hex_lower(bytes: &[u8]) -> String {
    const TABLE: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(TABLE[(b >> 4) as usize] as char);
        out.push(TABLE[(b & 0x0f) as usize] as char);
    }
    out
}

fn local_release_bundle(dir: &Path, target: &str) -> Result<(PathBuf, String), String> {
    let asset = format!("buzz-host-{target}.tar.gz");
    let bundle = dir.join(&asset);
    if !bundle.is_file() {
        return Err(format!("{} has no {asset}.", dir.display()));
    }
    let checksum_file = [dir.join(format!("{asset}.sha256")), dir.join("SHA256SUMS")]
        .into_iter()
        .find(|path| path.is_file())
        .ok_or_else(|| format!("{} has no SHA256SUMS or {asset}.sha256.", dir.display()))?;
    let checksum_text = std::fs::read_to_string(&checksum_file)
        .map_err(|error| format!("Could not read {}: {error}", checksum_file.display()))?;
    let expected = parse_sha256sums(&checksum_text, &asset)?;
    Ok((bundle, expected))
}

async fn download_bundle(
    base_url: &str,
    target: &str,
    work_dir: &Path,
    progress: &(dyn Fn(LocalHostProgress) + Sync),
) -> Result<(PathBuf, String), String> {
    let asset = format!("buzz-host-{target}.tar.gz");
    let client = reqwest::Client::builder()
        .user_agent("BuzzDesktop")
        .connect_timeout(Duration::from_secs(20))
        .build()
        .map_err(|error| format!("Could not initialize HTTP client: {error}"))?;

    let sums_url = format!("{base_url}/SHA256SUMS");
    let sums_resp = client
        .get(&sums_url)
        .send()
        .await
        .map_err(|error| format!("Could not download buzz-host checksums: {error}"))?;
    if sums_resp.status() == reqwest::StatusCode::NOT_FOUND {
        return Err(
            "No published buzz-host release is available to download yet. Publish a buzz-host release or choose a local release folder below."
                .into(),
        );
    }
    if !sums_resp.status().is_success() {
        return Err(format!(
            "Could not download buzz-host checksums (HTTP {}).",
            sums_resp.status().as_u16()
        ));
    }
    let mut sums_bytes: Vec<u8> = Vec::new();
    let mut sums_stream = sums_resp.bytes_stream();
    while let Some(chunk) = sums_stream.next().await {
        let chunk = chunk.map_err(|error| format!("Could not read SHA256SUMS: {error}"))?;
        if sums_bytes.len() + chunk.len() > MAX_SHA256SUMS_BYTES {
            return Err("SHA256SUMS is unexpectedly large.".into());
        }
        sums_bytes.extend_from_slice(&chunk);
    }
    let sums_text = String::from_utf8(sums_bytes).map_err(|_| "SHA256SUMS is not UTF-8.")?;
    let expected_sha = parse_sha256sums(&sums_text, &asset)?;

    let asset_url = format!("{base_url}/{asset}");
    let resp = client
        .get(&asset_url)
        .send()
        .await
        .map_err(|error| format!("Could not download {asset}: {error}"))?;
    if !resp.status().is_success() {
        return Err(format!(
            "Could not download {asset} (HTTP {}).",
            resp.status().as_u16()
        ));
    }
    let total_bytes = resp.content_length();
    if let Some(total) = total_bytes {
        if total > MAX_BUNDLE_BYTES {
            return Err(format!("{asset} exceeds the maximum allowed bundle size."));
        }
    }

    let tarball_path = work_dir.join(&asset);
    let mut file = tokio::fs::File::create(&tarball_path)
        .await
        .map_err(|error| format!("Could not create download file: {error}"))?;
    let mut hasher = Sha256::new();
    let mut downloaded: u64 = 0;
    let mut last_emit = Instant::now() - PROGRESS_THROTTLE;
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|error| format!("Download interrupted: {error}"))?;
        downloaded = downloaded.saturating_add(chunk.len() as u64);
        if downloaded > MAX_BUNDLE_BYTES {
            return Err(format!("{asset} exceeds the maximum allowed bundle size."));
        }
        hasher.update(&chunk);
        file.write_all(&chunk)
            .await
            .map_err(|error| format!("Could not write download file: {error}"))?;
        if last_emit.elapsed() >= PROGRESS_THROTTLE {
            last_emit = Instant::now();
            progress(LocalHostProgress::Download {
                downloaded_bytes: downloaded,
                total_bytes,
            });
        }
    }
    file.flush()
        .await
        .map_err(|error| format!("Could not flush download file: {error}"))?;
    progress(LocalHostProgress::Download {
        downloaded_bytes: downloaded,
        total_bytes,
    });

    let actual_sha = hex_lower(&hasher.finalize());
    if actual_sha != expected_sha {
        return Err(format!(
            "Checksum mismatch for {asset}: expected {expected_sha}, got {actual_sha}."
        ));
    }
    Ok((tarball_path, expected_sha))
}

fn validate_bundle_version(version: &str) -> Result<(), String> {
    // `current` is the runtime directory's active-version symlink.
    if version.is_empty()
        || version.len() > 128
        || version == "current"
        || version.starts_with('.')
        || version.contains('/')
        || version.contains('\\')
        || version.contains("..")
        || version.chars().any(char::is_control)
    {
        return Err(format!("Invalid bundle version '{version}'."));
    }
    Ok(())
}

#[cfg(unix)]
fn replace_symlink(target: &Path, link: &Path) -> Result<(), String> {
    use std::os::unix::fs::symlink;
    let parent = link
        .parent()
        .ok_or_else(|| format!("Invalid symlink path {}", link.display()))?;
    std::fs::create_dir_all(parent)
        .map_err(|error| format!("Could not create {}: {error}", parent.display()))?;
    let tmp = parent.join(format!(
        ".{}.{}.tmp",
        link.file_name().and_then(|n| n.to_str()).unwrap_or("link"),
        uuid::Uuid::new_v4().simple()
    ));
    symlink(target, &tmp)
        .map_err(|error| format!("Could not create symlink {}: {error}", tmp.display()))?;
    if let Err(error) = std::fs::rename(&tmp, link) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!(
            "Could not update symlink {}: {error}",
            link.display()
        ));
    }
    Ok(())
}

#[cfg(not(unix))]
fn replace_symlink(_target: &Path, _link: &Path) -> Result<(), String> {
    Err("Local Buzz Host is only supported on Linux and macOS.".into())
}

/// Rejects archive member names that are absolute or climb out with `..`. GNU
/// tar and bsdtar each strip or refuse these by default, but not identically, so
/// the bundle is checked before anything is extracted.
fn validate_archive_member_names(listing: &str) -> Result<(), String> {
    for name in listing.lines() {
        let path = Path::new(name);
        if path.is_absolute()
            || name.starts_with('/')
            || path
                .components()
                .any(|part| matches!(part, std::path::Component::ParentDir))
        {
            return Err(format!(
                "Unsafe path in buzz-host bundle: {}",
                name.chars().take(200).collect::<String>()
            ));
        }
    }
    Ok(())
}

/// True when the symlink at `link` (inside `root`) points outside `root`. The
/// check is lexical: an absolute target, or enough `..` to leave `root`.
fn symlink_escapes(root: &Path, link: &Path) -> Result<bool, String> {
    let target = std::fs::read_link(link)
        .map_err(|error| format!("Could not read link {}: {error}", link.display()))?;
    if target.is_absolute() {
        return Ok(true);
    }
    let parent = link.parent().unwrap_or(root);
    let mut depth = parent
        .strip_prefix(root)
        .map(|rel| rel.components().count() as i64)
        .unwrap_or(0);
    for part in target.components() {
        match part {
            std::path::Component::Normal(_) => depth += 1,
            std::path::Component::ParentDir => {
                depth -= 1;
                if depth < 0 {
                    return Ok(true);
                }
            }
            std::path::Component::CurDir => {}
            _ => return Ok(true),
        }
    }
    Ok(false)
}

/// Rejects an extracted bundle containing a symlink that leaves `root`
/// (legitimate bundles only link inside themselves, e.g. Node's `bin/npm`).
fn validate_extracted_tree(root: &Path) -> Result<(), String> {
    let mut pending = vec![root.to_path_buf()];
    while let Some(dir) = pending.pop() {
        let entries = std::fs::read_dir(&dir)
            .map_err(|error| format!("Could not inspect {}: {error}", dir.display()))?;
        for entry in entries {
            let entry =
                entry.map_err(|error| format!("Could not inspect bundle entry: {error}"))?;
            let path = entry.path();
            let file_type = entry
                .file_type()
                .map_err(|error| format!("Could not inspect {}: {error}", path.display()))?;
            if file_type.is_symlink() {
                if symlink_escapes(root, &path)? {
                    return Err(format!(
                        "Unsafe symlink in buzz-host bundle: {}",
                        path.strip_prefix(root).unwrap_or(&path).display()
                    ));
                }
            } else if file_type.is_dir() {
                pending.push(path);
            }
        }
    }
    Ok(())
}

/// Verifies `tarball` against `expected_sha`, unpacks it into
/// `runtime_dir/<version>`, atomically updates `runtime_dir/current` and
/// `bin_dir/buzz-host`, and prunes versions older than current & previous.
async fn install_verified_bundle(
    tarball: &Path,
    expected_sha: &str,
    target: &str,
    runtime_dir: &Path,
    bin_dir: &Path,
    on_log: &(dyn Fn(String) + Sync),
) -> Result<(PathBuf, String), String> {
    let actual_sha = sha256_file(tarball)?;
    if actual_sha != expected_sha {
        return Err(format!(
            "Checksum mismatch for {}: expected {expected_sha}, got {actual_sha}.",
            tarball
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("bundle")
        ));
    }
    on_log(format!("checksum ok ({actual_sha})"));

    std::fs::create_dir_all(runtime_dir)
        .map_err(|error| format!("Could not create {}: {error}", runtime_dir.display()))?;
    let work = tempfile::Builder::new()
        .prefix(".install.")
        .tempdir_in(runtime_dir)
        .map_err(|error| format!("Could not create staging directory: {error}"))?;
    let extract_dir = work.path().join("x");
    std::fs::create_dir(&extract_dir)
        .map_err(|error| format!("Could not create extract directory: {error}"))?;

    let mut list_cmd = base_command(Path::new("tar"));
    list_cmd.arg("-tzf").arg(tarball).stdin(Stdio::null());
    let listing = list_cmd
        .output()
        .await
        .map_err(|error| format!("Could not list buzz-host bundle: {error}"))?;
    if !listing.status.success() {
        return Err("Could not read the buzz-host bundle.".into());
    }
    validate_archive_member_names(&String::from_utf8_lossy(&listing.stdout))?;

    let mut tar_cmd = Command::new("tar");
    tar_cmd
        .arg("-xzf")
        .arg(tarball)
        .arg("-C")
        .arg(&extract_dir)
        .kill_on_drop(true);
    let tar_out = run_command_streamed(tar_cmd, on_log).await?;
    if tar_out.code != Some(0) {
        return Err(if tar_out.last_stderr.is_empty() {
            "Could not extract buzz-host bundle.".into()
        } else {
            format!(
                "Could not extract buzz-host bundle: {}",
                tar_out.last_stderr
            )
        });
    }

    validate_extracted_tree(&extract_dir)?;

    let mut top_dirs = Vec::new();
    for entry in std::fs::read_dir(&extract_dir)
        .map_err(|error| format!("Could not read extracted bundle: {error}"))?
    {
        let entry = entry.map_err(|error| format!("Could not inspect extracted entry: {error}"))?;
        if entry.path().is_dir() {
            top_dirs.push(entry.path());
        }
    }
    if top_dirs.len() != 1 {
        return Err(
            "Unexpected buzz-host bundle layout (expected one top-level directory).".into(),
        );
    }
    let src = top_dirs.remove(0);
    validate_extracted_tree(&src)?;

    let bundle_target = read_trimmed_file(&src.join("TARGET")).unwrap_or_default();
    if bundle_target != target {
        return Err(format!(
            "Bundle is for '{bundle_target}', but this computer is '{target}'."
        ));
    }
    let version = read_trimmed_file(&src.join("VERSION"))
        .ok_or("Invalid buzz-host bundle: missing VERSION.")?;
    validate_bundle_version(&version)?;
    if !is_executable_file(&src.join("bin/buzz-host")) {
        return Err("Invalid buzz-host bundle: missing executable bin/buzz-host.".into());
    }

    let dest = runtime_dir.join(&version);
    let src_bundle_id = read_trimmed_file(&src.join("BUNDLE_ID"));
    let dst_bundle_id = read_trimmed_file(&dest.join("BUNDLE_ID"));
    if dest.is_dir() && src_bundle_id.is_some() && src_bundle_id == dst_bundle_id {
        on_log(format!("buzz-host {version} is already installed"));
    } else {
        if dest.exists() {
            let old = work.path().join("old");
            std::fs::rename(&dest, &old).map_err(|error| {
                format!(
                    "Could not replace existing buzz-host {version} at {}: {error}",
                    dest.display()
                )
            })?;
        }
        std::fs::rename(&src, &dest).map_err(|error| {
            format!(
                "Could not move buzz-host {version} into {}: {error}",
                dest.display()
            )
        })?;
        on_log(format!("installed buzz-host {version}"));
    }

    let current_link = runtime_dir.join("current");
    let previous = std::fs::read_link(&current_link)
        .ok()
        .and_then(|p| p.file_name().and_then(|n| n.to_str()).map(str::to_owned));
    replace_symlink(Path::new(&version), &current_link)?;

    // Keep the new version and the one it replaced; prune older versions.
    if let Ok(entries) = std::fs::read_dir(runtime_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = std::fs::symlink_metadata(&path) else {
                continue;
            };
            if !meta.is_dir() || meta.file_type().is_symlink() {
                continue;
            }
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if name.starts_with('.') || name == version || previous.as_deref() == Some(name) {
                continue;
            }
            let _ = std::fs::remove_dir_all(&path);
        }
    }

    let cli_link = bin_dir.join("buzz-host");
    replace_symlink(&current_link.join("bin/buzz-host"), &cli_link)?;
    Ok((cli_link, version))
}

async fn probe_health(port: u16) -> bool {
    let Ok(client) = reqwest::Client::builder().timeout(HEALTH_TIMEOUT).build() else {
        return false;
    };
    client
        .get(format!("http://127.0.0.1:{port}/health"))
        .send()
        .await
        .map(|resp| resp.status().is_success())
        .unwrap_or(false)
}

async fn collect_status() -> Result<LocalHostStatus, String> {
    crate::host_command::load_login_shell_environment().await;
    let effective_path = crate::host_command::effective_path();
    let home = dirs::home_dir().ok_or("Could not locate home directory.")?;
    let paths = local_paths(&home);

    let target_res = current_target();
    let (supported, target, unsupported_reason) = match target_res {
        Ok(t) => (true, Some(t.to_owned()), None),
        Err(reason) => (false, None, Some(reason)),
    };

    let (install_kind, cli) = detect_install(&paths, &effective_path);
    let config = read_config(&paths.config_file);
    let mut guest_port = config
        .guest_port
        .filter(|&p| p > 0)
        .unwrap_or(DEFAULT_GUEST_PORT);
    let public_guest_url = config
        .public_guest_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let machine_id = read_trimmed_file(&paths.machine_id_file);
    let has_up_token = read_up_token(&paths.up_token_file).is_some();
    let tailscale_available = find_on_path("tailscale", &effective_path).is_some();

    // A deploy.sh install never runs the portable runtime, so its VERSION
    // (left over from an older portable install) would be stale.
    let mut version = (install_kind != InstallKind::External)
        .then(|| read_trimmed_file(&paths.runtime_dir.join("current/VERSION")))
        .flatten();
    let source_revision = (install_kind == InstallKind::External)
        .then(|| paths.lib_server.parent().map(|dir| dir.join(".git-deploy")))
        .flatten()
        .and_then(|stamp| std::fs::read_to_string(stamp).ok())
        .and_then(|raw| parse_git_deploy_stamp(&raw));
    let mut running = false;
    let mut healthy = false;
    let mut url = public_guest_url.clone();
    let mut iroh_node_id = runtime_iroh_node_id();
    let mut discovery = None;
    let mut agents = Vec::new();

    match install_kind {
        InstallKind::Portable => {
            if let Some(cli_path) = cli {
                let mut cmd = base_command(&cli_path);
                cmd.args(["status", "--json"]);
                let noop = |_: String| {};
                if let Ok(Ok(out)) =
                    tokio::time::timeout(QUICK_TIMEOUT, run_command_streamed(cmd, &noop)).await
                {
                    if matches!(out.code, Some(0) | Some(3)) {
                        if let Some(parsed) = parse_last_json::<CliStatusOutput>(&out.stdout) {
                            if let Some(v) = parsed.version.filter(|s| !s.is_empty()) {
                                version = Some(v);
                            }
                            running = parsed.server.state == "active";
                            if let Some(token_listener) = parsed
                                .server
                                .listeners
                                .iter()
                                .find(|listener| listener.role == "token")
                            {
                                if token_listener.port > 0 {
                                    guest_port = token_listener.port;
                                }
                                healthy = token_listener.healthy;
                            }
                            if let Some(u) = parsed.url.filter(|s| !s.is_empty()) {
                                url = Some(u);
                            }
                            if let Some(iroh) = parsed.iroh {
                                iroh_node_id = Some(iroh.node_id);
                            }
                            if let Some(d) = parsed.discovery {
                                discovery = Some(LocalDiscoveryStatus {
                                    enabled: d.enabled,
                                    relays: d.relays,
                                    attested: d.owner.map(|o| o.attested).unwrap_or(false),
                                });
                            }
                            agents = parsed
                                .agents
                                .into_iter()
                                .map(|a| LocalAgentSummary {
                                    pubkey: a.pubkey,
                                    name: a.name,
                                    runtime: a.runtime.unwrap_or_default(),
                                    state: a.state,
                                    left_stopped: a.left_stopped,
                                })
                                .collect();
                        }
                    }
                }
            }
        }
        InstallKind::External => {
            healthy = probe_health(guest_port).await;
            running = healthy;
            let attested = match (&config.owner_pubkey, &config.owner_auth) {
                (Some(owner), Some(auth)) => auth.get(1).map(String::as_str) == Some(owner),
                _ => false,
            };
            discovery = Some(LocalDiscoveryStatus {
                enabled: config.discovery != Some(false),
                relays: config.discovery_relays.unwrap_or_default(),
                attested,
            });
        }
        InstallKind::None => {}
    }

    let loopback_url = format!("ws://127.0.0.1:{guest_port}");
    let effective_url =
        url.or_else(|| (install_kind != InstallKind::None).then(|| loopback_url.clone()));
    let tailscale_serve_active = public_guest_url
        .as_deref()
        .is_some_and(is_tailscale_serve_url);

    Ok(LocalHostStatus {
        supported,
        unsupported_reason,
        target,
        install_kind,
        version,
        source_revision,
        running,
        healthy,
        guest_port,
        loopback_url,
        url: effective_url,
        public_guest_url,
        machine_id,
        iroh_node_id,
        tailscale_available,
        tailscale_serve_active,
        has_up_token,
        discovery,
        agents,
    })
}

async fn run_cli_up(
    cli: &Path,
    tailscale_serve: bool,
    on_log: &(dyn Fn(String) + Sync),
) -> Result<CliUpResult, String> {
    let mut cmd = base_command(cli);
    cmd.arg("up").arg("--json");
    if tailscale_serve {
        cmd.arg("--tailscale-serve");
    }
    let out = run_command_streamed(cmd, on_log).await?;
    if out.code != Some(0) {
        return Err(if out.last_stderr.is_empty() {
            format!("buzz-host up exited with status {:?}.", out.code)
        } else {
            out.last_stderr
        });
    }
    parse_up_output(&out.stdout)
}

async fn stop_if_portable() -> Result<LocalHostDownResult, String> {
    crate::host_command::load_login_shell_environment().await;
    let effective_path = crate::host_command::effective_path();
    let home = dirs::home_dir().ok_or("Could not locate home directory.")?;
    let paths = local_paths(&home);
    let (install_kind, cli) = detect_install(&paths, &effective_path);
    match (install_kind, cli) {
        (InstallKind::Portable, Some(cli_path)) => {
            let mut cmd = base_command(&cli_path);
            cmd.args(["down", "--json"]);
            let noop = |_: String| {};
            let out = tokio::time::timeout(DOWN_TIMEOUT, run_command_streamed(cmd, &noop))
                .await
                .map_err(|_| "Stopping buzz-host timed out.".to_owned())??;
            if out.code != Some(0) {
                return Err(if out.last_stderr.is_empty() {
                    "Could not stop buzz-host.".into()
                } else {
                    out.last_stderr
                });
            }
            Ok(LocalHostDownResult {
                install_kind: InstallKind::Portable,
                stopped: true,
                note: None,
            })
        }
        (InstallKind::External, _) => Ok(LocalHostDownResult {
            install_kind: InstallKind::External,
            stopped: false,
            note: Some(
                "This buzz-host was deployed outside Buzz (deploy.sh), so Buzz left it running."
                    .into(),
            ),
        }),
        _ => Ok(LocalHostDownResult {
            install_kind: InstallKind::None,
            stopped: false,
            note: None,
        }),
    }
}

fn clear_public_guest_url(config_path: &Path) -> Result<(), String> {
    let raw = match std::fs::read_to_string(config_path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => {
            return Err(format!("Could not read {}: {error}", config_path.display()));
        }
    };
    let mut value: serde_json::Value = serde_json::from_str(&raw)
        .map_err(|error| format!("Could not parse {}: {error}", config_path.display()))?;
    let Some(obj) = value.as_object_mut() else {
        return Err("buzz-host config.json is not a JSON object.".into());
    };
    if obj
        .get("publicGuestUrl")
        .and_then(serde_json::Value::as_str)
        == Some("")
    {
        return Ok(());
    }
    obj.insert(
        "publicGuestUrl".to_owned(),
        serde_json::Value::String(String::new()),
    );
    let serialized = format!(
        "{}\n",
        serde_json::to_string_pretty(&value)
            .map_err(|error| format!("Could not encode config.json: {error}"))?
    );
    let parent = config_path.parent().ok_or("Invalid config.json path.")?;
    let tmp = parent.join(format!(".config.{}.tmp", uuid::Uuid::new_v4().simple()));
    std::fs::write(&tmp, serialized)
        .map_err(|error| format!("Could not write temporary config: {error}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&tmp, config_path)
        .map_err(|error| format!("Could not save {}: {error}", config_path.display()))?;
    Ok(())
}

/// Runs `tailscale serve … off`. Spawn failure, a nonzero exit and a timeout are
/// all errors: Serve may still be proxying. An "already off" answer is success.
async fn disable_tailscale_serve(tailscale_bin: &Path, timeout: Duration) -> Result<(), String> {
    let mut cmd = base_command(tailscale_bin);
    cmd.args([
        "serve",
        "--https=443",
        "--set-path",
        DEFAULT_TAILSCALE_PATH,
        "off",
    ]);
    let noop = |_: String| {};
    let out = tokio::time::timeout(timeout, run_command_streamed(cmd, &noop))
        .await
        .map_err(|_| "Turning off Tailscale Serve timed out; it may still be active.".to_owned())?
        .map_err(|error| format!("Could not turn off Tailscale Serve: {error}"))?;
    if out.code == Some(0)
        || out
            .last_stderr
            .to_lowercase()
            .contains("handler does not exist")
    {
        return Ok(());
    }
    Err(if out.last_stderr.is_empty() {
        format!(
            "Could not turn off Tailscale Serve (exit status {:?}).",
            out.code
        )
    } else {
        format!("Could not turn off Tailscale Serve: {}", out.last_stderr)
    })
}

/// Turns Serve off, then clears `publicGuestUrl`. Without a `tailscale` CLI a
/// recorded Serve URL cannot be confirmed off, so it is an error; with no Serve
/// recorded there is nothing to turn off. On failure the config is untouched.
async fn turn_off_tailscale_serve(
    config_path: &Path,
    tailscale_bin: Option<&Path>,
    timeout: Duration,
) -> Result<(), String> {
    match tailscale_bin {
        Some(bin) => disable_tailscale_serve(bin, timeout).await?,
        None => {
            let serve_recorded = read_config(config_path)
                .public_guest_url
                .as_deref()
                .is_some_and(|url| is_tailscale_serve_url(url.trim()));
            if serve_recorded {
                return Err(
                    "Tailscale CLI not found, so Tailscale Serve cannot be turned off; it may still be active."
                        .into(),
                );
            }
        }
    }
    clear_public_guest_url(config_path)
}

#[tauri::command]
pub async fn local_buzz_host_status() -> Result<LocalHostStatus, String> {
    collect_status().await
}

#[tauri::command]
pub async fn local_buzz_host_up(
    state: tauri::State<'_, LocalBuzzHost>,
    release_dir: Option<String>,
    tailscale_serve: Option<bool>,
    on_progress: tauri::ipc::Channel<LocalHostProgress>,
) -> Result<LocalHostUpResult, String> {
    let _guard = state.op_lock.lock().await;
    crate::host_command::load_login_shell_environment().await;
    let effective_path = crate::host_command::effective_path();
    let home = dirs::home_dir().ok_or("Could not locate home directory.")?;
    let paths = local_paths(&home);
    let release_dir = release_dir
        .filter(|dir| !dir.trim().is_empty())
        .map(|dir| crate::workspace_folder::expand(dir.trim(), Some(&home)));
    let progress = |event: LocalHostProgress| {
        let _ = on_progress.send(event);
    };
    let log = |line: String| progress(LocalHostProgress::Log { line });

    progress(LocalHostProgress::Step { step: "checking" });
    let (install_kind, cli) = detect_install(&paths, &effective_path);

    if install_kind == InstallKind::External {
        if release_dir.is_some() {
            return Err(
                "This computer already runs a buzz-host deployed outside Buzz (deploy.sh), so Buzz won't install a bundle over it."
                    .into(),
            );
        }
        let config = read_config(&paths.config_file);
        let guest_port = config
            .guest_port
            .filter(|&p| p > 0)
            .unwrap_or(DEFAULT_GUEST_PORT);
        let loopback_url = format!("ws://127.0.0.1:{guest_port}");
        let healthy = probe_health(guest_port).await;
        if !healthy {
            return Err(
                "An externally deployed buzz-host (deploy.sh) was detected but is not answering on 127.0.0.1. Start it with systemd or install a portable bundle."
                    .into(),
            );
        }
        let url = config
            .public_guest_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| loopback_url.clone());
        return Ok(LocalHostUpResult {
            install_kind: InstallKind::External,
            installed: false,
            version: None,
            url,
            loopback_url,
            token: read_up_token(&paths.up_token_file),
            pubkey: runtime_iroh_node_id(),
            machine_id: read_trimmed_file(&paths.machine_id_file),
        });
    }

    let work_fut = async {
        let mut installed = false;
        let cli_path = match (cli, release_dir.as_deref()) {
            (Some(existing), None) => existing,
            (_, Some(dir)) => {
                let target = current_target()?;
                progress(LocalHostProgress::Step { step: "verifying" });
                let (bundle, sha) = local_release_bundle(dir, target)?;
                progress(LocalHostProgress::Step { step: "installing" });
                let (bin, _version) = install_verified_bundle(
                    &bundle,
                    &sha,
                    target,
                    &paths.runtime_dir,
                    &paths.bin_dir,
                    &log,
                )
                .await?;
                installed = true;
                bin
            }
            (None, None) => {
                let target = current_target()?;
                progress(LocalHostProgress::Step {
                    step: "downloading",
                });
                let dl_work = tempfile::Builder::new()
                    .prefix("buzz-host-dl.")
                    .tempdir()
                    .map_err(|error| format!("Could not create download directory: {error}"))?;
                let (tarball, sha) =
                    download_bundle(&release_base_url(), target, dl_work.path(), &progress).await?;
                progress(LocalHostProgress::Step { step: "installing" });
                let (bin, _version) = install_verified_bundle(
                    &tarball,
                    &sha,
                    target,
                    &paths.runtime_dir,
                    &paths.bin_dir,
                    &log,
                )
                .await?;
                installed = true;
                bin
            }
        };

        progress(LocalHostProgress::Step { step: "starting" });
        let up = run_cli_up(&cli_path, tailscale_serve.unwrap_or(false), &log).await?;
        let config = read_config(&paths.config_file);
        let guest_port = config
            .guest_port
            .filter(|&p| p > 0)
            .unwrap_or(DEFAULT_GUEST_PORT);
        Ok(LocalHostUpResult {
            install_kind: InstallKind::Portable,
            installed,
            version: Some(up.version),
            url: up.url,
            loopback_url: format!("ws://127.0.0.1:{guest_port}"),
            token: Some(up.token),
            pubkey: up.pubkey,
            machine_id: read_trimmed_file(&paths.machine_id_file),
        })
    };

    tokio::time::timeout(UP_TIMEOUT, work_fut)
        .await
        .map_err(|_| "Setting up Local Buzz Host timed out.".to_owned())?
}

#[tauri::command]
pub async fn local_buzz_host_down(
    state: tauri::State<'_, LocalBuzzHost>,
) -> Result<LocalHostDownResult, String> {
    let _guard = state.op_lock.lock().await;
    stop_if_portable().await
}

#[tauri::command]
pub async fn local_buzz_host_restart(
    state: tauri::State<'_, LocalBuzzHost>,
) -> Result<LocalHostStatus, String> {
    let _guard = state.op_lock.lock().await;
    crate::host_command::load_login_shell_environment().await;
    let effective_path = crate::host_command::effective_path();
    let home = dirs::home_dir().ok_or("Could not locate home directory.")?;
    let paths = local_paths(&home);
    let (install_kind, cli) = detect_install(&paths, &effective_path);
    if install_kind != InstallKind::Portable {
        return Err("Restart is only available for Buzz-managed portable installs.".into());
    }
    let cli_path = cli.ok_or("buzz-host CLI not found.")?;
    let mut cmd = base_command(&cli_path);
    cmd.args(["restart", "--json"]);
    let noop = |_: String| {};
    let out = tokio::time::timeout(DOWN_TIMEOUT, run_command_streamed(cmd, &noop))
        .await
        .map_err(|_| "Restarting buzz-host timed out.".to_owned())??;
    if out.code != Some(0) {
        return Err(if out.last_stderr.is_empty() {
            "Could not restart buzz-host.".into()
        } else {
            out.last_stderr
        });
    }
    collect_status().await
}

#[tauri::command]
pub async fn local_buzz_host_set_tailscale_serve(
    state: tauri::State<'_, LocalBuzzHost>,
    enabled: bool,
) -> Result<LocalHostStatus, String> {
    let _guard = state.op_lock.lock().await;
    crate::host_command::load_login_shell_environment().await;
    let effective_path = crate::host_command::effective_path();
    let home = dirs::home_dir().ok_or("Could not locate home directory.")?;
    let paths = local_paths(&home);
    let (install_kind, cli) = detect_install(&paths, &effective_path);
    if install_kind != InstallKind::Portable {
        return Err(
            "Tailscale Serve can only be toggled on Buzz-managed portable installs.".into(),
        );
    }
    let cli_path = cli.ok_or("buzz-host CLI not found.")?;
    let noop = |_: String| {};
    if enabled {
        tokio::time::timeout(SERVE_TIMEOUT, run_cli_up(&cli_path, true, &noop))
            .await
            .map_err(|_| "Configuring Tailscale Serve timed out.".to_owned())??;
    } else {
        // Clears `publicGuestUrl` only once Serve is confirmed off, so status
        // never reports Serve inactive while the tailnet proxy may still be live.
        turn_off_tailscale_serve(
            &paths.config_file,
            find_on_path("tailscale", &effective_path).as_deref(),
            QUICK_TIMEOUT,
        )
        .await?;
        let mut restart_cmd = base_command(&cli_path);
        restart_cmd.args(["restart", "--json"]);
        let out = tokio::time::timeout(DOWN_TIMEOUT, run_command_streamed(restart_cmd, &noop))
            .await
            .map_err(|_| "Restarting buzz-host timed out.".to_owned())??;
        if out.code != Some(0) {
            return Err(if out.last_stderr.is_empty() {
                "Could not restart buzz-host after disabling Tailscale Serve.".into()
            } else {
                out.last_stderr
            });
        }
    }
    collect_status().await
}

#[tauri::command]
pub async fn local_buzz_host_pair(
    state: tauri::State<'_, LocalBuzzHost>,
) -> Result<LocalHostPairResult, String> {
    let _guard = state.op_lock.lock().await;
    crate::host_command::load_login_shell_environment().await;
    let effective_path = crate::host_command::effective_path();
    let home = dirs::home_dir().ok_or("Could not locate home directory.")?;
    let paths = local_paths(&home);
    let (install_kind, cli) = detect_install(&paths, &effective_path);
    let cli_path = match (install_kind, cli) {
        (InstallKind::Portable, Some(path)) => path,
        _ => return Err("Pairing links require a Buzz-managed local buzz-host install.".into()),
    };
    let mut cmd = base_command(&cli_path);
    cmd.args(["pair", "--json"]);
    let noop = |_: String| {};
    let out = tokio::time::timeout(QUICK_TIMEOUT, run_command_streamed(cmd, &noop))
        .await
        .map_err(|_| "Generating pairing link timed out.".to_owned())??;
    if out.code != Some(0) {
        return Err(if out.last_stderr.is_empty() {
            "Could not read pairing link from buzz-host.".into()
        } else {
            out.last_stderr
        });
    }
    let parsed = parse_last_json::<CliPairOutput>(&out.stdout)
        .ok_or("buzz-host pair did not return valid JSON.")?;
    Ok(LocalHostPairResult {
        url: parsed.url,
        pairing_url: parsed.pairing_url,
        deep_link: parsed.deep_link,
        iroh_node_id: parsed.iroh.map(|iroh| iroh.node_id),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use bytes::Bytes;
    use http_body_util::Full;
    use hyper::service::service_fn;
    use hyper::{Request, Response, StatusCode};
    use hyper_util::rt::TokioIo;
    use tokio::net::TcpListener;

    #[test]
    fn host_target_matches_supported_platforms() {
        assert_eq!(host_target_for("linux", "x86_64").unwrap(), "linux-x64");
        assert_eq!(host_target_for("linux", "aarch64").unwrap(), "linux-arm64");
        assert_eq!(host_target_for("macos", "aarch64").unwrap(), "darwin-arm64");
        assert!(host_target_for("macos", "x86_64").is_err());
        assert!(host_target_for("windows", "x86_64").is_err());
    }

    /// What `buzz-host up` leaves behind: the installed bundle (`BUNDLE_ID` and
    /// its server file) plus the deployed copy of that server file and the stamp.
    #[cfg(unix)]
    fn install_portable_fixture(paths: &HostPaths, bundle_id: &str, server: &str) {
        use std::os::unix::fs::PermissionsExt as _;
        let bundle = paths.runtime_dir.join("0.1.0");
        std::fs::create_dir_all(bundle.join("server")).unwrap();
        std::fs::write(bundle.join("BUNDLE_ID"), format!("{bundle_id}\n")).unwrap();
        std::fs::write(bundle.join("server/buzz-host.mjs"), server).unwrap();
        std::fs::create_dir_all(&paths.bin_dir).unwrap();
        std::fs::write(&paths.cli_bin, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&paths.cli_bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::create_dir_all(paths.lib_server.parent().unwrap()).unwrap();
        std::fs::write(&paths.lib_server, server).unwrap();
        std::fs::write(&paths.bundle_stamp, format!("{bundle_id}\n")).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn detect_install_never_treats_a_deploy_sh_install_as_portable() {
        use std::os::unix::fs::PermissionsExt as _;
        let home = tempfile::tempdir().unwrap();
        let paths = local_paths(home.path());
        assert_eq!(detect_install(&paths, OsStr::new("")).0, InstallKind::None);

        std::fs::create_dir_all(&paths.bin_dir).unwrap();
        std::fs::write(&paths.cli_bin, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&paths.cli_bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(
            detect_install(&paths, OsStr::new("")).0,
            InstallKind::Portable
        );

        // deploy.sh from a source checkout: the server without a bundle stamp.
        std::fs::create_dir_all(paths.lib_server.parent().unwrap()).unwrap();
        std::fs::write(&paths.lib_server, "source").unwrap();
        assert_eq!(
            detect_install(&paths, OsStr::new("")),
            (InstallKind::External, None)
        );

        // A stamp that names no installed bundle proves nothing.
        std::fs::write(&paths.bundle_stamp, "id-1\n").unwrap();
        assert_eq!(
            detect_install(&paths, OsStr::new("")),
            (InstallKind::External, None)
        );

        // `buzz-host up` deployed an installed bundle and stamped it.
        install_portable_fixture(&paths, "id-1", "bundled");
        assert_eq!(
            detect_install(&paths, OsStr::new("")).0,
            InstallKind::Portable
        );
        std::fs::remove_file(&paths.cli_bin).unwrap();
        assert_eq!(
            detect_install(&paths, OsStr::new("")),
            (InstallKind::External, None)
        );
    }

    #[cfg(unix)]
    #[test]
    fn detect_install_treats_deploy_sh_over_a_portable_install_as_external() {
        let home = tempfile::tempdir().unwrap();
        let paths = local_paths(home.path());
        install_portable_fixture(&paths, "id-1", "bundled server");
        assert_eq!(
            detect_install(&paths, OsStr::new("")).0,
            InstallKind::Portable
        );

        // Portable -> `deploy.sh`: the source deploy replaces the server file but
        // never removes the stale `.bundle-id`, and the runtime bundle stays.
        std::fs::write(&paths.lib_server, "source checkout server").unwrap();
        assert!(paths.bundle_stamp.is_file());
        assert!(paths.runtime_dir.join("0.1.0/BUNDLE_ID").is_file());
        assert_eq!(
            detect_install(&paths, OsStr::new("")),
            (InstallKind::External, None)
        );
    }

    #[cfg(unix)]
    #[test]
    fn detect_install_treats_a_changed_secondary_payload_file_as_external() {
        let home = tempfile::tempdir().unwrap();
        let paths = local_paths(home.path());
        install_portable_fixture(&paths, "id-1", "bundled server");
        let lib_dir = paths.lib_server.parent().unwrap();
        let bundle_server = paths.runtime_dir.join("0.1.0/server");
        std::fs::write(bundle_server.join("discovery.mjs"), "bundled discovery").unwrap();
        std::fs::write(lib_dir.join("discovery.mjs"), "bundled discovery").unwrap();
        assert_eq!(
            detect_install(&paths, OsStr::new("")).0,
            InstallKind::Portable
        );

        // `deploy.sh` from a source checkout whose `buzz-host.mjs` happens to be
        // byte-identical, but whose other payload files differ.
        std::fs::write(lib_dir.join("discovery.mjs"), "source discovery").unwrap();
        assert_eq!(
            std::fs::read(&paths.lib_server).unwrap(),
            std::fs::read(bundle_server.join("buzz-host.mjs")).unwrap()
        );
        assert_eq!(
            detect_install(&paths, OsStr::new("")),
            (InstallKind::External, None)
        );
    }

    #[test]
    fn parse_sha256sums_handles_standard_asterisk_and_single_file_formats() {
        let a = "a".repeat(64);
        let b = "b".repeat(64);
        let sums = format!(
            "# comment\n{a}  buzz-host-linux-x64.tar.gz\n{b} *buzz-host-darwin-arm64.tar.gz\n"
        );
        assert_eq!(
            parse_sha256sums(&sums, "buzz-host-linux-x64.tar.gz").unwrap(),
            a
        );
        assert_eq!(
            parse_sha256sums(&sums, "buzz-host-darwin-arm64.tar.gz").unwrap(),
            b
        );
        assert!(parse_sha256sums(&sums, "buzz-host-linux-arm64.tar.gz").is_err());
        assert_eq!(
            parse_sha256sums(&format!("{a}\n"), "buzz-host-linux-x64.tar.gz").unwrap(),
            a
        );
        assert!(parse_sha256sums(
            "not-a-hex  buzz-host-linux-x64.tar.gz\n",
            "buzz-host-linux-x64.tar.gz"
        )
        .is_err());
    }

    #[test]
    fn parse_up_output_validates_contract() {
        let ok = parse_up_output(
            "noise line\n{\"version\":\"0.1.0\",\"url\":\"ws://127.0.0.1:8467\",\"token\":\"bha_abc123\",\"pubkey\":\"node1\"}\n",
        )
        .unwrap();
        assert_eq!(ok.version, "0.1.0");
        assert_eq!(ok.url, "ws://127.0.0.1:8467");
        assert_eq!(ok.token, "bha_abc123");
        assert_eq!(ok.pubkey.as_deref(), Some("node1"));

        assert!(parse_up_output(
            "{\"version\":\"0.1.0\",\"url\":\"http://evil.example.org\",\"token\":\"bha_abc123\"}\n"
        )
        .is_err());
        assert!(parse_up_output(
            "{\"version\":\"0.1.0\",\"url\":\"ws://127.0.0.1:8467\",\"token\":\"bad_token\"}\n"
        )
        .is_err());
    }

    #[test]
    fn clear_public_guest_url_clears_only_public_guest_url() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        std::fs::write(
            &path,
            r#"{"port":8457,"guestPort":8467,"publicGuestUrl":"wss://box.ts.net/_buzz-host"}"#,
        )
        .unwrap();
        clear_public_guest_url(&path).unwrap();
        let saved: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(saved["guestPort"], 8467);
        assert_eq!(saved["publicGuestUrl"], "");
    }

    #[cfg(unix)]
    fn make_test_bundle(
        dir: &Path,
        version: &str,
        target: &str,
        bundle_id: &str,
    ) -> (PathBuf, String) {
        use std::os::unix::fs::PermissionsExt as _;
        let staging = tempfile::tempdir().unwrap();
        let root = staging.path().join(format!("buzz-host-{version}"));
        std::fs::create_dir_all(root.join("bin")).unwrap();
        std::fs::write(root.join("VERSION"), format!("{version}\n")).unwrap();
        std::fs::write(root.join("TARGET"), format!("{target}\n")).unwrap();
        std::fs::write(root.join("BUNDLE_ID"), format!("{bundle_id}\n")).unwrap();
        let bin = root.join("bin/buzz-host");
        std::fs::write(&bin, "#!/bin/sh\necho ok\n").unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();

        let tarball = dir.join(format!("buzz-host-{target}.tar.gz"));
        let status = std::process::Command::new("tar")
            .arg("-czf")
            .arg(&tarball)
            .arg("-C")
            .arg(staging.path())
            .arg(format!("buzz-host-{version}"))
            .status()
            .unwrap();
        assert!(status.success());
        let sha = sha256_file(&tarball).unwrap();
        (tarball, sha)
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn install_verified_bundle_installs_upgrades_and_prunes_old_versions() {
        let tmp = tempfile::tempdir().unwrap();
        let dist = tmp.path().join("dist");
        let runtime = tmp.path().join("runtime");
        let bin_dir = tmp.path().join("bin");
        std::fs::create_dir_all(&dist).unwrap();
        let noop = |_: String| {};

        let (tb1, sha1) = make_test_bundle(&dist, "0.1.0", "linux-x64", "id-1");
        let (cli, v1) =
            install_verified_bundle(&tb1, &sha1, "linux-x64", &runtime, &bin_dir, &noop)
                .await
                .unwrap();
        assert_eq!(v1, "0.1.0");
        assert!(is_executable_file(&cli));
        assert_eq!(
            std::fs::read_link(runtime.join("current")).unwrap(),
            PathBuf::from("0.1.0")
        );

        // Wrong checksum fails closed before extracting.
        assert!(install_verified_bundle(
            &tb1,
            &"0".repeat(64),
            "linux-x64",
            &runtime,
            &bin_dir,
            &noop
        )
        .await
        .is_err());

        // Wrong target fails closed.
        assert!(
            install_verified_bundle(&tb1, &sha1, "darwin-arm64", &runtime, &bin_dir, &noop)
                .await
                .is_err()
        );

        // Upgrade to 0.2.0 keeps 0.1.0 as previous; upgrade to 0.3.0 prunes 0.1.0.
        let (tb2, sha2) = make_test_bundle(&dist, "0.2.0", "linux-x64", "id-2");
        install_verified_bundle(&tb2, &sha2, "linux-x64", &runtime, &bin_dir, &noop)
            .await
            .unwrap();
        assert!(runtime.join("0.1.0").is_dir());
        assert!(runtime.join("0.2.0").is_dir());

        let (tb3, sha3) = make_test_bundle(&dist, "0.3.0", "linux-x64", "id-3");
        install_verified_bundle(&tb3, &sha3, "linux-x64", &runtime, &bin_dir, &noop)
            .await
            .unwrap();
        assert!(!runtime.join("0.1.0").exists());
        assert!(runtime.join("0.2.0").is_dir());
        assert!(runtime.join("0.3.0").is_dir());
        assert_eq!(
            std::fs::read_link(runtime.join("current")).unwrap(),
            PathBuf::from("0.3.0")
        );
    }

    #[tokio::test]
    async fn download_bundle_verifies_sha256_and_handles_missing_releases() {
        let payload = b"fake-tarball-payload-bytes".to_vec();
        let good_sha = hex_lower(&Sha256::digest(&payload));
        let sums = format!("{good_sha}  buzz-host-linux-x64.tar.gz\n");

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server_sums = sums.clone();
        let server_payload = payload.clone();
        let server = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let sums = server_sums.clone();
                let payload = server_payload.clone();
                tokio::spawn(async move {
                    let io = TokioIo::new(stream);
                    let _ = hyper::server::conn::http1::Builder::new()
                        .serve_connection(
                            io,
                            service_fn(move |req: Request<hyper::body::Incoming>| {
                                let sums = sums.clone();
                                let payload = payload.clone();
                                async move {
                                    let resp = match req.uri().path() {
                                        "/ok/SHA256SUMS" => {
                                            Response::new(Full::new(Bytes::from(sums)))
                                        }
                                        "/ok/buzz-host-linux-x64.tar.gz" => {
                                            Response::new(Full::new(Bytes::from(payload)))
                                        }
                                        "/bad/SHA256SUMS" => {
                                            Response::new(Full::new(Bytes::from(format!(
                                                "{}  buzz-host-linux-x64.tar.gz\n",
                                                "f".repeat(64)
                                            ))))
                                        }
                                        "/big/SHA256SUMS" => {
                                            Response::new(Full::new(Bytes::from(vec![
                                                b'#';
                                                MAX_SHA256SUMS_BYTES
                                                    + 1
                                            ])))
                                        }
                                        "/bad/buzz-host-linux-x64.tar.gz" => {
                                            Response::new(Full::new(Bytes::from(payload)))
                                        }
                                        _ => Response::builder()
                                            .status(StatusCode::NOT_FOUND)
                                            .body(Full::new(Bytes::new()))
                                            .unwrap(),
                                    };
                                    Ok::<_, std::convert::Infallible>(resp)
                                }
                            }),
                        )
                        .await;
                });
            }
        });

        let work = tempfile::tempdir().unwrap();
        let seen_progress = Mutex::new(0usize);
        let on_progress = |event: LocalHostProgress| {
            if matches!(event, LocalHostProgress::Download { .. }) {
                *seen_progress.lock().unwrap() += 1;
            }
        };

        let (path, sha) = download_bundle(
            &format!("http://{addr}/ok"),
            "linux-x64",
            work.path(),
            &on_progress,
        )
        .await
        .unwrap();
        assert_eq!(sha, good_sha);
        assert_eq!(std::fs::read(&path).unwrap(), payload);
        assert!(*seen_progress.lock().unwrap() > 0);

        // Mismatched checksum fails closed.
        let bad = download_bundle(
            &format!("http://{addr}/bad"),
            "linux-x64",
            work.path(),
            &on_progress,
        )
        .await;
        assert!(bad.unwrap_err().contains("Checksum mismatch"));

        // An oversized checksum list is refused.
        let big = download_bundle(
            &format!("http://{addr}/big"),
            "linux-x64",
            work.path(),
            &on_progress,
        )
        .await;
        assert!(big.unwrap_err().contains("unexpectedly large"));

        // 404 gives clear release-missing guidance.
        let missing = download_bundle(
            &format!("http://{addr}/missing"),
            "linux-x64",
            work.path(),
            &on_progress,
        )
        .await;
        assert!(missing
            .unwrap_err()
            .contains("No published buzz-host release"));

        server.abort();
    }

    #[test]
    fn parse_git_deploy_stamp_reads_the_short_commit() {
        assert_eq!(
            parse_git_deploy_stamp("git a62d5ddb9ce8e1c1dc886f05b35d9b269229380a\n").as_deref(),
            Some("a62d5dd")
        );
        assert_eq!(parse_git_deploy_stamp("0.1.1 linux-arm64 a62d5dd"), None);
        assert_eq!(parse_git_deploy_stamp("git not-a-sha"), None);
        assert_eq!(parse_git_deploy_stamp("git abc"), None);
    }

    #[test]
    fn validate_bundle_version_rejects_reserved_and_unsafe_names() {
        assert!(validate_bundle_version("0.1.0").is_ok());
        for bad in [
            "",
            "current",
            ".hidden",
            "a/b",
            "a\\b",
            "a..b",
            "1.0\n",
            "1.0\u{7}",
            "1.0\u{1b}[0m",
        ] {
            assert!(validate_bundle_version(bad).is_err(), "{bad:?}");
        }
        assert!(validate_bundle_version(&"1".repeat(129)).is_err());
    }

    #[test]
    fn validate_archive_member_names_rejects_traversal_and_absolute_paths() {
        assert!(validate_archive_member_names(
            "buzz-host-0.1.0/\nbuzz-host-0.1.0/bin/buzz-host\nbuzz-host-0.1.0/a..b\n"
        )
        .is_ok());
        for bad in [
            "../evil\n",
            "buzz-host-0.1.0/../../evil\n",
            "/etc/passwd\n",
            "ok/file\n../evil\n",
        ] {
            assert!(validate_archive_member_names(bad).is_err(), "{bad:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn validate_extracted_tree_rejects_symlinks_that_leave_the_bundle() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("x");
        std::fs::create_dir_all(root.join("node/bin")).unwrap();
        std::fs::create_dir_all(root.join("node/lib")).unwrap();
        // Node's own `bin/npm -> ../lib/...` and a link up to the bundle root stay inside.
        symlink("../lib/npm-cli.js", root.join("node/bin/npm")).unwrap();
        symlink("../../VERSION", root.join("node/bin/version")).unwrap();
        assert!(validate_extracted_tree(&root).is_ok());

        for (name, target) in [
            ("up", "../../../outside"),
            ("deep", "../../../../outside"),
            ("abs", "/etc"),
        ] {
            let link = root.join("node/bin").join(name);
            symlink(target, &link).unwrap();
            assert!(validate_extracted_tree(&root).is_err(), "{target}");
            std::fs::remove_file(&link).unwrap();
        }
        assert!(validate_extracted_tree(&root).is_ok());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn install_verified_bundle_rejects_a_symlink_escaping_archive() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().unwrap();
        let dist = tmp.path().join("dist");
        let runtime = tmp.path().join("runtime");
        let bin_dir = tmp.path().join("bin");
        std::fs::create_dir_all(&dist).unwrap();
        let noop = |_: String| {};

        let (tarball, _) = make_test_bundle(&dist, "0.1.0", "linux-x64", "id-1");
        // Rebuild the archive with a symlink that escapes the bundle root itself.
        let staging = tempfile::tempdir().unwrap();
        let root = staging.path().join("buzz-host-0.1.0");
        std::fs::create_dir_all(root.join("bin")).unwrap();
        std::fs::write(root.join("VERSION"), "0.1.0\n").unwrap();
        std::fs::write(root.join("TARGET"), "linux-x64\n").unwrap();
        std::fs::write(root.join("bin/buzz-host"), "#!/bin/sh\n").unwrap();
        symlink("../../escape", root.join("bin/escape")).unwrap();
        let status = std::process::Command::new("tar")
            .arg("-czf")
            .arg(&tarball)
            .arg("-C")
            .arg(staging.path())
            .arg("buzz-host-0.1.0")
            .status()
            .unwrap();
        assert!(status.success());
        let sha = sha256_file(&tarball).unwrap();

        let error = install_verified_bundle(&tarball, &sha, "linux-x64", &runtime, &bin_dir, &noop)
            .await
            .unwrap_err();
        assert!(error.contains("Unsafe symlink"), "{error}");
        assert!(!runtime.join("0.1.0").exists());
        assert!(!runtime.join("current").exists());
    }

    #[cfg(unix)]
    fn fake_tailscale(dir: &Path, script: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt as _;
        let bin = dir.join("tailscale");
        std::fs::write(&bin, format!("#!/bin/sh\n{script}\n")).unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        bin
    }

    #[cfg(unix)]
    fn write_serve_config(dir: &Path) -> PathBuf {
        let config = dir.join("config.json");
        std::fs::write(
            &config,
            r#"{"guestPort":8467,"publicGuestUrl":"wss://box.ts.net/_buzz-host"}"#,
        )
        .unwrap();
        config
    }

    #[cfg(unix)]
    fn saved_public_guest_url(config: &Path) -> String {
        let saved: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(config).unwrap()).unwrap();
        saved["publicGuestUrl"].as_str().unwrap().to_owned()
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn turning_off_serve_keeps_the_public_url_when_tailscale_fails() {
        let tmp = tempfile::tempdir().unwrap();
        let config = write_serve_config(tmp.path());
        let url = "wss://box.ts.net/_buzz-host";

        // Nonzero exit.
        let failing = fake_tailscale(tmp.path(), "echo 'serve: permission denied' >&2\nexit 1");
        let error = turn_off_tailscale_serve(&config, Some(&failing), Duration::from_secs(10))
            .await
            .unwrap_err();
        assert!(error.contains("permission denied"), "{error}");
        assert_eq!(saved_public_guest_url(&config), url);

        // Timeout: the child is killed and Serve may still be live.
        let hanging = fake_tailscale(tmp.path(), "sleep 30");
        let error = turn_off_tailscale_serve(&config, Some(&hanging), Duration::from_millis(300))
            .await
            .unwrap_err();
        assert!(error.contains("timed out"), "{error}");
        assert_eq!(saved_public_guest_url(&config), url);

        // Spawn failure.
        let missing = tmp.path().join("no-such-tailscale");
        assert!(
            turn_off_tailscale_serve(&config, Some(&missing), Duration::from_secs(10))
                .await
                .is_err()
        );
        assert_eq!(saved_public_guest_url(&config), url);

        // The status derived from the preserved config still reports Serve active.
        assert!(is_tailscale_serve_url(&saved_public_guest_url(&config)));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn turning_off_serve_clears_the_public_url_once_tailscale_succeeds() {
        let tmp = tempfile::tempdir().unwrap();
        let config = write_serve_config(tmp.path());
        let ok = fake_tailscale(tmp.path(), "exit 0");
        turn_off_tailscale_serve(&config, Some(&ok), Duration::from_secs(10))
            .await
            .unwrap();
        assert_eq!(saved_public_guest_url(&config), "");

        // Serve that is already off is not an error.
        let config = write_serve_config(tmp.path());
        let already_off = fake_tailscale(
            tmp.path(),
            "echo 'error: failed to remove web serve: handler does not exist' >&2\nexit 1",
        );
        turn_off_tailscale_serve(&config, Some(&already_off), Duration::from_secs(10))
            .await
            .unwrap();
        assert_eq!(saved_public_guest_url(&config), "");

        // Without a tailscale CLI a recorded Serve cannot be confirmed off: the
        // URL is preserved and the toggle reports an error.
        let config = write_serve_config(tmp.path());
        let error = turn_off_tailscale_serve(&config, None, Duration::from_secs(10))
            .await
            .unwrap_err();
        assert!(error.contains("Tailscale CLI not found"), "{error}");
        assert_eq!(
            saved_public_guest_url(&config),
            "wss://box.ts.net/_buzz-host"
        );
    }
}
