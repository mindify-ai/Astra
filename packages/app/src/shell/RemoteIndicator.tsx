import { codespaceName, type SshStatus } from '@astra/client'
import { SpecStatus } from '@astra/ui'
import { useUi } from '../context'
import { sshStateLabel, useSsh } from '../shared/ssh'

/** Which host the indicator speaks for: an error first, then one on its way, then a connected one. */
const rank = (s: SshStatus) => (s.state === 'error' ? 0 : s.state === 'connected' ? 2 : 1)

/**
 * The header's SSH status: shown only while a host is connected, connecting or failed. Clicking it opens the
 * palette on "ssh ", so connecting, switching and disconnecting are one keystroke away.
 */
export function RemoteIndicator() {
  const ssh = useSsh()
  const ui = useUi()
  if (!ssh) return null
  const active = Object.values(ssh.statuses)
    .filter((s) => s.state !== 'idle')
    .sort((a, b) => rank(a) - rank(b) || a.alias.localeCompare(b.alias))
  const lead = active[0]
  if (!lead) return null
  const { tone, label } = sshStateLabel[lead.state]
  const space = active.length === 1 ? codespaceName(lead.alias) : null
  const kind = space ? 'CODESPACE' : 'SSH'
  const who = active.length === 1 ? (space ?? lead.alias) : `${active.length} hosts`
  return (
    <button
      type="button"
      aria-haspopup="dialog"
      aria-label={`${kind} ${who}: ${label}. Remote commands`}
      title={active.map((s) => `${s.alias}: ${sshStateLabel[s.state].label}`).join('\n')}
      onClick={() => ui.openPalette('ssh ')}
      className="flex h-8 max-w-[280px] items-center rounded-sm border border-line px-2 hover:border-line-strong"
    >
      <span className="min-w-0 truncate">
        <SpecStatus tone={tone}>
          {kind} · {who} · {label}
        </SpecStatus>
      </span>
    </button>
  )
}
