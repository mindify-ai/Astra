// Every skill kit the gallery offers. Its own entry point (`@astra/client/skillKits`), so the text of the kits is
// loaded with the screen that shows it and not with the app.

import { importedSkillKits } from './generated/skillKits'
import { designSkills, type PresetSkill, type SkillKit } from './skillCatalog'

export const skillKits: readonly SkillKit[] = [
  {
    id: 'design',
    name: 'Design',
    by: 'Mindify AI',
    about: 'Interface work: purpose, your design system, accessibility, phones and a visual check.',
    license: null,
    commit: null,
    url: null,
    skills: designSkills,
  },
  ...importedSkillKits,
]

/** Whether every word of `query` is in the skill's name, its description or its kit's name. */
export function matchesSkill(
  query: string,
  skill: Pick<PresetSkill, 'name' | 'description'>,
  kit?: Pick<SkillKit, 'name' | 'about'>,
): boolean {
  const text = [skill.name, skill.description, kit?.name, kit?.about].join(' ').toLowerCase()
  return query
    .toLowerCase()
    .split(/\s+/)
    .every((w) => text.includes(w))
}
