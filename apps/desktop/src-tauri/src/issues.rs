//! Issue trackers for Mission Control (desktop only), for `tauriIssues` in `@astra/client`. The work is in
//! `astra-issues`: it lists issues from GitHub, Linear, Jira and Asana, comments on one and moves one on.
//!
//! Keys live in the OS keychain. The webview may save one or forget it, and is told whose it is; no command
//! returns a key. GitHub has no key of its own here: it is the app's GitHub sign-in, which only `github.rs` changes.

use astra_issues::{
    Account, Client, Credential, Issue, IssueList, IssuesError, Scope, Stage, Tracker,
};
use serde::{Deserialize, Serialize};

/// Keychain service shared with the app's other secrets (`secrets.rs`).
const SERVICE: &str = "ai.mindify.astra";
/// The longest key accepted; Atlassian's are the longest, at about 200.
const MAX_KEY_CHARS: usize = 1024;

/// What one keychain entry holds: the key, and whose it is, so opening the screen asks nobody.
#[derive(Serialize, Deserialize)]
struct Saved {
    credential: Credential,
    account: Account,
}

/// `@astra/client` `TrackerStatus`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackerStatus {
    tracker: Tracker,
    connected: bool,
    account: Option<Account>,
}

/// `@astra/client` `TrackerCredential`.
#[derive(Deserialize)]
pub struct NewCredential {
    token: String,
    site: Option<String>,
    email: Option<String>,
}

fn entry(tracker: Tracker) -> Result<keyring::Entry, String> {
    let name = match tracker {
        Tracker::Github => return Err(uses_sign_in()),
        Tracker::Linear => "issues_linear",
        Tracker::Jira => "issues_jira",
        Tracker::Asana => "issues_asana",
    };
    keyring::Entry::new(SERVICE, name).map_err(|e| e.to_string())
}

fn uses_sign_in() -> String {
    "GitHub Issues uses this app's GitHub sign-in.".into()
}

/// A key as it is saved: trimmed, one printable word. The refusal never repeats what was typed.
fn clean_key(key: &str) -> Result<String, String> {
    let key = key.trim();
    if key.is_empty()
        || key.chars().count() > MAX_KEY_CHARS
        || !key.chars().all(|c| c.is_ascii_graphic())
    {
        return Err(
            "That does not look like a key: it is empty, or has characters a key cannot have."
                .into(),
        );
    }
    Ok(key.to_string())
}

/// The keychain can block (it may ask to be unlocked), so it is used off the async runtime's workers.
async fn keychain<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| e.to_string())?
}

async fn saved(tracker: Tracker) -> Result<Option<Saved>, String> {
    keychain(move || match entry(tracker)?.get_password() {
        // An entry that cannot be read is as good as none: connecting again replaces it.
        Ok(text) => Ok(serde_json::from_str(&text).ok()),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(format!("Could not read this machine's keychain: {e}")),
    })
    .await
}

async fn client(tracker: Tracker) -> Result<Client, String> {
    let credential = if tracker == Tracker::Github {
        keychain(|| Ok(crate::github_token::get()))
            .await?
            .map(Credential::token)
    } else {
        saved(tracker).await?.map(|s| s.credential)
    };
    let credential = credential.ok_or_else(|| IssuesError::NotConnected(tracker).to_string())?;
    Client::new(tracker, credential).map_err(|e| e.to_string())
}

/// Which trackers are connected, in the order the screen lists them. Asks the keychain only.
#[tauri::command]
pub async fn issues_trackers(
    state: tauri::State<'_, crate::AppState>,
) -> Result<Vec<TrackerStatus>, String> {
    let login = crate::read_settings(&state.root).github.map(|g| g.login);
    let mut out = Vec::with_capacity(Tracker::ALL.len());
    for tracker in Tracker::ALL {
        out.push(if tracker == Tracker::Github {
            let connected = keychain(|| Ok(crate::github_token::get())).await?.is_some();
            TrackerStatus {
                tracker,
                connected,
                account: login
                    .clone()
                    .filter(|_| connected)
                    .map(|name| Account { name, place: None }),
            }
        } else {
            let account = saved(tracker).await?.map(|s| s.account);
            TrackerStatus {
                tracker,
                connected: account.is_some(),
                account,
            }
        });
    }
    Ok(out)
}

/// Checks a key with its tracker, then saves it in this machine's keychain.
#[tauri::command]
pub async fn issues_connect(
    tracker: Tracker,
    credential: NewCredential,
) -> Result<TrackerStatus, String> {
    if tracker == Tracker::Github {
        return Err(uses_sign_in());
    }
    let credential = Credential {
        token: clean_key(&credential.token)?,
        site: credential.site,
        email: credential.email.map(|e| e.trim().to_string()),
        cloud_id: None,
    };
    let (credential, account) = Client::connect(tracker, credential)
        .await
        .map_err(|e| e.to_string())?;
    let text = serde_json::to_string(&Saved {
        credential,
        account: account.clone(),
    })
    .map_err(|_| "The key could not be saved.".to_string())?;
    // Keychain errors do not contain the key, and nothing here formats it.
    keychain(move || {
        entry(tracker)?
            .set_password(&text)
            .map_err(|e| e.to_string())
    })
    .await?;
    Ok(TrackerStatus {
        tracker,
        connected: true,
        account: Some(account),
    })
}

/// Forgets a tracker's key.
#[tauri::command]
pub async fn issues_disconnect(tracker: Tracker) -> Result<(), String> {
    keychain(move || match entry(tracker)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    })
    .await
}

#[tauri::command]
pub async fn issues_list(tracker: Tracker, scope: Scope) -> Result<IssueList, String> {
    client(tracker)
        .await?
        .list(scope)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn issues_get(tracker: Tracker, id: String) -> Result<Issue, String> {
    client(tracker)
        .await?
        .get(&id)
        .await
        .map_err(|e| e.to_string())
}

/// Posts a comment on the tracker, as the person whose key it is.
#[tauri::command]
pub async fn issues_comment(tracker: Tracker, id: String, body: String) -> Result<(), String> {
    client(tracker)
        .await?
        .comment(&id, &body)
        .await
        .map_err(|e| e.to_string())
}

/// Moves an issue on to started or done on the tracker.
#[tauri::command]
pub async fn issues_advance(tracker: Tracker, id: String, to: Stage) -> Result<Issue, String> {
    client(tracker)
        .await?
        .advance(&id, to)
        .await
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_key_is_one_printable_word() {
        assert_eq!(clean_key("  lin_api_1  ").unwrap(), "lin_api_1");
        for bad in ["", "two words", "line\nbreak", "ключ"] {
            assert!(clean_key(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn githubs_sign_in_is_not_changed_from_here() {
        assert!(entry(Tracker::Github).is_err());
    }
}
