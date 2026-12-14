//! The Astra agent that runs on OpenCode: `opencode acp`, an Agent Client Protocol server, started and set up
//! by the runner node itself.
//!
//! Its model provider is Anthropic, either straight to Anthropic with the person's own key, or through Astra's
//! metered gateway on the relay with a short-lived token (see `crate::gateway`).
//!
//! The whole setup goes in through `OPENCODE_CONFIG_CONTENT`, which wins over the person's global OpenCode
//! config and over a repository's own `opencode.json`. Without it a repository could point the provider's base
//! URL somewhere else and collect the key, so it is always set and project config is turned off as well.
//! OpenCode's data and state live under the node's data directory, so the agent never reads credentials the
//! person stored in their own OpenCode. `HOME` and the other XDG directories are left alone: the agent's
//! shell commands inherit the environment, and git and gh need their config.
//!
//! Neither the key, the token nor the config content is ever logged.

use std::fmt;
use std::path::{Path, PathBuf};

use serde_json::json;
use tokio::sync::mpsc;

use super::*;
use crate::gateway::{GatewayAccess, LlmGateway, SIGN_IN};
use crate::secrets::names::ANTHROPIC_API_KEY;

/// The model used when the agent names none, or one that is not offered.
pub const DEFAULT_MODEL: &str = "claude-sonnet-5-5";
/// The models the Astra agent may run on.
pub const MODELS: [&str; 3] = [DEFAULT_MODEL, "claude-opus-5-5", "claude-haiku-5-5"];

/// What a person reads when OpenCode is not on the machine.
pub const NOT_INSTALLED: &str = "OpenCode is not installed on this machine. Install it with \
                                `curl -fsSL https://opencode.ai/v2/install | bash`, or use the Astra desktop app, \
                                which includes it.";

/// Runs `opencode acp` as the Astra agent.
pub struct OpencodeAdapter {
    /// One of [`MODELS`]; `None` is [`DEFAULT_MODEL`].
    pub model: Option<String>,
}

/// What the agent pays for its model with.
#[derive(Clone, PartialEq, Eq)]
pub enum Credentials {
    /// The person's own Anthropic key, sent straight to Anthropic.
    OwnKey(String),
    /// Astra credit: the relay's gateway and a short-lived token for it.
    Gateway(GatewayAccess),
}

impl fmt::Debug for Credentials {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // Never the key or the token.
        f.write_str(match self {
            Credentials::OwnKey(_) => "OwnKey(…)",
            Credentials::Gateway(_) => "Gateway(…)",
        })
    }
}

/// The OpenCode binary to run: the configured one if it is there, else the one on `PATH`, else where
/// OpenCode's install script puts it.
pub fn resolve_opencode(configured: Option<&Path>) -> Result<PathBuf, String> {
    resolve_with(
        configured,
        || which::which("opencode").ok(),
        std::env::home_dir(),
    )
}

fn resolve_with(
    configured: Option<&Path>,
    on_path: impl FnOnce() -> Option<PathBuf>,
    home: Option<PathBuf>,
) -> Result<PathBuf, String> {
    if let Some(path) = configured.filter(|p| p.is_file()) {
        return Ok(path.to_path_buf());
    }
    if let Some(path) = on_path() {
        return Ok(path);
    }
    let name = if cfg!(windows) {
        "opencode.exe"
    } else {
        "opencode"
    };
    home.map(|h| h.join(".opencode").join("bin").join(name))
        .filter(|p| p.is_file())
        .ok_or_else(|| NOT_INSTALLED.to_string())
}

/// The person's own Anthropic key on this node, if there is one.
fn own_key(secrets: &dyn SecretStore) -> Option<String> {
    secrets
        .get(ANTHROPIC_API_KEY)
        .map(|k| k.trim().to_string())
        .filter(|k| !k.is_empty())
}

/// Whether the Astra agent could start right now: OpenCode is installed, and there is a key of the person's
/// own or Astra credit to run on. Err is a plain sentence for the person.
pub async fn check(
    configured: Option<&Path>,
    secrets: &dyn SecretStore,
    gateway: Option<&dyn LlmGateway>,
) -> Result<(), String> {
    resolve_opencode(configured)?;
    if own_key(secrets).is_some() {
        return Ok(());
    }
    match gateway {
        Some(gateway) => gateway.check().await,
        None => Err(SIGN_IN.into()),
    }
}

/// OpenCode's config for one session, as JSON: the model, Anthropic as the only provider it may use, and how
/// to reach it. Holds the key or the token, so it goes into the child's environment and nowhere else.
fn config_content(model: Option<&str>, access: &Credentials) -> String {
    let model = model
        .map(str::trim)
        .filter(|m| MODELS.contains(m))
        .unwrap_or(DEFAULT_MODEL);
    let settings = match access {
        // No base URL: straight to Anthropic.
        Credentials::OwnKey(key) => json!({"apiKey": key}),
        Credentials::Gateway(access) => {
            json!({"baseURL": access.base_url, "apiKey": access.token})
        }
    };
    json!({
        "model": format!("anthropic/{model}"),
        "update": "disable",
        "providers": {"anthropic": {"settings": settings}},
        "policies": [
            {"action": "provider.use", "resource": "*", "effect": "deny"},
            {"action": "provider.use", "resource": "anthropic", "effect": "allow"},
        ],
    })
    .to_string()
}

/// What is added to the child's environment. Makes OpenCode's own data and state directories under the
/// node's data directory.
fn environment(
    model: Option<&str>,
    access: &Credentials,
    data_dir: &Path,
) -> Result<Vec<(String, String)>, String> {
    // Absolute: the child starts in the worktree, not here.
    let root = std::path::absolute(data_dir)
        .unwrap_or_else(|_| data_dir.to_path_buf())
        .join("opencode");
    let (data, state) = (root.join("data"), root.join("state"));
    for dir in [&data, &state] {
        std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    }
    let path = |p: PathBuf| p.to_string_lossy().into_owned();
    Ok(vec![
        (
            "OPENCODE_CONFIG_CONTENT".into(),
            config_content(model, access),
        ),
        ("OPENCODE_DISABLE_PROJECT_CONFIG".into(), "1".into()),
        ("OPENCODE_DISABLE_AUTOUPDATE".into(), "1".into()),
        ("XDG_DATA_HOME".into(), path(data)),
        ("XDG_STATE_HOME".into(), path(state)),
    ])
}

/// Starts `opencode acp` with its setup and speaks ACP to it.
fn launch(
    program: PathBuf,
    model: Option<&str>,
    access: &Credentials,
    ctx: AgentContext,
) -> Result<AgentSession, AdapterError> {
    ctx.logs.push(match access {
        Credentials::Gateway(_) => "Astra agent on Astra credit",
        Credentials::OwnKey(_) => "Astra agent on your Anthropic key",
    });
    let env = environment(model, access, &ctx.data_dir).map_err(AdapterError::Other)?;
    acp::start_resolved(program, vec!["acp".into()], env, "OpenCode".into(), ctx)
}

impl AgentAdapter for OpencodeAdapter {
    fn start(&self, ctx: AgentContext) -> Result<AgentSession, AdapterError> {
        let program = resolve_opencode(ctx.opencode_bin.as_deref()).map_err(AdapterError::Other)?;
        // Decided now, for this session: the person's own key when there is one, else Astra credit.
        if let Some(key) = own_key(ctx.secrets.as_ref()) {
            return launch(
                program,
                self.model.as_deref(),
                &Credentials::OwnKey(key),
                ctx,
            );
        }
        let Some(gateway) = ctx.llm_gateway.clone() else {
            return Err(AdapterError::Other(SIGN_IN.into()));
        };
        // The gateway token comes from the relay, so the session is handed back at once and the agent starts
        // behind it. A failure is reported the way a running agent reports one.
        let (ctl_tx, mut ctl_rx) = mpsc::unbounded_channel();
        let (ev_tx, ev_rx) = mpsc::unbounded_channel();
        let model = self.model.clone();
        tokio::spawn(async move {
            // Messages sent while the relay answers wait for the agent. A cancel ends it here.
            let mut waiting = Vec::new();
            let mut asked = gateway.access();
            let access = loop {
                tokio::select! {
                    access = &mut asked => break access,
                    control = ctl_rx.recv() => match control {
                        Some(AgentControl::Message(m)) => waiting.push(m),
                        Some(AgentControl::Pause | AgentControl::Resume) => {}
                        Some(AgentControl::Cancel) | None => {
                            let _ = ev_tx.send(AgentEvent::Exited);
                            return;
                        }
                    },
                }
            };
            drop(asked);
            let started = access.and_then(|access| {
                launch(
                    program,
                    model.as_deref(),
                    &Credentials::Gateway(access),
                    ctx,
                )
                .map_err(|e| e.to_string())
            });
            let AgentSession {
                control,
                mut events,
            } = match started {
                Ok(session) => session,
                Err(e) => {
                    let _ = ev_tx.send(AgentEvent::Error(e));
                    let _ = ev_tx.send(AgentEvent::Exited);
                    return;
                }
            };
            for m in waiting {
                let _ = control.send(AgentControl::Message(m));
            }
            // From here on, pass everything through both ways.
            let mut control = Some(control);
            loop {
                tokio::select! {
                    event = events.recv() => match event {
                        Some(event) => {
                            if ev_tx.send(event).is_err() {
                                break;
                            }
                        }
                        None => break,
                    },
                    sent = ctl_rx.recv(), if control.is_some() => match sent {
                        Some(sent) => {
                            if let Some(to) = &control {
                                let _ = to.send(sent);
                            }
                        }
                        // Nobody holds the session any more: letting go of the agent's control ends it.
                        None => control = None,
                    },
                }
            }
        });
        Ok(AgentSession {
            control: ctl_tx,
            events: ev_rx,
        })
    }
}

#[cfg(test)]
mod tests {
    use serde_json::Value;

    use super::*;

    fn config(model: Option<&str>, access: &Credentials) -> Value {
        serde_json::from_str(&config_content(model, access)).expect("config is JSON")
    }

    fn gateway() -> Credentials {
        Credentials::Gateway(GatewayAccess {
            base_url: "https://relay.test/v1/llm/anthropic/v1".into(),
            token: "gw-token".into(),
        })
    }

    #[test]
    fn the_default_model_is_used_when_none_or_an_unknown_one_is_named() {
        let own = Credentials::OwnKey("sk-own".into());
        let default = format!("anthropic/{DEFAULT_MODEL}");
        assert_eq!(config(None, &own)["model"], default);
        assert_eq!(config(Some(""), &own)["model"], default);
        assert_eq!(config(Some("gpt-x"), &own)["model"], default);
        assert_eq!(
            config(Some("anthropic/claude-opus-5-5"), &own)["model"],
            default
        );
        for model in MODELS {
            assert_eq!(
                config(Some(model), &own)["model"],
                format!("anthropic/{model}")
            );
        }
    }

    #[test]
    fn an_own_key_goes_straight_to_anthropic() {
        let c = config(None, &Credentials::OwnKey("sk-own".into()));
        let settings = &c["providers"]["anthropic"]["settings"];
        assert_eq!(settings["apiKey"], "sk-own");
        assert!(settings.get("baseURL").is_none(), "{settings}");
    }

    #[test]
    fn astra_credit_goes_through_the_gateway_with_its_token() {
        let c = config(None, &gateway());
        let settings = &c["providers"]["anthropic"]["settings"];
        assert_eq!(
            settings["baseURL"],
            "https://relay.test/v1/llm/anthropic/v1"
        );
        assert_eq!(settings["apiKey"], "gw-token");
    }

    #[test]
    fn only_anthropic_may_be_used_and_updates_are_off() {
        for access in [gateway(), Credentials::OwnKey("sk-own".into())] {
            let c = config(None, &access);
            assert_eq!(c["update"], "disable");
            assert_eq!(
                c["policies"],
                json!([
                    {"action": "provider.use", "resource": "*", "effect": "deny"},
                    {"action": "provider.use", "resource": "anthropic", "effect": "allow"}
                ])
            );
            let providers = c["providers"].as_object().expect("providers");
            assert_eq!(providers.keys().collect::<Vec<_>>(), ["anthropic"]);
        }
    }

    #[test]
    fn credentials_do_not_print_their_secret() {
        assert!(!format!("{:?}", gateway()).contains("gw-token"));
        assert!(!format!("{:?}", Credentials::OwnKey("sk-own".into())).contains("sk-own"));
    }

    #[test]
    fn the_environment_sets_up_opencode_under_the_data_directory() {
        let tmp = tempfile::tempdir().expect("tmp");
        let env = environment(None, &gateway(), tmp.path()).expect("environment");
        let get = |name: &str| {
            env.iter()
                .find(|(k, _)| k == name)
                .map(|(_, v)| v.clone())
                .unwrap_or_else(|| panic!("{name} is not set"))
        };
        assert_eq!(get("OPENCODE_DISABLE_PROJECT_CONFIG"), "1");
        assert_eq!(get("OPENCODE_DISABLE_AUTOUPDATE"), "1");
        let (data, state) = (get("XDG_DATA_HOME"), get("XDG_STATE_HOME"));
        assert_eq!(Path::new(&data), tmp.path().join("opencode").join("data"));
        assert_eq!(Path::new(&state), tmp.path().join("opencode").join("state"));
        assert!(Path::new(&data).is_dir() && Path::new(&state).is_dir());
        let names: Vec<&str> = env.iter().map(|(k, _)| k.as_str()).collect();
        for kept in ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"] {
            assert!(!names.contains(&kept), "{kept} must be left alone");
        }
    }

    #[test]
    fn the_binary_is_the_configured_one_then_path_then_the_install_location() {
        let tmp = tempfile::tempdir().expect("tmp");
        let configured = tmp.path().join("bundled-opencode");
        std::fs::write(&configured, "").expect("write");
        let on_path = || Some(PathBuf::from("/usr/bin/opencode"));
        assert_eq!(
            resolve_with(Some(&configured), on_path, None),
            Ok(configured.clone())
        );
        // A configured path that is not there falls through.
        let missing = tmp.path().join("missing");
        assert_eq!(
            resolve_with(Some(&missing), on_path, None),
            Ok(PathBuf::from("/usr/bin/opencode"))
        );
        let home = tmp.path().join("home");
        let name = if cfg!(windows) {
            "opencode.exe"
        } else {
            "opencode"
        };
        let installed = home.join(".opencode").join("bin").join(name);
        std::fs::create_dir_all(installed.parent().expect("parent")).expect("mkdir");
        std::fs::write(&installed, "").expect("write");
        assert_eq!(
            resolve_with(None, || None, Some(home.clone())),
            Ok(installed)
        );
        assert_eq!(
            resolve_with(Some(&missing), || None, Some(tmp.path().join("nobody"))),
            Err(NOT_INSTALLED.to_string())
        );
        assert_eq!(
            resolve_with(None, || None, None),
            Err(NOT_INSTALLED.to_string())
        );
        assert_eq!(
            NOT_INSTALLED,
            "OpenCode is not installed on this machine. Install it with `curl -fsSL https://opencode.ai/v2/install | bash`, or use the Astra desktop app, which includes it."
        );
    }
}
