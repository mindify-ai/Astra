import { installedPlugins, pluginIdOf } from '@astra/client'
import { Spec } from '@astra/ui'
import { useAstraState } from '../context'

/** On a skill, agent type or MCP server: the plugin it came from. Nothing on one made by hand. */
export function FromPlugin({ id }: { id: string }) {
  const s = useAstraState()
  const pluginId = pluginIdOf(id)
  if (!pluginId) return null
  const name = installedPlugins(s).find((p) => p.id === pluginId)?.plugin?.name ?? pluginId
  return <Spec>FROM {name}</Spec>
}
