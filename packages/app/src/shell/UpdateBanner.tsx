import { explainUpdateError } from '@astra/client'
import { Button, Markdown, Meter, Status } from '@astra/ui'
import { useState } from 'react'
import { progressWords, useUpdates } from '../updates'

/**
 * Under the header once a newer Astra is ready. UPDATE NOW moves the whole app to it in place: the desktop app
 * downloads the signed release, installs it and restarts on it; the web app reloads onto the new deploy. Nobody
 * has to go back to the website for an installer. WHAT'S NEW shows the release notes here; LATER puts the banner
 * away until the next version (Settings, "About", still offers it).
 */
export function UpdateBanner() {
  const u = useUpdates()
  const [notesOpen, setNotesOpen] = useState(false)
  const update = u.update
  if (!u.supported || !update || (u.dismissed && !u.installing)) return null
  const reload = u.kind === 'reload'
  const named = update.version !== update.currentVersion
  const title = reload
    ? 'A new version of Astra is ready'
    : named
      ? `Astra ${update.version} is ready`
      : 'An update to Astra is ready'
  const progress = u.progress
  const fraction =
    progress?.type === 'downloading' && progress.total
      ? { value: progress.downloaded, max: progress.total }
      : null
  return (
    <div
      role="status"
      className="flex shrink-0 flex-col border-b border-line bg-surface-raised px-4 py-2 sm:px-6"
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <Status tone={u.error ? 'danger' : u.installing ? 'working' : 'success'}>
          {u.installing ? progressWords(progress, u.kind) : u.error ? 'Update failed' : 'Update ready'}
        </Status>
        <span className="min-w-0 grow basis-60 text-[13px] text-ink-muted">
          {u.error
            ? explainUpdateError(u.error)
            : u.installing
              ? reload
                ? 'Opening the new version…'
                : `${title}. Astra restarts on it when it’s installed; your workspace and keys stay as they are.`
              : reload
                ? `${title}, with the newest screens and features. Reload to use it; what you’ve synced stays.`
                : `${title}, with the newest screens and features. Update in place: Astra installs it and restarts, and your workspace and keys stay as they are.`}
        </span>
        {fraction ? (
          <Meter
            className="w-32"
            label="Update download"
            value={fraction.value}
            max={fraction.max}
            valueText={progressWords(progress, u.kind)}
          />
        ) : null}
        {update.notes && !u.installing ? (
          <Button variant="text" size="sm" aria-expanded={notesOpen} onClick={() => setNotesOpen((o) => !o)}>
            {notesOpen ? 'Hide notes' : 'What’s new'}
          </Button>
        ) : null}
        {u.installing ? null : (
          <Button variant="text" size="sm" onClick={() => u.install('banner')}>
            {u.error ? 'Try again →' : reload ? 'Reload →' : 'Update now →'}
          </Button>
        )}
        {u.installing ? null : (
          <Button variant="text" size="sm" onClick={u.dismiss}>
            Later
          </Button>
        )}
      </div>
      {notesOpen && update.notes && !u.installing ? (
        <div className="max-h-60 overflow-auto py-2 text-[13px]">
          <Markdown>{update.notes}</Markdown>
        </div>
      ) : null}
    </div>
  )
}
