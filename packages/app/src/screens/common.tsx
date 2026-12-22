import { buttonClass } from '@astra/ui'
import { Link } from '@tanstack/react-router'
import { useEffect } from 'react'
import { useClient } from '../context'
import { AppHeader, Page } from '../shell/AppHeader'

/** Tells teammates what you're looking at ("Lin is reading result B"). Cleared on leave. */
export function useMissionPresence(missionId: string, activity: string) {
  const client = useClient()
  useEffect(() => {
    client.setPresence({ missionId, activity })
    return () => client.setPresence(null)
  }, [client, missionId, activity])
}

export function MissionNotFound() {
  return (
    <Page header={<AppHeader title="Mission" />}>
      <main className="mx-auto flex w-full max-w-[720px] flex-col gap-6 px-6 py-24">
        <h1 className="m-0 text-display-sm uppercase">This mission is not here.</h1>
        <p className="m-0 text-ink-muted">
          It may still be syncing, or it belongs to a workspace you are not in.
        </p>
        <Link to="/" className={buttonClass('primary', 'md', 'self-start')}>
          Back home
        </Link>
      </main>
    </Page>
  )
}

/** An address that is no screen: an old link, or a mistyped one. */
export function PageNotFound() {
  return (
    <Page header={<AppHeader title="Not found" />}>
      <main className="mx-auto flex w-full max-w-[720px] flex-col gap-6 px-6 py-24">
        <h1 className="m-0 text-display-sm uppercase">Nothing here.</h1>
        <p className="m-0 text-ink-muted">This address does not match a screen in Astra.</p>
        <Link to="/" className={buttonClass('primary', 'md', 'self-start')}>
          Back home
        </Link>
      </main>
    </Page>
  )
}
