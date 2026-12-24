import type { RegistryServer } from '@astra/client'
import { UnderlineTabs } from '@astra/ui'
import { useNavigate } from '@tanstack/react-router'
import { useState } from 'react'
import { useAstraState } from '../context'
import { mcpServers, skills } from '../select'
import { PageIntro } from '../shell/PageIntro'
import { type McpDraft, McpServersTab } from './McpServers'
import { type SkillDraft, SkillsTab } from './Skills'
import { useDesk } from './toolkit/desk'
import { TITLE, useTouch } from './toolkit/parts'

/**
 * What agents are given besides the task: skills, which are instructions in every brief, and MCP servers, which are
 * tools. Yours come first, then a gallery to add from; the one that is open is read and edited beside the list.
 */
export function Toolkit({ tab }: { tab: 'skills' | 'mcp' }) {
  const s = useAstraState()
  const navigate = useNavigate()
  const touch = useTouch()
  const skillDesk = useDesk<SkillDraft>()
  const mcpDesk = useDesk<McpDraft>()
  const [found, setFound] = useState<Record<string, RegistryServer>>({})
  const intro = (
    <div className="flex flex-col gap-6">
      {/* The phone's bar already says where this is. */}
      {touch ? null : (
        <PageIntro title={TITLE}>
          <p className="m-0 text-ink-muted">
            Skills tell every agent how you work. MCP servers give them tools. Both are shared with the
            workspace.
          </p>
        </PageIntro>
      )}
      <div className={touch ? undefined : 'max-w-[420px]'}>
        <UnderlineTabs
          options={[
            { value: 'skills', label: `Skills · ${skills(s).length}` },
            { value: 'mcp', label: `MCP servers · ${mcpServers(s).length}` },
          ]}
          value={tab}
          onChange={(next) => void navigate({ to: '/skills', search: { tab: next }, replace: true })}
        />
      </div>
    </div>
  )
  return tab === 'mcp' ? (
    <McpServersTab
      intro={intro}
      desk={mcpDesk}
      found={found}
      onFound={(r) => setFound((f) => ({ ...f, [`registry:${r.id}`]: r }))}
    />
  ) : (
    <SkillsTab intro={intro} desk={skillDesk} />
  )
}
