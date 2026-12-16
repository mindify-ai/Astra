/**
 * A miniature window in a variant's own tokens: `data-theme` and `data-variant` on the element scope the
 * theme's variables to it, whatever the page is drawn in.
 */
export function ThemePreview({ theme, variant }: { theme: 'dark' | 'light'; variant: string }) {
  return (
    <span
      aria-hidden
      data-theme={theme}
      data-variant={variant}
      className="flex h-[84px] gap-2 border-b border-line bg-surface p-2 text-ink"
    >
      <span className="flex w-1/4 flex-col gap-1.5 bg-surface-alt p-1.5">
        <span className="h-1 w-full bg-ink" />
        <span className="h-1 w-3/4 bg-line-strong" />
        <span className="h-1 w-3/4 bg-line-strong" />
      </span>
      <span className="flex flex-1 flex-col gap-1.5 border border-line bg-surface-raised p-2">
        <span className="font-semibold text-[13px] leading-4">Aa</span>
        <span className="h-1 w-3/4 bg-ink-muted" />
        <span className="mt-auto flex items-center gap-1.5">
          <span className="size-1.5 rounded-full bg-signal" />
          <span className="h-1 w-6 bg-ink-muted" />
          <span className="ml-auto h-2.5 w-6 bg-invert" />
        </span>
      </span>
    </span>
  )
}
