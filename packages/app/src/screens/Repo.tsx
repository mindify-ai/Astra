import { Button, buttonClass, cx, Dot, Eyebrow, inlineLinkClass, TextInput } from '@astra/ui'
import { Link, useSearch } from '@tanstack/react-router'
import { useState } from 'react'
import { useGetStarted } from '../builtin'
import { useAstraState, useHost, useUi } from '../context'
import { AppHeader, Page } from '../shell/AppHeader'
import { GithubRepos } from './GithubRepos'

const sourceLabel = { github: 'GITHUB', gitlab: 'GITLAB', local: 'LOCAL FOLDER' } as const

/**
 * 2 · Select a repository. Opening your first folder goes straight on: with no agent connected yet, the built-in
 * agent connects itself when it can run and Home opens; when it cannot, Connect opens instead.
 */
export function Repo() {
  const state = useAstraState()
  const host = useHost()
  const ui = useUi()
  const { source } = useSearch({ from: '/setup/repo' })
  const { openFolder, begin, next } = useGetStarted()
  const [query, setQuery] = useState('')
  const repos = Object.values(state.repositories).filter((r) =>
    r.name.toLowerCase().includes(query.trim().toLowerCase()),
  )
  const first = Object.keys(state.repositories).length === 0

  const addFolder = async () => {
    const id = await openFolder?.()
    // The first repository needs no second click; later ones stay here, selected, so you can add more.
    if (id && first) begin()
  }
  return (
    <Page
      header={
        <AppHeader
          step="SET UP · REPOSITORY"
          actions={
            <Link to="/welcome" className={cx(buttonClass('text', 'sm'))}>
              BACK
            </Link>
          }
        />
      }
    >
      <main className="mx-auto box-border flex w-full max-w-[720px] flex-col gap-8 px-6 py-12">
        <div className="flex flex-col gap-2">
          <Eyebrow>Repository</Eyebrow>
          <h1 className="m-0 text-title">Select a repository</h1>
          <p className="m-0 text-ink-muted">
            Agents work on a branch of the repository you pick. You can switch repositories at any time from
            the top bar.
          </p>
        </div>
        {host.github && source === 'github' ? <GithubRepos github={host.github} query={query} /> : null}
        <div className="flex flex-col gap-2">
          <TextInput
            type="search"
            aria-label="Search repositories"
            placeholder="Search repositories"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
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
            <p className="m-0 border border-line p-4 text-ink-muted">
              {Object.keys(state.repositories).length === 0
                ? host.github
                  ? 'No repositories yet. Clone one from GitHub or open a local folder.'
                  : 'No repositories yet. Open a local folder to add one.'
                : 'No repository matches that search.'}
            </p>
          ) : null}
        </div>
        {host.github && source !== 'github' ? <GithubRepos github={host.github} query={query} /> : null}
        <div className="flex flex-wrap items-center gap-3 border-t border-line pt-6">
          <button
            type="button"
            className={buttonClass('primary', 'md', 'px-6')}
            disabled={!state.repositories[ui.repoId]}
            onClick={() => begin()}
          >
            Continue →
          </button>
          <Button
            variant="outline"
            onClick={addFolder}
            disabled={!openFolder}
            title={openFolder ? undefined : 'Available in the desktop app'}
          >
            Open a local folder
          </Button>
          <span className={cx(inlineLinkClass, 'flex-[1_1_200px] text-[14px]')}>
            {next === 'home' ? 'Next: give your agents a goal.' : 'Next: connect your agents.'}
          </span>
        </div>
      </main>
    </Page>
  )
}
