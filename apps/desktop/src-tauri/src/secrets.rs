//! Agent keys typed into the Connect screen, saved in the OS keychain where this machine's runner node reads
//! them (`KeyringSecrets` under the same service). The webview may set a key or ask whether one is saved; no
//! command ever returns a key. Phones run no agents, so they keep none.

/// Keychain service shared with the runtime's secret store (`astra-node`).
#[cfg(not(any(target_os = "ios", target_os = "android")))]
const SERVICE: &str = "ai.mindify.astra";

/// The secret names the webview may write. Anything else (the GitHub token, other agents' keys) is refused.
const ALLOWED: &[&str] = &["viorant_run_key"];

fn check_name(name: &str) -> Result<(), String> {
    if ALLOWED.contains(&name) {
        Ok(())
    } else {
        Err(format!("unknown agent secret {name}"))
    }
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
fn entry(name: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(SERVICE, name).map_err(|e| e.to_string())
}

/// Saves an agent key on this machine; an empty value forgets it.
#[tauri::command]
pub fn agent_secret_set(name: String, value: String) -> Result<(), String> {
    check_name(&name)?;
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    {
        let value = value.trim();
        let e = entry(&name)?;
        if value.is_empty() {
            return match e.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
                Err(err) => Err(err.to_string()),
            };
        }
        // Never echo the key: keychain errors don't contain it, and nothing here formats it.
        e.set_password(value).map_err(|err| err.to_string())
    }
    #[cfg(any(target_os = "ios", target_os = "android"))]
    {
        let _ = value;
        Err("Agent keys are kept on desktop runner nodes only".into())
    }
}

/// Whether an agent key is saved on this machine (never the key itself).
#[tauri::command]
pub fn agent_secret_has(name: String) -> Result<bool, String> {
    check_name(&name)?;
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    {
        Ok(entry(&name)?
            .get_password()
            .is_ok_and(|v| !v.trim().is_empty()))
    }
    #[cfg(any(target_os = "ios", target_os = "android"))]
    {
        Ok(false)
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn only_allowlisted_names() {
        assert!(super::check_name("viorant_run_key").is_ok());
        assert!(super::check_name("github").is_err());
        assert!(super::check_name("anthropic_api_key").is_err());
    }
}
