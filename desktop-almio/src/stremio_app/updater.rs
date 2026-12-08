use std::{
    fs::File,
    io::{Read, Write},
    path::{Path, PathBuf},
    time::Duration,
};

use anyhow::{anyhow, Context};
use semver::{Version, VersionReq};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use url::Url;

#[derive(Debug, Clone)]
pub struct Update {
    /// The new version that we update to
    pub version: Version,
    pub file: PathBuf,
}

#[derive(Debug)]
pub struct Updater {
    pub current_version: Version,
    pub next_version: VersionReq,
    pub endpoint: Url,
    pub force_update: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct GitHubRelease {
    pub tag_name: String,
    #[serde(default)]
    pub draft: bool,
    #[serde(default)]
    pub prerelease: bool,
    #[serde(default)]
    pub assets: Vec<GitHubAsset>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct GitHubAsset {
    pub name: String,
    pub browser_download_url: Url,
    #[serde(default)]
    pub digest: Option<String>,
}

pub fn parse_release_version(tag_name: &str) -> Result<Version, anyhow::Error> {
    let normalized = tag_name
        .trim()
        .trim_start_matches(|ch: char| ch == 'v' || ch == 'V');
    Version::parse(normalized)
        .with_context(|| format!("Invalid release version tag '{tag_name}'"))
}

pub fn extract_sha256_digest(digest: Option<&str>) -> Option<String> {
    let raw = digest?.trim();
    let hex = raw
        .strip_prefix("sha256:")
        .or_else(|| raw.strip_prefix("SHA256:"))
        .unwrap_or(raw)
        .trim();
    if hex.len() == 64 && hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(hex.to_ascii_lowercase())
    } else {
        None
    }
}

pub fn select_installer_asset<'a>(
    assets: &'a [GitHubAsset],
    arch: &str,
) -> Option<&'a GitHubAsset> {
    let exe_assets: Vec<&GitHubAsset> = assets
        .iter()
        .filter(|asset| asset.name.to_ascii_lowercase().ends_with(".exe"))
        .collect();

    if arch == "aarch64" {
        return exe_assets
            .iter()
            .copied()
            .find(|asset| {
                let lower = asset.name.to_ascii_lowercase();
                lower.contains("setup") && lower.contains("arm64")
            })
            .or_else(|| {
                exe_assets
                    .iter()
                    .copied()
                    .find(|asset| asset.name.to_ascii_lowercase().contains("arm64"))
            });
    }

    exe_assets
        .iter()
        .copied()
        .find(|asset| {
            let lower = asset.name.to_ascii_lowercase();
            lower.contains("setup") && (lower.contains("x64") || lower.contains("x86_64"))
        })
        .or_else(|| {
            exe_assets.iter().copied().find(|asset| {
                let lower = asset.name.to_ascii_lowercase();
                lower.contains("setup") && !lower.contains("arm64")
            })
        })
        .or_else(|| {
            exe_assets
                .iter()
                .copied()
                .find(|asset| !asset.name.to_ascii_lowercase().contains("arm64"))
        })
}

pub fn evaluate_release<'a>(
    release: &'a GitHubRelease,
    current_version: &Version,
    next_version: &VersionReq,
    force_update: bool,
    arch: &str,
) -> Result<Option<(Version, &'a GitHubAsset)>, anyhow::Error> {
    if release.draft || release.prerelease {
        return Ok(None);
    }

    let version = parse_release_version(&release.tag_name)?;
    if !force_update && (version <= *current_version || !next_version.matches(&version)) {
        return Ok(None);
    }

    let Some(asset) = select_installer_asset(&release.assets, arch) else {
        return Ok(None);
    };

    Ok(Some((version, asset)))
}

fn file_sha256_hex(path: &Path) -> Result<String, anyhow::Error> {
    let mut file = File::open(path)?;
    let mut sha256 = Sha256::new();
    let mut buf = [0u8; 8192];
    loop {
        let read = file.read(&mut buf)?;
        if read == 0 {
            break;
        }
        sha256.update(&buf[..read]);
    }
    Ok(format!("{:x}", sha256.finalize()))
}

impl Updater {
    pub fn new(current_version: Version, updater_endpoint: &Url, force_update: bool) -> Self {
        Self {
            next_version: VersionReq::parse(&format!(">{current_version}"))
                .expect("Version is type-safe"),
            current_version,
            endpoint: updater_endpoint.clone(),
            force_update,
        }
    }

    /// Fetches the latest GitHub Release and downloads its verified Windows installer if newer.
    pub fn autoupdate(&self) -> Result<Option<Update>, anyhow::Error> {
        println!("Checking for updates (current v{})...", self.current_version);
        let user_agent = format!("Almio-Desktop/{}", self.current_version);
        let metadata_client = reqwest::blocking::Client::builder()
            .user_agent(user_agent.clone())
            .timeout(Duration::from_secs(30))
            .build()?;

        let release: GitHubRelease = metadata_client
            .get(self.endpoint.clone())
            .header(reqwest::header::ACCEPT, "application/vnd.github+json")
            .send()?
            .error_for_status()?
            .json()?;

        let Some((version, asset)) = evaluate_release(
            &release,
            &self.current_version,
            &self.next_version,
            self.force_update,
            std::env::consts::ARCH,
        )?
        else {
            return Ok(None);
        };

        println!("Found update v{version} ({})", asset.name);

        let file_name = Path::new(&asset.name)
            .file_name()
            .and_then(|s| s.to_str())
            .context("Invalid installer file name")?
            .to_string();
        let dest = std::env::temp_dir().join(&file_name);
        let expected_sha256 = extract_sha256_digest(asset.digest.as_deref());

        if dest.exists() {
            if let Some(ref expected) = expected_sha256 {
                if let Ok(existing_hash) = file_sha256_hex(&dest) {
                    if &existing_hash == expected {
                        println!("Using cached verified installer at {}", dest.display());
                        return Ok(Some(Update {
                            version,
                            file: dest,
                        }));
                    }
                }
            }
        }

        let download_client = reqwest::blocking::Client::builder()
            .user_agent(user_agent)
            .connect_timeout(Duration::from_secs(30))
            .build()?;

        let mut installer_response = download_client
            .get(asset.browser_download_url.clone())
            .send()?
            .error_for_status()?;

        let part_path = dest.with_extension("exe.part");
        if part_path.exists() {
            let _ = std::fs::remove_file(&part_path);
        }

        println!("Downloading {} to {}", asset.browser_download_url, dest.display());

        let mut sha256 = Sha256::new();
        {
            let mut file = File::create(&part_path)?;
            let mut chunk = [0u8; 8192];
            loop {
                let chunk_size = installer_response.read(&mut chunk)?;
                if chunk_size == 0 {
                    break;
                }
                sha256.update(&chunk[..chunk_size]);
                file.write_all(&chunk[..chunk_size])?;
            }
            file.flush()?;
        }

        let actual_sha256 = format!("{:x}", sha256.finalize());
        if let Some(expected) = expected_sha256 {
            if actual_sha256 != expected {
                let _ = std::fs::remove_file(&part_path);
                return Err(anyhow!(
                    "Checksum verification failed (expected {expected}, got {actual_sha256})"
                ));
            }
            println!("SHA-256 checksum verified.");
        }

        if dest.exists() {
            let _ = std::fs::remove_file(&dest);
        }
        std::fs::rename(&part_path, &dest)?;

        Ok(Some(Update {
            version,
            file: dest,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_release(tag: &str, draft: bool, prerelease: bool) -> GitHubRelease {
        GitHubRelease {
            tag_name: tag.to_string(),
            draft,
            prerelease,
            assets: vec![
                GitHubAsset {
                    name: "Almio-Desktop-win-x64.zip".to_string(),
                    browser_download_url: Url::parse("https://example.com/app.zip").unwrap(),
                    digest: Some(format!("sha256:{}", "a".repeat(64))),
                },
                GitHubAsset {
                    name: "Almio-Desktop-Setup-v1.0.3-win-arm64.exe".to_string(),
                    browser_download_url: Url::parse("https://example.com/setup-arm64.exe").unwrap(),
                    digest: Some(format!("sha256:{}", "b".repeat(64))),
                },
                GitHubAsset {
                    name: "Almio-Desktop-Setup-v1.0.3-win-x64.exe".to_string(),
                    browser_download_url: Url::parse("https://example.com/setup-x64.exe").unwrap(),
                    digest: Some(format!("SHA256:{}", "C".repeat(64))),
                },
            ],
        }
    }

    #[test]
    fn selects_x64_setup_exe_and_parses_sha256_digest() {
        let current = Version::new(1, 0, 2);
        let next = VersionReq::parse(&format!(">{current}")).unwrap();
        let release = sample_release("v1.0.3", false, false);

        let result = evaluate_release(&release, &current, &next, false, "x86_64").unwrap();
        let (ver, asset) = result.expect("Should find newer release");

        assert_eq!(ver, Version::new(1, 0, 3));
        assert_eq!(asset.name, "Almio-Desktop-Setup-v1.0.3-win-x64.exe");
        assert_eq!(
            extract_sha256_digest(asset.digest.as_deref()),
            Some("c".repeat(64))
        );
    }

    #[test]
    fn returns_none_for_same_or_older_version_unless_forced() {
        let current = Version::new(1, 0, 3);
        let next = VersionReq::parse(&format!(">{current}")).unwrap();
        let same = sample_release("v1.0.3", false, false);
        let older = sample_release("v1.0.2", false, false);

        assert!(evaluate_release(&same, &current, &next, false, "x86_64")
            .unwrap()
            .is_none());
        assert!(evaluate_release(&older, &current, &next, false, "x86_64")
            .unwrap()
            .is_none());
        assert!(evaluate_release(&same, &current, &next, true, "x86_64")
            .unwrap()
            .is_some());
    }

    #[test]
    fn skips_draft_and_prerelease() {
        let current = Version::new(1, 0, 2);
        let next = VersionReq::parse(&format!(">{current}")).unwrap();

        let draft = sample_release("v1.0.3", true, false);
        let pre = sample_release("v1.0.3", false, true);

        assert!(evaluate_release(&draft, &current, &next, false, "x86_64")
            .unwrap()
            .is_none());
        assert!(evaluate_release(&pre, &current, &next, false, "x86_64")
            .unwrap()
            .is_none());
    }
}
