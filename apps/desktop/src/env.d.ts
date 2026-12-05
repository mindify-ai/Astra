/// <reference types="vite/client" />
interface ImportMetaEnv {
  /** Sync relay (astra-server) offered by "Sign in to sync" (default https://goastra.cloud.run); you can type another. */
  readonly VITE_ASTRA_RELAY_URL?: string
  /** PostHog project API key. Unset: no usage data is sent. */
  readonly VITE_POSTHOG_KEY?: string
  /** PostHog ingestion host (default PostHog Cloud US, https://us.i.posthog.com). */
  readonly VITE_POSTHOG_HOST?: string
}

/** The app's version from package.json (vite `define`). */
declare const __ASTRA_VERSION__: string
