// The bundler features the app package uses, declared here so it typechecks on its own
// (the web and desktop apps pull in the full `vite/client` types).
declare module '*?url' {
  const url: string
  export default url
}

declare module '*?raw' {
  const text: string
  export default text
}

interface ImportMeta {
  glob<T = unknown>(
    pattern: string,
    options: { query?: string; import?: string; eager?: false },
  ): Record<string, () => Promise<T>>
  glob<T = unknown>(
    pattern: string,
    options: { query?: string; import?: string; eager: true },
  ): Record<string, T>
}
