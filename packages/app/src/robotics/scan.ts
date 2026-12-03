import type { FilesHost } from '@astra/client'
import { walkFiles } from '../shared/composer'
import { formatFromPath, type RobotFormat } from './model'

export interface RobotFile {
  path: string
  format: RobotFormat
}

/** XML files that are never a robot: skipped without reading them. */
const NOT_ROBOTS = /(^|\/)(package|pom|AndroidManifest|build|settings|plugin|web|log4j2?|logback)\.xml$/i

/** How many `.xml` files are opened to see whether they are MJCF or URDF. */
const SNIFF_LIMIT = 80

/** What a file with a plain `.xml` name is, from its first tag. */
export function sniffXml(text: string): RobotFormat | null {
  const head = text.slice(0, 4000)
  if (/<mujoco[\s>]/.test(head)) return 'mjcf'
  if (/<robot[\s>]/.test(head)) return 'urdf'
  if (/<sdf[\s>]/.test(head)) return 'sdf'
  return null
}

/**
 * The robot descriptions in a repository: URDF, xacro, SDF, MJCF and USD by name, plus `.xml` files that turn
 * out to be MJCF, URDF or SDF. Sorted by path.
 */
export async function findRobotFiles(files: FilesHost, root: string): Promise<RobotFile[]> {
  const paths = await walkFiles(files, root)
  const out: RobotFile[] = []
  const xml: string[] = []
  for (const path of paths) {
    const format = formatFromPath(path)
    if (format) out.push({ path, format })
    else if (path.toLowerCase().endsWith('.xml') && !NOT_ROBOTS.test(path)) xml.push(path)
  }
  // Folders that usually hold models first, so the limit is spent where it counts.
  const likely = (p: string) =>
    /(^|\/)(models?|robots?|assets|mjcf|urdf|description|sim)\//i.test(p) ? 0 : 1
  xml.sort((a, b) => likely(a) - likely(b) || a.localeCompare(b))
  await Promise.all(
    xml.slice(0, SNIFF_LIMIT).map(async (path) => {
      try {
        const format = sniffXml(await files.read(root, path))
        if (format) out.push({ path, format })
      } catch {
        // Unreadable (binary, too large, gone): not a robot we can show.
      }
    }),
  )
  return out.sort((a, b) => a.path.localeCompare(b.path))
}
