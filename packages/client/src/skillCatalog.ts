// Ready-made skills a workspace can add in one click from Skills & MCP. Each becomes an ordinary skill entity
// (`saveSkill`): it goes into every agent's brief like one written by hand, and can be edited or deleted.

/** A skill Astra suggests, before it is added. */
export interface PresetSkill {
  /** Stable id of the preset; the skill it becomes gets its own id. */
  presetId: string
  name: string
  /** When to use it, as the gallery shows it. */
  description: string
  instructions: string
  /** Where it was read from, at the commit it was read at; absent for the ones written for Astra. */
  url?: string
}

/** A named set of skills from one author. Astra ships only kits someone has read, each at a pinned commit. */
export interface SkillKit {
  id: string
  name: string
  by: string
  /** What it is for, in a line. */
  about: string
  /** SPDX id, or null when the source states none. */
  license: string | null
  /** The commit it was read at; null for the ones written for Astra. */
  commit: string | null
  url: string | null
  skills: PresetSkill[]
}

/**
 * Design skills: how agents should approach interface work. Written for Astra; each fits in one brief
 * (`MAX_SKILL_BYTES`) and all of them together leave room for the workspace's own skills.
 */
export const designSkills: PresetSkill[] = [
  {
    presetId: 'design-frontend',
    name: 'Frontend design',
    description: 'Use when you build or reshape a screen, page or component.',
    instructions: `Give every interface a clear purpose and a point of view; avoid the look of a default template.
1. Before writing code, say in one sentence who the screen is for and the one thing they come to do. Lay the screen out around that task: the primary action is the most visible thing on it.
2. Build a hierarchy with size, weight and space before reaching for colour or borders. One heading level per idea; body text at a comfortable reading size and line length (about 60 to 80 characters).
3. Use space on a consistent scale. Group related things tightly and separate groups generously, so the structure reads without lines and boxes.
4. Choose type and colour on purpose. Keep to the project's fonts; use colour for meaning (state, emphasis, brand), not decoration.
5. Design every state, not only the happy path: empty, loading, error, long text, many items, no permission.
6. Write the words as part of the design: short labels, verbs on buttons, errors that say what happened and what to do next.
7. When you finish, describe the design decisions you made and why, in two or three sentences.`,
  },
  {
    presetId: 'design-system-fidelity',
    name: 'Design-system fidelity',
    description: 'Use in any change that touches styling or UI components.',
    instructions: `Build with the project's design system; never around it.
1. Find the design system before you style anything: tokens (colours, spacing, radii, type), shared components and any written design rules. Read them first.
2. Use existing components and tokens. Do not write raw colour values, one-off spacing, new font sizes or new shadows when a token or component already covers it.
3. If something you need is missing, extend the system in its own place (a new token or a new variant of a shared component) rather than styling one screen by hand, and say that you did.
4. Match the conventions already in the code: how components are named, how props are shaped, how variants and states are expressed.
5. Keep presentational components free of data fetching and app state.
6. Before you finish, search your diff for hard-coded colours, pixel values and duplicated components, and replace them with the system's.`,
  },
  {
    presetId: 'design-accessibility',
    name: 'Accessibility pass',
    description: 'Use before you finish any UI change.',
    instructions: `Check every interface change against these, and fix what fails before you call it done.
1. Contrast: body text at least 4.5:1 against its background, large text and icons that carry meaning at least 3:1, in every theme the app has.
2. Keyboard: everything you can click can be reached with Tab and used with Enter or Space, in a sensible order; focus is always visible; dialogs trap focus and return it when they close; Escape closes them.
3. Names: every control has an accessible name (a visible label, or aria-label for icon-only buttons); images have alt text, or empty alt when decorative.
4. Structure: one h1 per page, headings in order, lists as lists, landmarks for main areas; use native elements before ARIA.
5. State is never shown by colour alone: pair it with a word or an icon.
6. Touch targets at least 44 by 44 points on phones.
7. Motion respects reduced-motion settings; nothing flashes.
8. Announce changes that matter (results, errors) with a live region.
List anything you could not fix and why.`,
  },
  {
    presetId: 'design-responsive',
    name: 'Responsive layouts',
    description: 'Use when a screen must work on desktop and on phones.',
    instructions: `Make every screen work from a narrow phone to a wide desktop.
1. Start from the content: decide what a phone shows first and what can move behind a tap, then let wider screens add room, not new behaviour.
2. Use fluid layouts (flex, grid, wrapping) and relative widths; avoid fixed pixel widths that overflow at 360 points.
3. Follow the project's own phone patterns where it has them (navigation, top bars, tab bars, back affordance) instead of shrinking the desktop layout.
4. Keep tap targets large and spaced on phones, inputs at a size that does not trigger zoom, and respect safe-area insets.
5. Long text, long names and many items must wrap or truncate cleanly at every width.
6. Check the result at a phone width (about 390 points), a tablet width and a desktop width before you finish, and say what you checked.`,
  },
  {
    presetId: 'design-visual-check',
    name: 'Visual check before done',
    description: 'Use at the end of any change you can see in the interface.',
    instructions: `Look at what you built before you say it is done.
1. Run the app, or the project's screenshot or story tooling, and open every screen your change touches.
2. Take screenshots at desktop and phone sizes, and in light and dark themes if the app has both.
3. Compare them with the design rules and with the screens next to yours: alignment, spacing, type sizes, colours and states should match.
4. Check the states you changed: empty, loading, error, long content.
5. Fix what looks wrong and look again. Do not claim a visual result you have not seen.
6. In your summary, say which screens and sizes you checked, and attach or name the screenshots.`,
  },
]
