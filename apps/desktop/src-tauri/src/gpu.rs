//! Cloud GPU machines (desktop only), for `tauriGpu` in `@astra/client`. The work is in `astra-gpu`: it rents
//! a machine from Lambda, Glows.AI or Google Cloud, and the webview then adds the machine's address as an SSH
//! host (`ssh.rs`), which makes it a runner node.
//!
//! Lambda and Glows.AI keys live in the OS keychain. The webview may save one or forget it, and is told
//! whether one is saved; no command returns a key, and a key is only ever sent to its own provider. Google
//! Cloud goes through your own `gcloud` and its sign-in, so there is no Google credential here at all.

use std::sync::Arc;

use astra_gpu::{
    Gcloud, Glows, Image, Instance, Lambda, Launch, Offer, OfferQuery, Provider, ProviderStatus,
};
use tauri::{AppHandle, Manager, State};
use tokio::sync::Mutex;

/// Keychain service shared with the app's other secrets (`secrets.rs`).
const SERVICE: &str = "ai.mindify.astra";

/// The longest key accepted; both providers' keys are far shorter.
const MAX_KEY_CHARS: usize = 512;

#[derive(Default)]
pub struct Gpu {
    /// The Lambda client for the saved key. Kept between commands because it spaces its own requests out to
    /// stay under Lambda's rate limit, which only works when every command shares one.
    lambda: Mutex<Option<(String, Arc<Lambda>)>>,
}

/// The keychain entry a provider's key is saved under, or why it has none.
fn key_entry_name(provider: Provider) -> Result<&'static str, String> {
    match provider {
        Provider::Lambda => Ok("gpu_lambda_api_key"),
        Provider::Glows => Ok("gpu_glows_token"),
        Provider::Gcp => {
            Err("Google Cloud signs in through gcloud, so there is no key to save.".into())
        }
    }
}

/// A key as it is saved: trimmed, one printable word. `Ok(None)` forgets the saved key.
fn clean_key(key: &str) -> Result<Option<&str>, String> {
    let key = key.trim();
    if key.is_empty() {
        return Ok(None);
    }
    if key.chars().count() > MAX_KEY_CHARS || !key.chars().all(|c| c.is_ascii_graphic()) {
        // Never echo what was typed: it may be most of a real key.
        return Err(
            "That does not look like a key: it has spaces or other characters a key cannot have."
                .into(),
        );
    }
    Ok(Some(key))
}

fn entry(provider: Provider) -> Result<keyring::Entry, String> {
    keyring::Entry::new(SERVICE, key_entry_name(provider)?).map_err(|e| e.to_string())
}

/// The saved key, or `None` when there is none. The keychain can block (it may ask to be unlocked), so this
/// runs off the async runtime's workers.
async fn saved_key(provider: Provider) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || match entry(provider)?.get_password() {
        Ok(key) => Ok(Some(key.trim().to_string()).filter(|k| !k.is_empty())),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(format!("Could not read this machine's keychain: {e}")),
    })
    .await
    .map_err(|e| e.to_string())?
}

async fn required_key(provider: Provider) -> Result<String, String> {
    saved_key(provider)
        .await?
        .ok_or_else(|| astra_gpu::GpuError::NeedsKey(provider).to_string())
}

impl Gpu {
    async fn lambda(&self) -> Result<Arc<Lambda>, String> {
        let key = required_key(Provider::Lambda).await?;
        let mut slot = self.lambda.lock().await;
        if let Some((saved, client)) = slot.as_ref()
            && *saved == key
        {
            return Ok(client.clone());
        }
        let client = Arc::new(Lambda::new(&key).map_err(|e| e.to_string())?);
        *slot = Some((key, client.clone()));
        Ok(client)
    }
}

async fn glows() -> Result<Glows, String> {
    Glows::new(&required_key(Provider::Glows).await?).map_err(|e| e.to_string())
}

/// Your SSH public key, which the provider puts on a machine so that `ssh` can sign in to it.
fn public_key(app: &AppHandle) -> Result<String, String> {
    let home = app.path().home_dir().map_err(|e| e.to_string())?;
    astra_gpu::public_key(&home)
        .map(|(_, key)| key)
        .map_err(|e| e.to_string())
}

/// A path as the screen shows it: under `~` when it is in your home directory.
fn shown(home: &std::path::Path, path: &std::path::Path) -> String {
    match path.strip_prefix(home) {
        Ok(rest) => format!("~/{}", rest.display()).replace('\\', "/"),
        Err(_) => path.display().to_string(),
    }
}

/// Where your SSH public key is (`~/.ssh/id_ed25519.pub`), or `None` when this machine has none: then a
/// rented machine could not be signed in to, and the screen offers to create one.
#[tauri::command]
pub fn gpu_ssh_key(app: AppHandle) -> Result<Option<String>, String> {
    let home = app.path().home_dir().map_err(|e| e.to_string())?;
    Ok(astra_gpu::public_key(&home)
        .ok()
        .map(|(path, _)| shown(&home, &path)))
}

/// Creates `~/.ssh/id_ed25519` (no passphrase) when you have no SSH key, and says where its public half is.
/// A key that is already there is never replaced.
#[tauri::command]
pub async fn gpu_ssh_key_create(app: AppHandle) -> Result<String, String> {
    let home = app.path().home_dir().map_err(|e| e.to_string())?;
    let (path, _) = tauri::async_runtime::spawn_blocking({
        let home = home.clone();
        move || astra_gpu::create_key(&home)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())?;
    Ok(shown(&home, &path))
}

/// This machine's user name, which Google Cloud makes the machine's user too.
fn local_user() -> String {
    std::env::var("USER")
        .or_else(|_| std::env::var("USERNAME"))
        .unwrap_or_default()
}

/// Whether each provider can be used now, in the order the screen lists them.
#[tauri::command]
pub async fn gpu_providers() -> Result<Vec<ProviderStatus>, String> {
    let lambda = saved_key(Provider::Lambda).await?.is_some();
    let glows = saved_key(Provider::Glows).await?.is_some();
    Ok(vec![
        ProviderStatus::keyed(Provider::Lambda, lambda),
        Gcloud::new().status().await,
        ProviderStatus::keyed(Provider::Glows, glows),
    ])
}

/// Saves a provider's key in this machine's keychain; an empty key forgets it.
#[tauri::command]
pub async fn gpu_key_set(
    gpu: State<'_, Gpu>,
    provider: Provider,
    key: String,
) -> Result<(), String> {
    // Checked before the keychain is touched, so Google Cloud is refused whatever was typed.
    key_entry_name(provider)?;
    let key = clean_key(&key)?.map(str::to_string);
    tauri::async_runtime::spawn_blocking(move || {
        let entry = entry(provider)?;
        match key {
            // Keychain errors do not contain the key, and nothing here formats it.
            Some(key) => entry.set_password(&key).map_err(|e| e.to_string()),
            None => match entry.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
                Err(e) => Err(e.to_string()),
            },
        }
    })
    .await
    .map_err(|e| e.to_string())??;
    if provider == Provider::Lambda {
        *gpu.lambda.lock().await = None;
    }
    Ok(())
}

/// What a provider rents. `query` picks the machine kind and the image they boot (Glows.AI); the other
/// providers rent fixed GPU machines and ignore it.
#[tauri::command]
pub async fn gpu_offers(
    gpu: State<'_, Gpu>,
    provider: Provider,
    query: Option<OfferQuery>,
) -> Result<Vec<Offer>, String> {
    let query = query.unwrap_or_default();
    match provider {
        Provider::Lambda => gpu.lambda().await?.offers().await,
        Provider::Glows => glows().await?.offers(&query).await,
        Provider::Gcp => Gcloud::new().offers().await,
    }
    .map_err(|e| e.to_string())
}

/// The images and snapshots a machine can boot. Only Glows.AI lets you choose; the others list none.
#[tauri::command]
pub async fn gpu_images(provider: Provider) -> Result<Vec<Image>, String> {
    match provider {
        Provider::Glows => glows().await?.images().await.map_err(|e| e.to_string()),
        Provider::Lambda | Provider::Gcp => Ok(Vec::new()),
    }
}

fn no_images(provider: Provider) -> String {
    format!(
        "{} boots its own image: there is none to add or remove.",
        provider.name()
    )
}

/// Adds a container image by its registry link (Glows.AI).
#[tauri::command]
pub async fn gpu_image_add(provider: Provider, link: String) -> Result<Image, String> {
    match provider {
        Provider::Glows => glows()
            .await?
            .add_image(&link)
            .await
            .map_err(|e| e.to_string()),
        Provider::Lambda | Provider::Gcp => Err(no_images(provider)),
    }
}

/// Deletes an image you added (Glows.AI).
#[tauri::command]
pub async fn gpu_image_remove(provider: Provider, id: String) -> Result<(), String> {
    match provider {
        Provider::Glows => glows()
            .await?
            .remove_image(&id)
            .await
            .map_err(|e| e.to_string()),
        Provider::Lambda | Provider::Gcp => Err(no_images(provider)),
    }
}

#[tauri::command]
pub async fn gpu_instances(
    gpu: State<'_, Gpu>,
    provider: Provider,
) -> Result<Vec<Instance>, String> {
    match provider {
        Provider::Lambda => gpu.lambda().await?.instances().await,
        Provider::Glows => glows().await?.instances().await,
        Provider::Gcp => Gcloud::new().instances(&local_user()).await,
    }
    .map_err(|e| e.to_string())
}

/// Rents a machine, which bills from now. Every provider is given your SSH public key; on Glows.AI it is
/// optional, and without one the keys already on your Glows.AI account are used.
#[tauri::command]
pub async fn gpu_launch(
    app: AppHandle,
    gpu: State<'_, Gpu>,
    request: Launch,
) -> Result<Instance, String> {
    match request.provider {
        Provider::Lambda => {
            let key = public_key(&app)?;
            gpu.lambda().await?.launch(&request, &key).await
        }
        Provider::Glows => {
            let key = public_key(&app).ok();
            glows().await?.launch(&request, key.as_deref()).await
        }
        Provider::Gcp => {
            let key = public_key(&app)?;
            Gcloud::new().launch(&request, &local_user(), &key).await
        }
    }
    .map_err(|e| e.to_string())
}

/// Terminates a machine for good: its disk is deleted and billing stops.
#[tauri::command]
pub async fn gpu_terminate(
    gpu: State<'_, Gpu>,
    provider: Provider,
    id: String,
) -> Result<(), String> {
    match provider {
        Provider::Lambda => gpu.lambda().await?.terminate(&id).await,
        Provider::Glows => glows().await?.terminate(&id).await,
        Provider::Gcp => Gcloud::new().terminate(&id).await,
    }
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_key_providers_have_a_keychain_entry() {
        assert_eq!(
            key_entry_name(Provider::Lambda).unwrap(),
            "gpu_lambda_api_key"
        );
        assert_eq!(key_entry_name(Provider::Glows).unwrap(), "gpu_glows_token");
        assert!(key_entry_name(Provider::Gcp).is_err());
    }

    #[test]
    fn a_key_is_one_printable_word() {
        assert_eq!(
            clean_key("  secret_abc.123  ").unwrap(),
            Some("secret_abc.123")
        );
        assert_eq!(clean_key("   ").unwrap(), None);
        for bad in [
            "two words",
            "line\nbreak",
            "tab\tbed",
            "ключ",
            &"k".repeat(MAX_KEY_CHARS + 1),
        ] {
            let err = clean_key(bad).unwrap_err();
            // The refusal never repeats what was typed.
            assert!(!err.contains(bad), "{err}");
        }
    }
}
