/// <reference types="vite/client" />
interface ImportMetaEnv {
  /** Sync relay (astra-server) base URL. Unset: the web app runs on the in-browser demo workspace. */
  readonly VITE_ASTRA_RELAY_URL?: string
  /** "1" shows the developer sign-in form (relay running with ASTRA_DEV_AUTH=1). */
  readonly VITE_ASTRA_DEV_AUTH?: string
  /** PostHog project API key. Unset: no usage data is sent. */
  readonly VITE_POSTHOG_KEY?: string
  /** PostHog ingestion host (default PostHog Cloud US, https://us.i.posthog.com). */
  readonly VITE_POSTHOG_HOST?: string
}

/** The app's version from package.json (vite `define`). */
declare const __ASTRA_VERSION__: string
