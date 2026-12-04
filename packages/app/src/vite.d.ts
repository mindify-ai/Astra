// The two bundler features the app package uses, declared here so it typechecks on its own
// (the web and desktop apps pull in the full `vite/client` types).
declare module '*?url' {
  const url: string
  export default url
}

interface ImportMeta {
  glob<T = unknown>(
    pattern: string,
    options: { query?: string; import?: string; eager: true },
  ): Record<string, T>
}
