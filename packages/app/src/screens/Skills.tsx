import {
  addPresetSkill,
  byteLength,
  deleteSkill,
  designSkills,
  hasPresetSkill,
  MAX_SKILL_BYTES,
  MAX_SKILLS_BRIEF_BYTES,
  type Skill,
  saveSkill,
  setSkillEnabled,
  skillsLoad,
} from '@astra/client'
import { Button, Eyebrow, Field, Spec, Status, TextArea, TextInput } from '@astra/ui'
import { useMemo, useState } from 'react'
import { useAstraState, useClient } from '../context'
import { skills as skillsOf } from '../select'
import { Check } from '../shared/check'

interface Draft {
  id?: string
  name: string
  description: string
  instructions: string
}

const kb = (bytes: number) => (bytes / 1000).toFixed(bytes < 10_000 ? 1 : 0)

/**
 * Skills: named instructions every agent gets in its brief, whatever its vendor. Shared with the workspace;
 * the runner node adds the enabled ones to each brief it writes.
 */
export function SkillsSection() {
  const s = useAstraState()
  const client = useClient()
  const list = skillsOf(s)
  const load = useMemo(() => skillsLoad(s), [s])
  const leftOut = new Set(load.leftOut.map((k) => k.id))
  const [draft, setDraft] = useState<Draft | null>(null)
  const [confirming, setConfirming] = useState<string | null>(null)

  const edit = (k: Skill) =>
    setDraft({ id: k.id, name: k.name, description: k.description, instructions: k.instructions })
  const size = draft ? byteLength(draft.instructions.trim()) : 0
  const ready = !!draft?.name.trim() && !!draft.instructions.trim()
  const save = async () => {
    if (!draft || !ready) return
    await saveSkill(client, draft)
    setDraft(null)
  }

  return (
    <section aria-labelledby="skills" className="flex flex-col gap-2">
      <div className="flex items-center justify-between px-3">
        <Eyebrow as="h2" id="skills">
          Skills
        </Eyebrow>
        {draft ? null : (
          <Button
            variant="text"
            size="sm"
            onClick={() => setDraft({ name: '', description: '', instructions: '' })}
          >
            + New skill
          </Button>
        )}
      </div>
      <p className="m-0 px-3 text-ink-muted">
        Instructions every agent gets in its brief, whatever its vendor: how you write commits, how to run the
        tests, what to check before a release. Shared with everyone in the workspace.
      </p>
      <div className="border-t border-line">
        {list.map((k) => (
          <div
            key={k.id}
            className="flex min-h-12 flex-wrap items-center gap-x-4 gap-y-1 border-b border-line-subtle px-3 py-2"
          >
            <div className="flex min-w-0 flex-[1_1_280px] flex-col">
              <Check checked={k.enabled} onChange={(on) => void setSkillEnabled(client, k.id, on)}>
                <b className="font-medium">{k.name}</b>
              </Check>
              {k.description ? (
                <span className="line-clamp-2 pl-6 text-[13px] text-ink-muted">{k.description}</span>
              ) : null}
            </div>
            {!k.enabled ? (
              <Status tone="idle">Off</Status>
            ) : leftOut.has(k.id) ? (
              <Status tone="needsYou">Not loaded: over the size limit</Status>
            ) : (
              <Status tone="success">On</Status>
            )}
            <div className="flex gap-1">
              <Button variant="text" size="sm" aria-label={`Edit ${k.name}`} onClick={() => edit(k)}>
                Edit
              </Button>
              {confirming === k.id ? (
                <>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setConfirming(null)
                      void deleteSkill(client, k.id)
                    }}
                  >
                    Delete {k.name}
                  </Button>
                  <Button variant="text" size="sm" onClick={() => setConfirming(null)}>
                    Keep
                  </Button>
                </>
              ) : (
                <Button
                  variant="text"
                  size="sm"
                  aria-label={`Delete ${k.name}`}
                  onClick={() => setConfirming(k.id)}
                >
                  Delete
                </Button>
              )}
            </div>
          </div>
        ))}
        {list.length === 0 && !draft ? (
          <p className="m-0 border-b border-line-subtle px-3 py-3 text-ink-muted">
            No skills yet. Start with the design skills below, or write your own.
          </p>
        ) : null}
      </div>
      {list.length > 0 ? (
        <Spec as="p" className="m-0 px-3">
          {kb(load.bytes)} OF {kb(MAX_SKILLS_BRIEF_BYTES)} KB IN EVERY BRIEF
        </Spec>
      ) : null}
      {draft ? (
        <form
          aria-label={draft.id ? 'Edit skill' : 'New skill'}
          className="flex flex-col gap-3 border border-line bg-surface-raised p-4"
          onSubmit={(e) => {
            e.preventDefault()
            void save()
          }}
        >
          <div className="flex flex-wrap gap-3">
            <Field label="Name" className="flex-[1_1_200px]">
              {(id) => (
                <TextInput
                  id={id}
                  value={draft.name}
                  placeholder="Commit style"
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                />
              )}
            </Field>
            <Field label="When to use it" className="flex-[2_1_280px]">
              {(id) => (
                <TextInput
                  id={id}
                  value={draft.description}
                  placeholder="Use when you commit or describe a change."
                  onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                />
              )}
            </Field>
          </div>
          <Field label="Instructions">
            {(id) => (
              <TextArea
                id={id}
                rows={6}
                value={draft.instructions}
                placeholder="What the agent should do, step by step."
                onChange={(e) => setDraft({ ...draft, instructions: e.target.value })}
              />
            )}
          </Field>
          {size > MAX_SKILL_BYTES ? (
            <Status tone="needsYou">
              Over {kb(MAX_SKILL_BYTES)} KB: agents get the first {kb(MAX_SKILL_BYTES)} KB only
            </Status>
          ) : null}
          <div className="flex gap-3">
            <Button type="submit" disabled={!ready}>
              Save skill
            </Button>
            <Button variant="outline" onClick={() => setDraft(null)}>
              Cancel
            </Button>
          </div>
        </form>
      ) : null}
      <SuggestedSkills />
    </section>
  )
}

/** The design skills not yet in the workspace, each one click to add. Phones show it on the Agents tab. */
export function SuggestedSkills({ mobile }: { mobile?: boolean }) {
  const s = useAstraState()
  const client = useClient()
  const [adding, setAdding] = useState(false)
  const left = designSkills.filter((p) => !hasPresetSkill(s, p))
  if (left.length === 0) return null
  const size = mobile ? 'touchSm' : 'sm'
  const inset = mobile ? '' : 'px-3'
  const addAll = async () => {
    setAdding(true)
    try {
      for (const preset of left) await addPresetSkill(client, preset)
    } finally {
      setAdding(false)
    }
  }
  return (
    <section
      aria-labelledby="suggested-skills"
      className={mobile ? 'flex flex-col gap-2' : 'mt-4 flex flex-col gap-2'}
    >
      <div className={`flex flex-wrap items-center justify-between gap-2 ${inset}`}>
        <Eyebrow as={mobile ? 'h2' : 'h3'} id="suggested-skills">
          Suggested design skills
        </Eyebrow>
        <Button variant="text" size={size} disabled={adding} onClick={() => void addAll()}>
          Add all design skills
        </Button>
      </div>
      <p className={`m-0 text-ink-muted ${inset}`}>
        How agents should approach interface work: purposeful design, your design system, accessibility, phone
        layouts and a visual check before done. Added skills can be edited like your own.
      </p>
      <ul className="m-0 list-none border-t border-line p-0">
        {left.map((p) => (
          <li
            key={p.presetId}
            className={`flex min-h-12 flex-wrap items-center gap-x-4 gap-y-1 border-b border-line-subtle py-2 ${inset}`}
          >
            <div className="flex min-w-0 flex-[1_1_200px] flex-col">
              <b className="font-medium">{p.name}</b>
              <span className="line-clamp-2 text-[13px] text-ink-muted">{p.description}</span>
            </div>
            <Spec>{kb(byteLength(p.instructions))} KB</Spec>
            <Button
              variant="outline"
              size={size}
              aria-label={`Add ${p.name}`}
              disabled={adding}
              onClick={() => void addPresetSkill(client, p)}
            >
              Add
            </Button>
          </li>
        ))}
      </ul>
    </section>
  )
}
