// The editor's schema and behaviour: the standard blocks (TipTap's kit: text, headings, lists, quotes, rules, links),
// to-dos, tables, pictures, toggles, highlighted code, and three pieces of our own: callouts, a stable id on every
// top-level block (the `noteBlock` entity it is stored as), and the "/" menu.

import { newNoteBlockId } from '@astra/client'
import { type Editor, Extension, type Extensions, mergeAttributes, Node, type Range } from '@tiptap/core'
import { CodeBlockLowlight } from '@tiptap/extension-code-block-lowlight'
import { Details, DetailsContent, DetailsSummary } from '@tiptap/extension-details'
import { Highlight } from '@tiptap/extension-highlight'
import { Image } from '@tiptap/extension-image'
import { TaskItem, TaskList } from '@tiptap/extension-list'
import { TableKit } from '@tiptap/extension-table'
import { Placeholder } from '@tiptap/extensions'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { StarterKit } from '@tiptap/starter-kit'
import { Suggestion, type SuggestionKeyDownProps, type SuggestionProps } from '@tiptap/suggestion'
import { common, createLowlight } from 'lowlight'
import { CALLOUT_TONES, type CalloutTone, safeHref } from './doc'
import { Embed } from './Embed'
import { type BlockChoice, type BlockHost, matchChoices } from './slash'

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    callout: {
      /** Wraps the block in a callout, or changes the tone of the one it is in. */
      setCallout: (tone: CalloutTone) => ReturnType
    }
    blockMove: {
      /** Moves the top-level block the cursor is in up (-1) or down (1). */
      moveBlock: (dir: -1 | 1) => ReturnType
    }
  }
}

/** A callout: blocks set apart, with a tone that says why. */
export const Callout = Node.create({
  name: 'callout',
  group: 'block',
  content: 'block+',
  defining: true,
  addAttributes() {
    return {
      tone: {
        default: 'note',
        parseHTML: (el) => CALLOUT_TONES.find((t) => t === el.getAttribute('data-callout')) ?? 'note',
        renderHTML: (attrs) => ({ 'data-callout': attrs.tone }),
      },
    }
  },
  parseHTML() {
    return [{ tag: 'aside[data-callout]' }]
  },
  renderHTML({ HTMLAttributes }) {
    return ['aside', mergeAttributes(HTMLAttributes), 0]
  },
  addCommands() {
    return {
      setCallout:
        (tone) =>
        ({ commands, editor }) =>
          editor.isActive(this.name)
            ? commands.updateAttributes(this.name, { tone })
            : commands.wrapIn(this.name, { tone }),
    }
  },
})

/** The node types that can stand at the top of a page; each carries the id of the entity it is stored as. */
export const TOP_LEVEL = [
  'paragraph',
  'heading',
  'bulletList',
  'orderedList',
  'taskList',
  'blockquote',
  'codeBlock',
  'horizontalRule',
  'image',
  'table',
  'details',
  'callout',
  'embed',
]

/**
 * Every top-level block has a `blockId`. A block made by typing, splitting or pasting gets a new one here; of two
 * blocks with the same id (a split, a duplicate), the first keeps it. The id is not written to the page's HTML, so
 * a copied block never brings its id along.
 */
export const BlockIds = Extension.create({
  name: 'blockIds',
  addGlobalAttributes() {
    return [
      { types: TOP_LEVEL, attributes: { blockId: { default: null, rendered: false, keepOnSplit: false } } },
    ]
  },
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey('blockIds'),
        appendTransaction: (trs, _old, state) => {
          if (!trs.some((t) => t.docChanged)) return null
          const seen = new Set<string>()
          let tr = null
          let pos = 0
          for (let i = 0; i < state.doc.childCount; i++) {
            const node = state.doc.child(i)
            const id = node.attrs.blockId as string | null
            if (!id || seen.has(id)) {
              const fresh = newNoteBlockId()
              tr = (tr ?? state.tr).setNodeMarkup(pos, undefined, { ...node.attrs, blockId: fresh })
              seen.add(fresh)
            } else seen.add(id)
            pos += node.nodeSize
          }
          return tr ? tr.setMeta('addToHistory', false) : null
        },
      }),
    ]
  },
})

/** Moving the block the cursor is in, from the keyboard: Mod+Shift+Up and Mod+Shift+Down. */
export const BlockMove = Extension.create({
  name: 'blockMove',
  addCommands() {
    return {
      moveBlock:
        (dir) =>
        ({ state, dispatch }) => {
          const { $from } = state.selection
          const index = $from.index(0)
          const target = index + dir
          if (target < 0 || target >= state.doc.childCount) return false
          if (dispatch) dispatch(swapBlocks(state, Math.min(index, target)).scrollIntoView())
          return true
        },
    }
  },
  addKeyboardShortcuts() {
    return {
      'Mod-Shift-ArrowUp': () => this.editor.commands.moveBlock(-1),
      'Mod-Shift-ArrowDown': () => this.editor.commands.moveBlock(1),
    }
  },
})

/** A transaction that swaps the top-level blocks at `index` and `index + 1`; the selection travels with its block. */
export function swapBlocks(state: Editor['state'], index: number) {
  let pos = 0
  for (let i = 0; i < index; i++) pos += state.doc.child(i).nodeSize
  const first = state.doc.child(index)
  const second = state.doc.child(index + 1)
  const tr = state.tr
  // Take the second block out and put it back before the first: positions map through both steps.
  tr.delete(pos + first.nodeSize, pos + first.nodeSize + second.nodeSize)
  tr.insert(pos, second)
  return tr
}

/** What the "/" menu shows, or null when it is closed. */
export interface SlashState {
  items: BlockChoice[]
  query: string
  /** Where the "/" is on screen. */
  rect: DOMRect | null
  choose: (item: BlockChoice) => void
}

export interface SlashHandlers {
  onChange: (state: SlashState | null) => void
  /** A key while the menu is open; true when the menu took it. */
  onKey: (event: KeyboardEvent) => boolean
  /** Asks the person for a file, then puts it where the cursor is. */
  host: BlockHost
}

/** The "/" menu: type a slash, then a few letters of the block you want. */
export const SlashMenu = Extension.create<{ handlers: SlashHandlers }>({
  name: 'slashMenu',
  addOptions() {
    return {
      handlers: { onChange: () => {}, onKey: () => false, host: { pickImage: () => {}, pickPdf: () => {} } },
    }
  },
  addProseMirrorPlugins() {
    const { handlers } = this.options
    const show = (props: SuggestionProps<BlockChoice, BlockChoice>) =>
      handlers.onChange({
        items: props.items,
        query: props.query,
        rect: props.clientRect?.() ?? null,
        choose: (item) => props.command(item),
      })
    return [
      Suggestion<BlockChoice, BlockChoice>({
        editor: this.editor,
        char: '/',
        pluginKey: new PluginKey('slashMenu'),
        // Not in code, where a slash is a slash.
        allow: ({ state, range }) => !state.doc.resolve(range.from).parent.type.spec.code,
        items: ({ query }) => matchChoices(query),
        command: ({ editor, range, props }: { editor: Editor; range: Range; props: BlockChoice }) => {
          editor.chain().focus().deleteRange(range).run()
          props.run(editor, handlers.host)
        },
        render: () => ({
          onStart: show,
          onUpdate: show,
          onExit: () => handlers.onChange(null),
          onKeyDown: ({ event }: SuggestionKeyDownProps) => handlers.onKey(event),
        }),
      }),
    ]
  },
})

const lowlight = createLowlight(common)

/** The editor's extensions. `slash` receives the "/" menu's state; the component draws it. */
export function noteExtensions(slash: SlashHandlers): Extensions {
  return [
    StarterKit.configure({
      heading: { levels: [1, 2, 3] },
      codeBlock: false,
      dropcursor: { color: 'var(--signal)', width: 2 },
      link: {
        openOnClick: false,
        autolink: true,
        defaultProtocol: 'https',
        protocols: ['http', 'https', 'mailto'],
        isAllowedUri: (url) => safeHref(url) !== null,
        HTMLAttributes: { rel: 'noopener noreferrer', target: null },
      },
    }),
    CodeBlockLowlight.configure({ lowlight, defaultLanguage: null }),
    Highlight,
    TaskList,
    TaskItem.configure({ nested: true }),
    TableKit.configure({ table: { resizable: true, lastColumnResizable: false } }),
    Image.configure({
      allowBase64: true,
      resize: {
        enabled: true,
        directions: ['bottom-right', 'bottom-left'],
        minWidth: 64,
        minHeight: 32,
        alwaysPreserveAspectRatio: true,
      },
    }),
    Details.configure({ HTMLAttributes: { class: 'note-details' } }),
    DetailsSummary,
    DetailsContent,
    Callout,
    Embed,
    BlockIds,
    BlockMove,
    Placeholder.configure({
      placeholder: ({ node, editor }) =>
        node.type.name === 'heading'
          ? `Heading ${node.attrs.level}`
          : node.type.name === 'detailsSummary'
            ? 'Toggle'
            : editor.isEditable
              ? 'Write, or type / for blocks'
              : '',
      showOnlyCurrent: true,
      includeChildren: true,
    }),
    SlashMenu.configure({ handlers: slash }),
  ]
}
