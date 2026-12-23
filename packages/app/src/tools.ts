// The optional tools a person can turn on or off in Settings, "Features". A tool that is off leaves the app menu,
// the command palette, the header and the phone screens; its screen still opens from a link or its address.
// The choice is kept per device and travels with exported preferences.

export type ToolId =
  | 'missionControl'
  | 'board'
  | 'git'
  | 'code'
  | 'miniBrowser'
  | 'terminal'
  | 'remotes'
  | 'robotics'
  | 'gpu'
  | 'thermal'
  | 'notes'

export interface ToolInfo {
  id: ToolId
  name: string
  /** One sentence for Settings. */
  description: string
  /** The screen it opens, if it has one (the mini browser and the terminal are panels). */
  to?: '/control' | '/board' | '/git' | '/code' | '/remotes' | '/robotics' | '/gpu' | '/thermal' | '/notes'
  /** Only offered where the host has this capability (the desktop app). */
  needs?: 'terminal' | 'ssh'
  /** Only offered on desktop layouts. */
  desktopOnly?: boolean
  /** Also on phones, where it shows as a tab or a row. */
  phone?: boolean
}

/** In the order Settings lists them. */
export const TOOLS: readonly ToolInfo[] = [
  {
    id: 'missionControl',
    name: 'Mission Control',
    description: 'Every mission in three views, and a commander to ask about them.',
    to: '/control',
    phone: true,
  },
  { id: 'board', name: 'Board', description: 'Every mission as a card, by status.', to: '/board' },
  {
    id: 'git',
    name: 'Git',
    description: 'Branches, pull requests, merges and conflicts for the current repository.',
    to: '/git',
    phone: true,
  },
  {
    id: 'code',
    name: 'Code editor',
    description: 'Files, diffs and previews, with the chat and a browser beside them.',
    to: '/code',
  },
  {
    id: 'miniBrowser',
    name: 'Mini browser',
    description: 'A small browser window that stays over every screen.',
    desktopOnly: true,
  },
  {
    id: 'terminal',
    name: 'Terminal',
    description: 'Shells on this machine, docked under every screen.',
    needs: 'terminal',
  },
  {
    id: 'remotes',
    name: 'Remote hosts',
    description: 'SSH machines as runner nodes for your agents.',
    to: '/remotes',
    needs: 'ssh',
  },
  {
    id: 'robotics',
    name: 'Robotics',
    description: 'Robot descriptions, simulation and policy training.',
    to: '/robotics',
    phone: true,
  },
  {
    id: 'gpu',
    name: 'GPU compute',
    description: 'Rent cloud GPU machines as runner nodes.',
    to: '/gpu',
    phone: true,
  },
  {
    id: 'thermal',
    name: 'Thermal design',
    description: 'Fluid and heat simulation, and lightening parts.',
    to: '/thermal',
  },
  {
    id: 'notes',
    name: 'Notes',
    description: 'Ideas, plans and specs in one place, across every repository. Part of Astra Member.',
    to: '/notes',
    phone: true,
  },
]

export type ToolSet = Readonly<Record<ToolId, boolean>>

/** Every tool is on until someone turns it off. */
export const defaultTools: ToolSet = Object.fromEntries(TOOLS.map((t) => [t.id, true])) as Record<
  ToolId,
  boolean
>

/** Tools from untrusted JSON: only `false` turns one off; anything else keeps the default. */
export function parseTools(raw: unknown): ToolSet {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  return Object.fromEntries(TOOLS.map((t) => [t.id, r[t.id] !== false])) as Record<ToolId, boolean>
}
