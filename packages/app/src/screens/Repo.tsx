import { buttonClass, cx, Dot, Eyebrow, inlineLinkClass, TextInput } from '@astra/ui'
import { Link, useSearch } from '@tanstack/react-router'
import { useState } from 'react'
import { useAstraState, useUi } from '../context'
import { useGetStarted } from '../getStarted'
import { AppHeader, Page } from '../shell/AppHeader'
import { ProjectPicker } from './ProjectPicker'
import { ProjectStep } from './Welcome'

const sourceLabel = { github: 'GITHUB', gitlab: 'GITLAB', local: 'LOCAL FOLDER' } as const

/** Past this many repositories, a box to search them. */
const SEARCH_FROM = 7

/**
 * Repositories. With none yet this is step 2 of the way in: choose a project and go straight on. With some, it
 * lists them to switch between, and adds more the same two ways.
 */
export function Repo() {
  const state = useAstraState()
  const { source } = useSearch({ from: '/setup/repo' })
  // Decided once: adding the first project must not swap the screen under the step that is carrying you on.
  const [first] = useState(() => Object.keys(state.repositories).length === 0)
  return first ? <ProjectStep source={source} /> : <Repositories source={source} />
}

function Repositories({ source }: { source?: 'github' | 'gitlab' | 'local' }) {
  const state = useAstraState()
  const ui = useUi()
  const { begin, next } = useGetStarted()
  const [query, setQuery] = useState('')
  const all = Object.values(state.repositories)
  const repos = all.filter((r) => r.name.toLowerCase().includes(query.trim().toLowerCase()))
  return (
    <Page
      header={
        <AppHeader
          step="REPOSITORIES"
          actions={
            <Link to="/" className={cx(buttonClass('text', 'sm'))}>
              BACK
            </Link>
          }
        />
      }
    >
      <main className="mx-auto box-border flex w-full max-w-[720px] flex-col gap-8 px-6 py-12">
        <div className="flex flex-col gap-2">
          <Eyebrow>Repositories</Eyebrow>
          <h1 className="m-0 text-title">Select a repository</h1>
          <p className="m-0 text-ink-muted">
            Agents work on a branch of the repository you pick. You can switch repositories at any time from
            the top bar.
          </p>
        </div>
        <div className="flex flex-col gap-2">
          {all.length >= SEARCH_FROM ? (
            <TextInput
              type="search"
              aria-label="Search your repositories"
              placeholder="Search your repositories"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          ) : null}
          {repos.map((r) => {
            const selected = r.id === ui.repoId
            return (
              <button
                key={r.id}
                type="button"
                aria-pressed={selected}
                onClick={() => ui.setRepoId(r.id)}
                className={cx(
                  'box-border flex min-h-14 w-full flex-wrap items-center gap-x-4 gap-y-1 border px-4 py-2 text-left text-ink',
                  selected ? 'border-signal bg-signal-soft' : 'border-line bg-surface-raised',
                )}
              >
                <span className="flex-[1_1_220px] font-mono text-data">{r.name}</span>
                <span className="flex-[0_0_110px] font-mono text-spec text-ink-muted">
                  {sourceLabel[r.source]}
                </span>
                <span className="flex-[0_0_60px] font-mono text-data text-ink-muted">{r.defaultBranch}</span>
                <span className="flex flex-[0_0_90px] justify-end">
                  {selected ? (
                    <span className="inline-flex items-center gap-2 text-[13px] text-signal">
                      <Dot tone="working" />
                      Selected
                    </span>
                  ) : null}
                </span>
              </button>
            )
          })}
          {repos.length === 0 ? (
            <p className="m-0 border border-line p-4 text-ink-muted">No repository matches that search.</p>
          ) : null}
          <div className="flex flex-wrap items-center gap-3 pt-2">
            <button
              type="button"
              className={buttonClass('primary', 'md', 'px-6')}
              disabled={!state.repositories[ui.repoId]}
              onClick={() => void begin()}
            >
              Continue →
            </button>
            <span className={cx(inlineLinkClass, 'flex-[1_1_200px] text-[14px]')}>
              {next === 'home' ? 'Next: give your agents a goal.' : 'Next: connect your agents.'}
            </span>
          </div>
        </div>
        <section aria-labelledby="add-repo" className="flex flex-col gap-3 border-t border-line pt-8">
          <Eyebrow as="h2" id="add-repo">
            Add a repository
          </Eyebrow>
          <ProjectPicker initial={source === 'github' ? 'github' : undefined} />
        </section>
      </main>
    </Page>
  )
}
