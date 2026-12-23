// The blocks a note can hold, as the "/" menu and the phone's insert sheet list them.

import type { Editor } from '@tiptap/core'
import { CALLOUT_TONES, calloutLabel } from './doc'

/** What a block may ask of the page it is on: a file from this device. */
export interface BlockHost {
  pickImage: () => void
  pickPdf: () => void
}

export interface BlockChoice {
  id: string
  name: string
  /** One line under the name. */
  hint: string
  /** Other words that find it. */
  words: string
  group: 'Basic' | 'Lists' | 'Media' | 'Embeds' | 'Callouts'
  /** What to type at the start of a line to get it without the menu. */
  shortcut?: string
  run: (editor: Editor, host: BlockHost) => void
}

export const BLOCK_CHOICES: readonly BlockChoice[] = [
  {
    id: 'text',
    name: 'Text',
    hint: 'Plain writing.',
    words: 'paragraph plain body',
    group: 'Basic',
    run: (e) => e.chain().focus().setParagraph().run(),
  },
  ...([1, 2, 3] as const).map(
    (level): BlockChoice => ({
      id: `h${level}`,
      name: `Heading ${level}`,
      hint: ['A section title.', 'A subsection title.', 'A small heading.'][level - 1] as string,
      words: `title h${level} header section`,
      group: 'Basic',
      shortcut: `${'#'.repeat(level)} space`,
      run: (e) => e.chain().focus().setHeading({ level }).run(),
    }),
  ),
  {
    id: 'quote',
    name: 'Quote',
    hint: 'Someone else’s words, set apart.',
    words: 'blockquote citation',
    group: 'Basic',
    shortcut: '> space',
    run: (e) => e.chain().focus().toggleBlockquote().run(),
  },
  {
    id: 'divider',
    name: 'Divider',
    hint: 'A line between two parts.',
    words: 'rule separator hr line',
    group: 'Basic',
    shortcut: '---',
    run: (e) => e.chain().focus().setHorizontalRule().run(),
  },
  {
    id: 'bullets',
    name: 'Bulleted list',
    hint: 'Points in no order.',
    words: 'unordered ul bullet',
    group: 'Lists',
    shortcut: '- space',
    run: (e) => e.chain().focus().toggleBulletList().run(),
  },
  {
    id: 'numbers',
    name: 'Numbered list',
    hint: 'Steps in order.',
    words: 'ordered ol number steps',
    group: 'Lists',
    shortcut: '1. space',
    run: (e) => e.chain().focus().toggleOrderedList().run(),
  },
  {
    id: 'todo',
    name: 'To-do list',
    hint: 'Things to tick off.',
    words: 'task checkbox check todo',
    group: 'Lists',
    shortcut: '[] space',
    run: (e) => e.chain().focus().toggleTaskList().run(),
  },
  {
    id: 'toggle',
    name: 'Toggle',
    hint: 'A line that opens to show more.',
    words: 'details collapse fold expand summary',
    group: 'Lists',
    run: (e) => e.chain().focus().setDetails().run(),
  },
  {
    id: 'image',
    name: 'Image',
    hint: 'A picture from this device.',
    words: 'picture photo screenshot upload png jpeg',
    group: 'Media',
    run: (_, host) => host.pickImage(),
  },
  {
    id: 'code',
    name: 'Code',
    hint: 'Code with its colours.',
    words: 'snippet pre monospace codeblock',
    group: 'Media',
    shortcut: '``` space',
    run: (e) => e.chain().focus().setCodeBlock().run(),
  },
  {
    id: 'table',
    name: 'Table',
    hint: 'Rows and columns.',
    words: 'grid columns rows cells',
    group: 'Media',
    run: (e) => e.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(),
  },
  {
    id: 'embed-web',
    name: 'Web page',
    hint: 'A website, shown inside the note.',
    words: 'embed website site url link iframe figma loom bookmark',
    group: 'Embeds',
    run: (e) => e.chain().focus().setEmbed('web').run(),
  },
  {
    id: 'embed-youtube',
    name: 'YouTube video',
    hint: 'A video that plays in the note.',
    words: 'embed video youtube film clip watch',
    group: 'Embeds',
    run: (e) => e.chain().focus().setEmbed('youtube').run(),
  },
  {
    id: 'embed-pdf',
    name: 'PDF',
    hint: 'A PDF from this device, readable in the note.',
    words: 'embed pdf document file paper upload attach',
    group: 'Embeds',
    run: (_, host) => host.pickPdf(),
  },
  ...CALLOUT_TONES.map(
    (tone): BlockChoice => ({
      id: `callout-${tone}`,
      name: tone === 'note' ? 'Callout' : `${calloutLabel[tone]} callout`,
      hint: {
        note: 'Something worth noticing.',
        success: 'A tip or a thing that went well.',
        warning: 'Something to be careful about.',
        danger: 'Something that can go wrong.',
      }[tone],
      words: `callout aside box notice ${tone} ${calloutLabel[tone]}`,
      group: 'Callouts',
      run: (e) => e.chain().focus().setCallout(tone).run(),
    }),
  ),
]

/** The choices that match what was typed after "/": names first, then other words. */
export function matchChoices(query: string): BlockChoice[] {
  const q = query.trim().toLowerCase()
  if (!q) return [...BLOCK_CHOICES]
  const byName = BLOCK_CHOICES.filter((c) => c.name.toLowerCase().includes(q))
  const byWord = BLOCK_CHOICES.filter((c) => !byName.includes(c) && c.words.toLowerCase().includes(q))
  // Names that start with it come before names that only contain it.
  byName.sort(
    (a, b) => Number(b.name.toLowerCase().startsWith(q)) - Number(a.name.toLowerCase().startsWith(q)),
  )
  return [...byName, ...byWord]
}
