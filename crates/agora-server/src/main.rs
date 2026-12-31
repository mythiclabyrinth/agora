//! Headless Agorbis: the same hub the desktop app embeds, run standalone.
//!
//! Usage: agora-server [--data-dir PATH] [--ui-dir PATH]
//! Bind address/port and tokens live in <data-dir>/config.json (created on
//! first run; the admin key is printed so a client can connect).
//!
//! PaaS-style env overrides (Railway injects `PORT`): `AGORA_BIND`, and
//! `AGORA_PORT` / `PORT` (the former wins). Google sign-in can likewise be
//! configured without touching the volume: `AGORA_GOOGLE_CLIENT_ID`,
//! `AGORA_GOOGLE_CLIENT_SECRET`, `AGORA_GOOGLE_ALLOWED_EMAILS`
//! (comma-separated), and `AGORA_PUBLIC_URL` (the https origin Google
//! redirects back to). `AGORA_ADMIN_LOGIN_ENABLED=false` hides the admin-key
//! login controls without invalidating the key. Sign in with Apple (native iOS flow):
//! `AGORA_APPLE_ALLOWED_EMAILS` (comma-separated) and optionally
//! `AGORA_APPLE_BUNDLE_ID`. Behind a reverse proxy that overwrites a
//! client-IP header, `AGORA_TRUSTED_PROXY_HEADER` (e.g. `x-real-ip`) keys
//! rate limits per visitor; `AGORA_HSTS=true` sends Strict-Transport-Security
//! (HTTPS-only deployments). All are persisted into config.json so dial-in
//! bridges and printed URLs agree with what the platform routes to.

use std::path::PathBuf;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info".into()),
        )
        .init();

    let mut data_dir = PathBuf::from("data");
    let mut ui_dir: Option<PathBuf> = None;
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--data-dir" => data_dir = PathBuf::from(args.next().expect("--data-dir needs a value")),
            "--ui-dir" => ui_dir = Some(PathBuf::from(args.next().expect("--ui-dir needs a value"))),
            "--help" | "-h" => {
                println!("agora-server [--data-dir PATH] [--ui-dir PATH]");
                return Ok(());
            }
            other => anyhow::bail!("unknown argument: {other}"),
        }
    }
    // Default to the built UI: web/dist in the repo (run `npm run build`),
    // or a directory named `ui` next to the binary (how the Docker image
    // and older deployments lay the assets out).
    if ui_dir.is_none() {
        for candidate in ["web/dist", "../web/dist", "../../web/dist", "ui", "../ui", "../../ui"] {
            let p = PathBuf::from(candidate);
            if p.join("index.html").exists() {
                ui_dir = Some(p);
                break;
            }
        }
    }

    // Whether config.json already exists is captured before anything can
    // create it (apply_env_overrides and run() both do). On a fresh data dir
    // this boot generates the admin key, so we print it once so the operator
    // can connect. On a persistent volume it already exists, so redeploys no
    // longer echo the operator credential into the platform's logs — a log
    // reader must not get instance-admin from a line we print every restart.
    let config_path = data_dir.join("config.json");
    let first_run = !config_path.exists();

    apply_env_overrides(&data_dir)?;

    let app = agora_core::run(data_dir, ui_dir).await?;
    let cfg = app.state.config.snapshot();
    println!("Agorbis ready at http://{}", app.addr);
    if first_run {
        println!("Admin key: {}", cfg.admin_key);
        println!("Open http://{}/?token={} in a browser", app.addr, cfg.admin_key);
    } else {
        println!(
            "Admin key already set in {} (not printed); read it there if you need it.",
            config_path.display()
        );
    }
    tokio::signal::ctrl_c().await?;
    Ok(())
}

/// Fold the `AGORA_*` env overrides into config.json before boot.
///
/// Deliberately does **not** fold `OPENAI_API_KEY` or `ANTHROPIC_API_KEY`.
/// Those are resolved at read time (config-first, then env) so a Railway
/// restart cannot overwrite an instance-admin's UI-set keys. Ask AI models
/// come only from Settings (or hard-coded defaults). Do not "fix the
/// inconsistency" by folding keys here.
fn apply_env_overrides(data_dir: &std::path::Path) -> anyhow::Result<()> {
    let env = |k: &str| std::env::var(k).ok().filter(|v| !v.is_empty());
    let bind = env("AGORA_BIND");
    let port = env("AGORA_PORT").or_else(|| env("PORT"));
    let google_id = env("AGORA_GOOGLE_CLIENT_ID");
    let google_secret = env("AGORA_GOOGLE_CLIENT_SECRET");
    let google_emails = env("AGORA_GOOGLE_ALLOWED_EMAILS");
    let apple_emails = env("AGORA_APPLE_ALLOWED_EMAILS");
    let apple_bundle_id = env("AGORA_APPLE_BUNDLE_ID");
    let public_url = env("AGORA_PUBLIC_URL");
    // Unlike the other overrides, a present-but-empty value (or "off") is an
    // explicit clear: the value persists in config.json, and an operator who
    // finds their proxy passes the header through must be able to turn this
    // back off without editing the volume.
    let trusted_proxy_header = trusted_proxy_header_override(
        std::env::var("AGORA_TRUSTED_PROXY_HEADER").ok(),
    );
    let hsts = parse_bool_override("AGORA_HSTS", env("AGORA_HSTS"))?;
    let admin_login_enabled = parse_bool_override(
        "AGORA_ADMIN_LOGIN_ENABLED",
        env("AGORA_ADMIN_LOGIN_ENABLED"),
    )?;
    if [
        &bind,
        &port,
        &google_id,
        &google_secret,
        &google_emails,
        &apple_emails,
        &apple_bundle_id,
        &public_url,
        &trusted_proxy_header,
    ]
    .iter()
    .all(|v| v.is_none())
        && admin_login_enabled.is_none()
        && hsts.is_none()
    {
        return Ok(());
    }
    let port: Option<u16> = match port {
        Some(v) => Some(v.parse().map_err(|_| anyhow::anyhow!("invalid port: {v}"))?),
        None => None,
    };
    let cfg = agora_core::config::Config::load(data_dir)?;
    cfg.update(|c| {
        if let Some(b) = bind {
            c.bind = b;
        }
        if let Some(p) = port {
            c.port = p;
        }
        if let Some(v) = google_id {
            c.google_client_id = v;
        }
        if let Some(v) = google_secret {
            c.google_client_secret = v;
        }
        if let Some(v) = google_emails {
            c.google_allowed_emails = v
                .split(',')
                .map(|e| e.trim().to_lowercase())
                .filter(|e| !e.is_empty())
                .collect();
        }
        if let Some(v) = apple_emails {
            c.apple_allowed_emails = v
                .split(',')
                .map(|e| e.trim().to_lowercase())
                .filter(|e| !e.is_empty())
                .collect();
        }
        if let Some(v) = apple_bundle_id {
            c.apple_bundle_id = v.trim().to_string();
        }
        if let Some(v) = public_url {
            c.public_url = v.trim_end_matches('/').to_string();
        }
        if let Some(v) = admin_login_enabled {
            c.admin_login_enabled = v;
        }
        if let Some(v) = trusted_proxy_header {
            c.trusted_proxy_header = v;
        }
        if let Some(v) = hsts {
            c.hsts = v;
        }
    });
    Ok(())
}

/// `AGORA_TRUSTED_PROXY_HEADER` → the header name to store. Unset → no
/// change; empty, `off` or `none` → clear (back to the socket peer).
/// An invalid header name is warned about and stored as disabled.
fn trusted_proxy_header_override(value: Option<String>) -> Option<String> {
    value.map(|v| {
        let v = v.trim().to_ascii_lowercase();
        if v.is_empty() || v == "off" || v == "none" {
            return String::new();
        }
        // RFC 9110 field-name = token (what http::HeaderName accepts).
        let is_token = v
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b));
        if !is_token {
            tracing::warn!(
                "AGORA_TRUSTED_PROXY_HEADER={v:?} is not a valid header name; \
                 per-visitor rate limiting stays disabled"
            );
            return String::new();
        }
        v
    })
}

fn parse_bool_override(name: &str, value: Option<String>) -> anyhow::Result<Option<bool>> {
    value
        .map(|value| match value.trim().to_ascii_lowercase().as_str() {
            "true" | "1" | "yes" | "on" => Ok(true),
            "false" | "0" | "no" | "off" => Ok(false),
            _ => anyhow::bail!(
                "invalid boolean for {name}: {value}; expected true/false, 1/0, yes/no, or on/off"
            ),
        })
        .transpose()
}

#[cfg(test)]
mod tests {
    use super::{parse_bool_override, trusted_proxy_header_override};

    #[test]
    fn trusted_proxy_header_override_can_set_and_clear() {
        assert_eq!(trusted_proxy_header_override(None), None);
        assert_eq!(trusted_proxy_header_override(Some(" X-Real-IP ".into())), Some("x-real-ip".into()));
        for clear in ["", "  ", "off", "NONE", "x real ip", "x-real-ip:"] {
            assert_eq!(trusted_proxy_header_override(Some(clear.into())), Some(String::new()), "{clear:?}");
        }
    }

    #[test]
    fn admin_login_env_override_accepts_only_booleans() {
        assert_eq!(parse_bool_override("FLAG", None).unwrap(), None);
        assert_eq!(parse_bool_override("FLAG", Some(" true ".into())).unwrap(), Some(true));
        assert_eq!(parse_bool_override("FLAG", Some("FALSE".into())).unwrap(), Some(false));
        for value in ["1", "yes", "ON"] {
            assert_eq!(parse_bool_override("FLAG", Some(value.into())).unwrap(), Some(true));
        }
        for value in ["0", "no", "OFF"] {
            assert_eq!(parse_bool_override("FLAG", Some(value.into())).unwrap(), Some(false));
        }
        assert!(parse_bool_override("FLAG", Some("maybe".into())).is_err());
    }
}
