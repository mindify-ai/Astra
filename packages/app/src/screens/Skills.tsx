import {
  addPresetSkill,
  byteLength,
  deleteSkill,
  hasPresetSkill,
  MAX_SKILL_BYTES,
  MAX_SKILLS_BRIEF_BYTES,
  type PresetSkill,
  type Skill,
  type SkillKit,
  type SkillsLoad,
  saveSkill,
  setSkillEnabled,
  skillBytes,
  skillsFit,
  skillsLoad,
} from '@astra/client'
import { matchesSkill, skillKits } from '@astra/client/skillKits'
import {
  Button,
  cx,
  Eyebrow,
  Field,
  inlineLinkClass,
  Markdown,
  Spec,
  Status,
  TextArea,
  TextInput,
} from '@astra/ui'
import { type ReactNode, useMemo, useState } from 'react'
import { useAstraState, useClient } from '../context'
import { skills as skillsOf } from '../select'
import { FromPlugin } from '../shared/fromPlugin'
import { type Desk, NEW } from './toolkit/desk'
import {
  Cell,
  EditorActions,
  Gallery,
  OutLink,
  Panel,
  Row,
  Rows,
  Section,
  Split,
  Toolbar,
  useTouch,
} from './toolkit/parts'

export interface SkillDraft {
  name: string
  description: string
  instructions: string
}

const blank: SkillDraft = { name: '', description: '', instructions: '' }
const kb = (bytes: number) => (bytes / 1000).toFixed(bytes < 10_000 ? 1 : 0)
const toDraft = ({ name, description, instructions }: Skill): SkillDraft => ({
  name,
  description,
  instructions,
})
const same = (a: SkillDraft, b: SkillDraft) =>
  a.name === b.name && a.description === b.description && a.instructions === b.instructions

const presetKey = (p: PresetSkill) => `preset:${p.presetId}`
const presets = skillKits.flatMap((kit) => kit.skills.map((preset) => ({ kit, preset })))
/** How many of a kit show while every kit does. */
const FEW = 6

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()

/**
 * Skills: named instructions every agent gets in its brief, whatever its vendor. Shared with the workspace; the
 * runner node adds the enabled ones to each brief it writes, up to a limit, so the brief is drawn at the top.
 */
export function SkillsTab({ intro, desk }: { intro: ReactNode; desk: Desk<SkillDraft> }) {
  const s = useAstraState()
  const client = useClient()
  const touch = useTouch()
  const list = skillsOf(s)
  const load = useMemo(() => skillsLoad(s), [s])
  const [query, setQuery] = useState('')
  const [kitId, setKitId] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  /** The last skill that was added turned off for want of room. */
  const [noRoom, setNoRoom] = useState<string | null>(null)
  const [savedId, setSavedId] = useState<string | null>(null)
  const { drafts, select } = desk

  // What is open: what the person chose, or else their first skill, or the first one there is to add.
  const chosen = desk.selected
  const exists =
    chosen !== null &&
    (chosen === NEW || !!s.skills[chosen] || presets.some(({ preset }) => presetKey(preset) === chosen))
  const first = presets[0]
  const selected = exists ? chosen : (list[0]?.id ?? (first ? presetKey(first.preset) : NEW))
  const skill = s.skills[selected]
  const preset = presets.find((p) => presetKey(p.preset) === selected)
  /** What the list marks. A phone has nothing open until it is tapped. */
  const marked = touch && !exists ? null : selected

  const add = async (p: PresetSkill) => {
    setAdding(true)
    try {
      const fits = skillsFit(s, [p])
      const id = await addPresetSkill(client, p, fits)
      select(id)
      setNoRoom(fits ? null : id)
    } finally {
      setAdding(false)
    }
  }
  const addAll = async (all: PresetSkill[]) => {
    setAdding(true)
    try {
      for (const p of all) await addPresetSkill(client, p)
      setNoRoom(null)
    } finally {
      setAdding(false)
    }
  }
  /** A gallery cell opens the workspace's own skill once it has been added. */
  const open = (p: PresetSkill) => select(list.find((k) => sameName(k.name, p.name))?.id ?? presetKey(p))

  const words = query.trim()
  const mine = list.filter((k) => !words || matchesSkill(words, k))
  const shown = skillKits
    .filter((kit) => kitId === null || kit.id === kitId)
    .map((kit) => ({
      kit,
      found: words ? kit.skills.filter((p) => matchesSkill(words, p, kit)) : kit.skills,
    }))
    .filter(({ found }) => found.length > 0)
  const fresh = drafts[NEW]
  const off = noRoom ? s.skills[noRoom] : undefined

  const writeOwn = () => {
    if (words && !fresh) desk.edit(NEW, { ...blank, name: words })
    else select(NEW)
  }

  const panel = preset ? (
    <PresetPanel
      key={selected}
      kit={preset.kit}
      preset={preset.preset}
      load={load}
      fits={skillsFit(s, [preset.preset])}
      adding={adding}
      onAdd={() => void add(preset.preset)}
    />
  ) : (
    <SkillEditor
      key={selected}
      skill={skill}
      draft={drafts[selected]}
      status={skill ? <SkillStatus skill={skill} load={load} /> : null}
      saved={savedId === selected}
      onEdit={(d) => {
        setSavedId(null)
        if (skill && same(d, toDraft(skill))) desk.drop(selected)
        else desk.edit(selected, d)
      }}
      onDiscard={() => {
        desk.drop(selected)
        if (!skill) select(null)
      }}
      onSave={async (d) => {
        const id = await saveSkill(client, { id: skill?.id, ...d })
        desk.drop(selected)
        select(id)
        setSavedId(id)
        setQuery('')
      }}
      onDelete={
        skill
          ? () => {
              desk.drop(skill.id)
              select(null)
              void deleteSkill(client, skill.id)
            }
          : undefined
      }
    />
  )

  return (
    <Split
      open={desk.selected !== null && exists}
      onClose={() => select(null)}
      panel={panel}
      panelLabel={preset ? preset.preset.name : (skill?.name ?? 'New skill')}
    >
      {intro}
      <Toolbar
        label="Search skills"
        placeholder="Search your skills and the gallery"
        query={query}
        onQuery={setQuery}
        action="New skill"
        onAction={writeOwn}
      />
      <Section id="your-skills" title="In your workspace">
        <BriefMeter load={load} selected={marked} preview={marked ? preset?.preset : undefined} />
        <div role="status" className="empty:hidden">
          {off && !off.enabled ? (
            <Status tone="needsYou">{off.name} was added turned off: the brief has no room for it</Status>
          ) : null}
        </div>
        <Rows>
          {fresh ? (
            <Row
              name={fresh.name.trim() || 'New skill'}
              status={<Status tone="needsYou">Not saved</Status>}
              selected={marked === NEW}
              onSelect={() => select(NEW)}
              enabled={null}
            />
          ) : null}
          {mine.map((k) => (
            <Row
              key={k.id}
              name={k.name}
              tag={<FromPlugin id={k.id} />}
              detail={
                k.description ? (
                  <span className="truncate text-[13px] leading-5 text-ink-muted">{k.description}</span>
                ) : null
              }
              status={
                drafts[k.id] ? (
                  <Status tone="needsYou">Not saved</Status>
                ) : (
                  <SkillStatus skill={k} load={load} />
                )
              }
              selected={marked === k.id}
              onSelect={() => select(k.id)}
              enabled={k.enabled}
              onEnabled={(on) => void setSkillEnabled(client, k.id, on)}
            />
          ))}
        </Rows>
        {mine.length === 0 && !fresh ? (
          <p className="m-0 text-ink-muted">
            {list.length === 0
              ? 'No skills yet. Add one from the gallery, or write your own.'
              : `None of your skills match “${words}”.`}
          </p>
        ) : null}
      </Section>

      <Section
        id="skill-gallery"
        title="Gallery"
        aside={
          <Chips
            label="Kit"
            options={[
              { value: null, label: 'All' },
              ...skillKits.map((kit) => ({ value: kit.id, label: kit.name })),
            ]}
            value={kitId}
            onChange={setKitId}
          />
        }
      >
        <div className="flex flex-col gap-8">
          {shown.map(({ kit, found }) => {
            const left = kit.skills.filter((p) => !hasPresetSkill(s, p))
            const whole = kitId === kit.id || !!words
            const cells = whole ? found : found.slice(0, FEW)
            return (
              <section key={kit.id} aria-labelledby={`kit-${kit.id}`} className="flex flex-col gap-3">
                <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
                  <div className="flex min-w-0 flex-[1_1_320px] flex-col gap-0.5">
                    <h3 id={`kit-${kit.id}`} className="m-0 text-heading">
                      {kit.name}
                    </h3>
                    <p className="m-0 text-[13px] leading-5 text-ink-muted">{kit.about}</p>
                  </div>
                  {/* Only where they all fit: a kit that would be half loaded is picked from, one at a time. */}
                  {!words && left.length > 1 && skillsFit(s, left) ? (
                    <Button
                      variant="text"
                      size={touch ? 'touchSm' : 'sm'}
                      className="-mx-4"
                      aria-label={`Add all ${kit.name} skills`}
                      disabled={adding}
                      onClick={() => void addAll(left)}
                    >
                      Add all {left.length}
                    </Button>
                  ) : null}
                </div>
                <Gallery label={kit.name}>
                  {cells.map((p) => (
                    <Cell
                      key={p.presetId}
                      name={p.name}
                      description={p.description}
                      meta={`${kb(skillBytes(p))} KB`}
                      selected={marked === presetKey(p)}
                      onSelect={() => open(p)}
                      added={hasPresetSkill(s, p)}
                      action={{ label: 'Add', onClick: () => void (adding ? null : add(p)) }}
                    />
                  ))}
                </Gallery>
                {cells.length < found.length ? (
                  <button
                    type="button"
                    className={cx(inlineLinkClass, 'self-start border-0 bg-transparent p-0')}
                    onClick={() => setKitId(kit.id)}
                  >
                    All {found.length} from {kit.name} →
                  </button>
                ) : null}
              </section>
            )
          })}
          {shown.length === 0 ? (
            <p className="m-0 border-t border-line pt-3 text-ink-muted">
              Nothing in the gallery matches “{words}”.{' '}
              <button
                type="button"
                className={cx(inlineLinkClass, 'border-0 bg-transparent p-0 underline underline-offset-2')}
                onClick={writeOwn}
              >
                Write it yourself
              </button>
            </p>
          ) : null}
        </div>
      </Section>
    </Split>
  )
}

function SkillStatus({ skill, load }: { skill: Skill; load: SkillsLoad }) {
  if (!skill.enabled) return <Status tone="idle">Off</Status>
  if (load.leftOut.some((k) => k.id === skill.id)) return <Status tone="needsYou">Not loaded: no room</Status>
  return <Status tone="success">On</Status>
}

/** A row of small choices, one of them on. */
function Chips<T extends string | null>({
  label,
  options,
  value,
  onChange,
}: {
  label: string
  options: { value: T; label: string }[]
  value: T
  onChange: (value: T) => void
}) {
  const touch = useTouch()
  return (
    <fieldset className="m-0 flex min-w-0 flex-wrap gap-x-5 border-0 p-0">
      <legend className="sr-only">{label}</legend>
      {options.map((o) => (
        <button
          key={o.label}
          type="button"
          aria-pressed={o.value === value}
          onClick={() => onChange(o.value)}
          className={cx(
            'border-0 border-b-2 bg-transparent p-0 text-[13px] transition-colors',
            touch ? 'h-11' : 'h-7',
            o.value === value
              ? 'border-b-signal text-ink'
              : 'border-b-transparent text-ink-muted hover:text-ink',
          )}
        >
          {o.label}
        </button>
      ))}
    </fieldset>
  )
}

/**
 * The brief every agent gets, to scale: a block for each skill that loads, in the order they load, the open one in
 * the signal. A skill being looked at in the gallery is outlined where it would go.
 */
function BriefMeter({
  load,
  selected,
  preview,
}: {
  load: SkillsLoad
  selected: string | null
  preview?: PresetSkill
}) {
  const share = (bytes: number) => `${(bytes / MAX_SKILLS_BRIEF_BYTES) * 100}%`
  const room = MAX_SKILLS_BRIEF_BYTES - load.bytes
  const more = preview ? skillBytes(preview) : 0
  return (
    <div className="flex flex-col gap-2">
      <div aria-hidden="true" className="flex h-2 overflow-hidden bg-surface-raised">
        {load.loaded.map((k) => (
          <span
            key={k.id}
            title={`${k.name}: ${kb(skillBytes(k))} KB`}
            style={{ width: share(skillBytes(k)) }}
            className={cx(
              'box-border min-w-[3px] shrink-0 border-r border-surface transition-[width,background-color] duration-300 ease-out motion-reduce:transition-none',
              k.id === selected ? 'bg-signal' : 'bg-ink-muted',
            )}
          />
        ))}
        {preview ? (
          <span
            style={{ width: share(Math.min(more, room)) }}
            className={cx(
              'box-border shrink-0 border border-dashed transition-[width] duration-300 ease-out motion-reduce:transition-none',
              more > room ? 'border-warning' : 'border-signal',
            )}
          />
        ) : null}
      </div>
      <div className="flex flex-wrap justify-between gap-x-4">
        <Spec>
          {kb(load.bytes)} OF {kb(MAX_SKILLS_BRIEF_BYTES)} KB IN EVERY BRIEF
        </Spec>
        {preview ? (
          <Spec>
            {more > room ? 'NO ROOM FOR' : 'ADDS'} {kb(more)} KB
          </Spec>
        ) : null}
      </div>
    </div>
  )
}

/** A skill from the gallery, in full: what goes into every brief is read before it does. */
function PresetPanel({
  kit,
  preset,
  load,
  fits,
  adding,
  onAdd,
}: {
  kit: SkillKit
  preset: PresetSkill
  load: SkillsLoad
  fits: boolean
  adding: boolean
  onAdd: () => void
}) {
  const touch = useTouch()
  return (
    <Panel
      eyebrow={kit.name}
      title={preset.name}
      footer={
        <>
          <Button size={touch ? 'touch' : 'md'} className="self-start" disabled={adding} onClick={onAdd}>
            {fits ? 'Add to workspace' : 'Add, turned off'}
          </Button>
          <span className="text-[13px] leading-5 text-ink-muted">
            {fits
              ? `Every agent gets it from its next turn. The brief goes to ${kb(load.bytes + skillBytes(preset))} of ${kb(MAX_SKILLS_BRIEF_BYTES)} KB.`
              : 'The brief has no room for it. Turn another skill off, then turn this one on.'}
          </span>
        </>
      }
    >
      <div className="flex flex-col gap-1">
        <Eyebrow as="h3">When to use it</Eyebrow>
        <p className="m-0 text-ink-muted">{preset.description}</p>
      </div>
      <Markdown className="text-body-sm wrap-anywhere">{preset.instructions}</Markdown>
      <p className="m-0 flex flex-wrap items-baseline gap-x-4 gap-y-1 border-t border-line pt-4">
        <Spec>{[`BY ${kit.by}`, kit.license, kit.commit?.slice(0, 7)].filter(Boolean).join(' · ')}</Spec>
        {preset.url ? <OutLink href={preset.url}>Source</OutLink> : null}
      </p>
    </Panel>
  )
}

function SkillEditor({
  skill,
  draft,
  status,
  saved,
  onEdit,
  onDiscard,
  onSave,
  onDelete,
}: {
  /** Absent for a new one. */
  skill: Skill | undefined
  /** What was typed and not saved. */
  draft: SkillDraft | undefined
  status: ReactNode
  saved: boolean
  onEdit: (draft: SkillDraft) => void
  onDiscard: () => void
  onSave: (draft: SkillDraft) => Promise<void>
  onDelete?: () => void
}) {
  const value = draft ?? (skill ? toDraft(skill) : blank)
  const size = byteLength(value.instructions.trim())
  const over = size > MAX_SKILL_BYTES
  const ready = !!draft && !!value.name.trim() && !!value.instructions.trim()
  const input = useTouch() ? 'touch' : 'md'
  return (
    <Panel
      eyebrow={skill ? 'Skill' : 'New skill'}
      title={value.name.trim() || 'Untitled skill'}
      status={status}
      form={{
        label: skill ? 'Edit skill' : 'New skill',
        onSubmit: () => {
          if (ready) void onSave(value)
        },
      }}
      footer={
        <EditorActions
          save="Save skill"
          canSave={ready}
          dirty={!!draft}
          onDiscard={onDiscard}
          name={skill?.name ?? ''}
          onDelete={onDelete}
          saved={saved}
        />
      }
    >
      <Field label="Name">
        {(id) => (
          <TextInput
            id={id}
            size={input}
            value={value.name}
            placeholder="Commit style"
            onChange={(e) => onEdit({ ...value, name: e.target.value })}
          />
        )}
      </Field>
      <Field label="When to use it">
        {(id) => (
          <TextArea
            id={id}
            rows={2}
            className="field-sizing-content max-h-44 min-h-16! text-body-sm!"
            value={value.description}
            placeholder="Use when you commit or describe a change."
            onChange={(e) => onEdit({ ...value, description: e.target.value })}
          />
        )}
      </Field>
      <Field label="Instructions" className="grow">
        {(id) => (
          <TextArea
            id={id}
            rows={12}
            className="min-h-64! grow text-body-sm!"
            value={value.instructions}
            placeholder="What the agent should do, step by step."
            onChange={(e) => onEdit({ ...value, instructions: e.target.value })}
          />
        )}
      </Field>
      {over ? (
        <Status tone="needsYou">
          {kb(size)} KB: agents get the first {kb(MAX_SKILL_BYTES)} KB only
        </Status>
      ) : (
        <Spec>
          {kb(size)} OF {kb(MAX_SKILL_BYTES)} KB
        </Spec>
      )}
    </Panel>
  )
}
