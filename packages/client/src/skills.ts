import type { Skill, State } from './types'

/** The most of one skill's instructions that goes into a brief, in UTF-8 bytes (`skills.rs`). */
export const MAX_SKILL_BYTES = 8_000
/** The most skill instructions one brief carries, in UTF-8 bytes (`skills.rs`). */
export const MAX_SKILLS_BRIEF_BYTES = 24_000

const encoder = new TextEncoder()
/** Length in UTF-8 bytes, which is how the runner node counts. */
export const byteLength = (text: string): number => encoder.encode(text).length

export interface SkillsLoad {
  /** The skills that go into every brief, in the order the runner node adds them. */
  loaded: Skill[]
  /** Enabled skills that no longer fit: the brief names them instead. */
  leftOut: Skill[]
  /** Bytes of instructions in the brief. */
  bytes: number
}

/**
 * What a runner node puts into each brief, by the same rule as `crates/astra-runtime/src/skills.rs`: enabled
 * skills with a name and instructions, by name then id; each cut to {@link MAX_SKILL_BYTES}; added whole while
 * they fit in {@link MAX_SKILLS_BRIEF_BYTES}.
 */
export function skillsLoad(state: Pick<State, 'skills'>): SkillsLoad {
  const enabled = Object.values(state.skills)
    .filter((s) => s.enabled && s.name.trim() !== '' && s.instructions.trim() !== '')
    .sort((a, b) => {
      const [x, y] = [a.name.trim(), b.name.trim()]
      return x < y ? -1 : x > y ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    })
  const load: SkillsLoad = { loaded: [], leftOut: [], bytes: 0 }
  for (const skill of enabled) {
    const size = Math.min(byteLength(skill.instructions.trim()), MAX_SKILL_BYTES)
    if (load.bytes + size > MAX_SKILLS_BRIEF_BYTES) {
      load.leftOut.push(skill)
      continue
    }
    load.bytes += size
    load.loaded.push(skill)
  }
  return load
}
