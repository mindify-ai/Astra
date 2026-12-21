# Updating Astra from inside the app

People never have to go back to the website for a new installer. When a newer Astra is ready, a banner under the
header says so, with **Update now**, **What's new** and **Later**. **Settings › About › Updates** shows the same
thing with **Check for updates**, and so does the command palette (⌘K / Ctrl+K: "Check for updates", "Update Astra
to …"). Updating replaces the whole app at once, its screens and features with the core under them.

| App     | How it notices                                                                                        | What **Update now** does                                                               |
| ------- | ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Desktop | `latest.json` on the newest GitHub release, 5 s after start, every 4 h, and on returning after 30 min | Downloads the release for this platform, verifies its signature, installs it, restarts |
| Web     | `/version.json` of the deployed build, 5 s after load, every 10 min, and on returning after 2 min     | Reloads the page onto the new deploy                                                   |
| Phones  | Not at all: the App Store and Google Play update them                                                 | —                                                                                      |

The workspace, its keys (in the OS keychain) and everything synced stay as they are. **Later** hides the banner
until the next version on that desktop, or until the next page load on the web.

## How the desktop app updates

The shell uses Tauri's updater (`apps/desktop/src-tauri/src/updates.rs`, `tauri-plugin-updater`):

1. `update_check` asks `https://github.com/mindify-ai/Astra/releases/latest/download/latest.json` (the newest
   _published_ release; drafts and pre-releases are never offered) and keeps the release it found. The webview never
   names a download.
2. `update_install` downloads the file for this platform and installer (`darwin-aarch64`, `windows-x86_64-nsis`,
   `linux-x86_64-deb`, …), and checks its minisign signature against the public key built into the app. The
   signature also has to be for the version `latest.json` announces (`requireSignedVersion`), so a tampered manifest
   can't pass an older release off as a newer one. Only then is anything replaced.
3. The node shuts down (store, sync, SSH tunnels) and the app restarts on the new version. On Windows the installer
   runs in passive mode and starts the new version itself.

A build without the public key (local and dev builds, where `plugins.updater.pubkey` in `tauri.conf.json` is empty)
answers `notConfigured`: it never downloads anything, and Settings says "This build can't update itself".

Linux installs from the `.deb` and `.rpm` ask for an administrator password (pkexec) to install the update; the
AppImage replaces itself.

## Setting up the update key (once)

Releases must be signed with Astra's update key, and the app is built with its public half.

1. Make the key pair on a trusted machine, with a password:

   ```bash
   pnpm --filter @astra/desktop tauri signer generate -w ~/.tauri/astra-updater.key
   ```

2. In the repository's **Settings › Secrets and variables › Actions**:
   - secret `TAURI_SIGNING_PRIVATE_KEY`: the contents of `~/.tauri/astra-updater.key`;
   - secret `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`: its password;
   - variable `TAURI_UPDATER_PUBKEY`: the contents of `~/.tauri/astra-updater.key.pub`.

   Put the two secrets in the same protected GitHub Environment as the Apple and Android signing secrets
   (`docs/SECURITY-REVIEW.md`, LR-12): whoever holds this key can ship an update to every installed Astra.

3. Keep a backup of the private key and its password outside GitHub. **If it is lost, installed apps can't take
   another update**, and everyone has to download a new installer once more. Never change the key pair without
   shipping a release that carries the new public key first.

Without the key, the release workflow still builds installers but warns "No app updates", and those builds can't
update themselves.

## Releasing an update

Nothing changes in how releases are made (`.github/workflows/release.yml`):

1. Bump the version everywhere it lives (the packages, the Cargo workspace, `apps/desktop/src-tauri/Cargo.toml` and
   `tauri.conf.json`). The updater only offers a _higher_ version.
2. Write the release notes first, then run the workflow (or push the `v*` tag). Each desktop build signs its update
   downloads; `apps/desktop/scripts/updater-manifest.mjs collect` records them, and the publish job merges them into
   `latest.json`, with the release's text as the notes the app shows under **What's new**. To change the notes
   afterwards, edit the release and re-run the publish job.
3. **Publish** the draft release. From that moment every desktop app finds it within 4 hours, or straight away on
   **Check for updates**.

The first release with this feature (0.6.0) has to be installed by hand once; every one after it arrives in the app.

## The web app

The web build writes `version.json` (`apps/web/vite.config.ts`): the version and the hashed path of the entry
script, which changes whenever any of the app's code does. An open page compares it with its own entry
(`webUpdates` in `packages/client/src/updates.ts`). The service worker never caches `version.json`, the relay serves
it `no-cache`, and the CDN deploy marks it `no-cache` too. `?update` on the demo shows the banner with a made-up
release.

## Code map

| Where                                       | What                                                                    |
| ------------------------------------------- | ----------------------------------------------------------------------- |
| `packages/client/src/updates.ts`            | `UpdatesHost`, `tauriUpdates`, `webUpdates`, `MockUpdates`, error words |
| `packages/app/src/updates.tsx`              | `UpdatesProvider` / `useUpdates`: when to check, install, LATER         |
| `packages/app/src/shell/UpdateBanner.tsx`   | The banner under the header (desktop page frame, phone shell, Welcome)  |
| `packages/app/src/screens/Settings.tsx`     | **About › Updates**                                                     |
| `apps/desktop/src-tauri/src/updates.rs`     | `update_check`, `update_install`                                        |
| `apps/desktop/scripts/updater-manifest.mjs` | `latest.json` from every platform's signed downloads                    |
