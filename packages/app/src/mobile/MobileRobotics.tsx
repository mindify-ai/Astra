import { runnerNodes } from '@astra/client'
import { Eyebrow, Spec, Status } from '@astra/ui'
import { Fragment, useState } from 'react'
import { useAstraState } from '../context'
import { formatLabel } from '../robotics/model'
import { defaultSimulator, RECIPES, simulatorInfo } from '../robotics/recipes'
import { useRobotFiles, useRobotSource } from '../screens/Robotics'
import { platformLabel } from '../select'
import { useLinkRenderer } from './links'
import { BackBar, MobileFrame, MobileTabs } from './MobileShell'

const rowLink =
  'flex min-h-14 flex-col justify-center gap-0.5 border-b border-line-subtle py-1 text-ink no-underline'

/** Robotics on a phone: the robot descriptions, and the missions to start for one. */
export function MobileRobotics() {
  const render = useLinkRenderer()
  const source = useRobotSource()
  const found = useRobotFiles(source)
  const files = found.kind === 'ready' ? found.value : []
  const [picked, setPicked] = useState<string | null>(null)
  const file = files.find((f) => f.path === picked) ?? files[0] ?? null
  const simulator = defaultSimulator(file?.format ?? null)
  return (
    <MobileFrame
      top={<BackBar title="" to="/agents" />}
      pushed
      bottom={<MobileTabs active="agents" />}
      className="flex flex-col gap-6 px-4 pt-2 pb-6"
    >
      <h1 className="m-0 text-display-sm uppercase">Robotics</h1>
      <section className="flex flex-col gap-2">
        <Eyebrow as="h2">Robot descriptions{files.length > 0 ? ` · ${files.length}` : ''}</Eyebrow>
        {source?.sample ? <Spec>SAMPLE ROBOT · THE DESKTOP APP READS YOUR REPOSITORY</Spec> : null}
        {found.kind === 'loading' ? <Status tone="working">Looking for robot descriptions</Status> : null}
        {found.kind === 'error' ? <Status tone="danger">{found.message}</Status> : null}
        {files.length > 0 ? (
          <ul aria-label="Robot descriptions" className="m-0 list-none border-t border-line p-0">
            {files.map((f) => (
              <li key={f.path} className="border-b border-line-subtle">
                <button
                  type="button"
                  aria-current={f.path === file?.path ? 'true' : undefined}
                  onClick={() => setPicked(f.path)}
                  className={`flex min-h-14 w-full flex-col items-start justify-center gap-0.5 border-0 border-l-2 bg-transparent px-3 text-left text-ink ${
                    f.path === file?.path ? 'border-l-signal bg-signal-soft' : 'border-l-transparent'
                  }`}
                >
                  <span className="break-all font-mono text-data">{f.path}</span>
                  <Spec>{formatLabel[f.format]}</Spec>
                </button>
              </li>
            ))}
          </ul>
        ) : found.kind === 'ready' || !source ? (
          <p className="m-0 text-ink-muted">No robot description to show here yet.</p>
        ) : null}
      </section>
      <section className="flex flex-col gap-2">
        <Eyebrow as="h2">Missions</Eyebrow>
        <div className="border-t border-line">
          {RECIPES.map((r) => (
            <Fragment key={r.id}>
              {render({
                to: `/?goal=${encodeURIComponent(r.goal({ path: file?.path ?? null, simulator }))}`,
                className: rowLink,
                children: (
                  <>
                    <span>{r.title}</span>
                    <Spec>
                      {r.gpu ? `GPU · ${simulatorInfo[simulator].name}` : simulatorInfo[simulator].name}
                    </Spec>
                  </>
                ),
              })}
            </Fragment>
          ))}
        </div>
        <p className="m-0 text-ink-muted">Each one fills in the goal on Home. Edit it, then start.</p>
      </section>
      <section className="flex flex-col gap-2">
        <Eyebrow as="h2">Train on a GPU</Eyebrow>
        <div className="border-t border-line">
          {render({
            to: '/gpu',
            className: rowLink,
            children: (
              <>
                <span>GPU compute</span>
                <Spec>RUNNER NODES</Spec>
              </>
            ),
          })}
        </div>
      </section>
    </MobileFrame>
  )
}

/** GPU compute on a phone: the runner nodes, read-only. Machines are rented from the desktop app. */
export function MobileGpu() {
  const s = useAstraState()
  const nodes = runnerNodes(s)
  return (
    <MobileFrame
      top={<BackBar title="" to="/agents" />}
      pushed
      bottom={<MobileTabs active="agents" />}
      className="flex flex-col gap-4 px-4 pt-2 pb-6"
    >
      <h1 className="m-0 text-display-sm uppercase">GPU compute</h1>
      <p className="m-0 text-ink-muted">
        Rent a GPU machine from Lambda or Glows.AI in the desktop app. Once it is attached it shows here, and
        agents can train on it.
      </p>
      <ul aria-label="Runner nodes" className="m-0 list-none border-t border-line p-0">
        {nodes.map((n) => (
          <li
            key={n.id}
            className="flex min-h-14 flex-col justify-center gap-0.5 border-b border-line-subtle py-1"
          >
            <span>{n.name}</span>
            {n.platform ? <Spec>{platformLabel(n.platform)}</Spec> : null}
          </li>
        ))}
        {nodes.length === 0 ? (
          <li className="border-b border-line-subtle py-4 text-ink-muted">
            No runner node has joined this workspace yet.
          </li>
        ) : null}
      </ul>
    </MobileFrame>
  )
}
