import { demoSeed, MockClient } from '@astra/client'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { AstraApp } from '../src'

const mount = (path = '/setup/agents', platform: 'mac' | 'ios' = 'mac') =>
  render(
    <AstraApp
      client={new MockClient({ seed: demoSeed, latency: 0, nodeId: 'n-mark-desktop' })}
      platform={platform}
      history={{ memory: path }}
    />,
  )

const section = (name: RegExp) => screen.getByRole('region', { name }) as HTMLElement

describe('the Agents page', () => {
  it('lists connected agents first, then the ones to add with Astra’s own agents on top', async () => {
    mount()
    await screen.findByRole('heading', { name: 'Your agents' })
    const mine = within(section(/^Connected · 4$/))
    for (const name of ['Claude Code', 'Codex', 'Gemini CLI', 'LangGraph']) {
      expect(mine.getByRole('button', { name })).toBeTruthy()
    }
    expect(mine.queryByRole('button', { name: 'Cursor CLI' })).toBeNull()

    const add = within(section(/^Add an agent$/))
    expect(add.getByRole('button', { name: 'Cursor CLI' })).toBeTruthy()
    const first = add.getAllByRole('listitem')[0] as HTMLElement
    expect(within(first).getByText('Astra Agent')).toBeTruthy()
    expect(within(first).getByText('Recommended')).toBeTruthy()
    // It needs no key, so it is the one picked to set up.
    expect(screen.getByRole('complementary', { name: 'Set up Astra Agent' })).toBeTruthy()
  })

  it('finds agents by name or vendor, filters by kind, and offers a custom command when nothing matches', async () => {
    mount()
    const user = userEvent.setup()
    const add = within(await screen.findByRole('region', { name: /^Add an agent$/ }))
    const find = screen.getByLabelText('Find an agent')

    await user.type(find, 'crew')
    expect(add.getByRole('button', { name: 'CrewAI' })).toBeTruthy()
    expect(add.queryByRole('button', { name: 'Cursor CLI' })).toBeNull()

    await user.clear(find)
    await user.click(screen.getByRole('button', { name: 'Protocols' }))
    expect(add.getByRole('button', { name: 'A2A agent' })).toBeTruthy()
    expect(add.queryByRole('button', { name: 'CrewAI' })).toBeNull()

    await user.click(screen.getByRole('button', { name: 'All' }))
    await user.type(find, 'nothing like this')
    expect(add.getByText(/No agent matches “nothing like this”\./)).toBeTruthy()
    await user.click(add.getByRole('button', { name: /Run any program as a custom command/ }))
    expect(screen.getByRole('complementary', { name: 'Set up Custom command' })).toBeTruthy()
    expect(find).toHaveProperty('value', '')
  })

  it('keeps the form short: the essentials first, the rest under More options', async () => {
    mount()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Cursor CLI' }))
    const form = within(screen.getByRole('complementary', { name: 'Set up Cursor CLI' }))
    expect(form.getByText('CODING AGENT · CURSOR', { exact: false })).toBeTruthy()
    expect(form.getByRole('button', { name: 'Connect agent' })).toBeTruthy()
    // Not connected yet: nothing to test or disconnect.
    expect(form.queryByRole('button', { name: 'Test' })).toBeNull()
    expect(form.queryByRole('button', { name: 'Disconnect' })).toBeNull()
    const more = form.getByText('More options').closest('details') as HTMLDetailsElement
    expect(more.open).toBe(false)
    expect(within(more).getByLabelText('Name in Astra')).toBeTruthy()
    expect(form.getByText(/Your keys stay on the machine the agent runs on/)).toBeTruthy()
  })

  it('offers the ACP server when a command would open a terminal app', async () => {
    mount()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Codex' }))
    const form = within(screen.getByRole('complementary', { name: 'Set up Codex' }))
    const command = form.getByLabelText('Command')
    expect(form.queryByRole('button', { name: /^USE / })).toBeNull()

    await user.clear(command)
    await user.type(command, 'codex')
    expect(form.getByText(/opens Codex's terminal app, which can't run without a terminal/)).toBeTruthy()
    await user.click(form.getByRole('button', { name: 'USE codex-acp' }))
    expect(command).toHaveProperty('value', 'codex-acp')
    expect(form.queryByRole('button', { name: /^USE / })).toBeNull()

    // A one-shot mode is left as it is.
    await user.clear(command)
    await user.type(command, 'codex exec')
    expect(form.queryByRole('button', { name: /^USE / })).toBeNull()
  })

  it('opens the other tabs from the address, and switches between them', async () => {
    mount('/setup/agents?tab=mcp')
    const user = userEvent.setup()
    expect((await screen.findByRole('tab', { name: 'MCP servers' })).getAttribute('aria-selected')).toBe(
      'true',
    )
    // The setup panel belongs to the Agents tab only.
    expect(screen.queryByRole('complementary', { name: /^Set up/ })).toBeNull()
    await user.click(screen.getByRole('tab', { name: 'Agents' }))
    expect(screen.getByRole('region', { name: /^Add an agent$/ })).toBeTruthy()
  })

  it('on a phone, shows the connected agents and where to add more', async () => {
    mount('/agents', 'ios')
    expect(await screen.findByText(/Your agents · 4 connected/i)).toBeTruthy()
    expect(
      screen.getByText(/more agents, Astra Agent among them, can be connected from the desktop/),
    ).toBeTruthy()
  })
})
