// Generates CSS variables, a Tailwind v4 theme and a TS module from tokens.json.
// Run: pnpm --filter @astra/tokens build
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tokens = JSON.parse(readFileSync(join(root, 'tokens.json'), 'utf8'))
const out = join(root, 'src', 'generated')
mkdirSync(out, { recursive: true })

const colors = tokens.color.tokens
const resolve = (value, theme) => {
  if (typeof value === 'string') {
    const alias = value.match(/^\{(.+)\}$/)
    if (alias) return resolve(colors.find((t) => t.name === alias[1]).value, theme)
    return value
  }
  return value[theme]
}
const shadows = tokens.shadow.tokens
// shadow-lg is exposed as --elevation-lg so it doesn't collide with Tailwind's --shadow-lg theme key
const shadowVar = (name) => (name === 'shadow-lg' ? 'elevation-lg' : name)
const themeVars = (theme) =>
  [
    ...colors.map((t) => `  --${t.name}: ${resolve(t.value, theme)};`),
    ...shadows.map((t) => `  --${shadowVar(t.name)}: ${resolve(t.value, theme)};`),
  ].join('\n')

// ── Theme variants ─────────────────────────────────────────────────────────
// A variant overrides some colour and shadow tokens of its theme. Aliases ({signal}) follow their target.
const variants = tokens.color.variants
const colorNames = new Set(colors.map((t) => t.name))
const shadowNames = new Set(shadows.map((t) => t.name))
const variantColors = (v) => {
  const resolveIn = (t) => {
    if (t.name in v.values) return v.values[t.name]
    const alias = typeof t.value === 'string' && t.value.match(/^\{(.+)\}$/)
    if (alias) return resolveIn(colors.find((c) => c.name === alias[1]))
    return resolve(t.value, v.theme)
  }
  return Object.fromEntries(colors.map((t) => [t.name, resolveIn(t)]))
}
for (const v of variants) {
  if (v.theme !== 'dark' && v.theme !== 'light') throw new Error(`variant ${v.id}: unknown theme ${v.theme}`)
  for (const name of Object.keys(v.values))
    if (!colorNames.has(name)) throw new Error(`variant ${v.theme}/${v.id}: unknown colour token ${name}`)
  for (const name of Object.keys(v.shadow ?? {}))
    if (!shadowNames.has(name)) throw new Error(`variant ${v.theme}/${v.id}: unknown shadow token ${name}`)
}
for (const theme of ['dark', 'light']) {
  const ids = variants.filter((v) => v.theme === theme).map((v) => v.id)
  if (ids.length === 0) throw new Error(`no variants for the ${theme} theme`)
  if (new Set(ids).size !== ids.length) throw new Error(`duplicate ${theme} variant ids`)
  if (Object.keys(variants.find((v) => v.theme === theme).values).length > 0)
    throw new Error(`the first ${theme} variant is the default and must not override anything`)
}

// The contrast rules from the token usage notes, checked for every variant so none can ship unreadable.
const luminance = (hex) =>
  [0, 2, 4]
    .map((i) => Number.parseInt(hex.slice(1 + i, 3 + i), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
    .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0)
const contrast = (a, b) => {
  const [x, y] = [luminance(a), luminance(b)]
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)
}
const surfaces = ['surface', 'surface-alt', 'surface-raised', 'surface-overlay', 'surface-sunken']
const problems = []
for (const v of variants) {
  const c = variantColors(v)
  const need = (fg, bg, min) => {
    const r = contrast(c[fg], c[bg])
    if (r < min) problems.push(`${v.theme}/${v.id}: ${fg} on ${bg} is ${r.toFixed(2)}:1, needs ${min}:1`)
  }
  for (const s of surfaces) {
    for (const text of ['ink', 'ink-muted', 'signal', 'success', 'warning', 'danger']) need(text, s, 4.5)
    need('line-strong', s, 3)
  }
  need('signal', 'signal-soft', 4.5)
  for (const tone of ['success', 'warning', 'danger']) need(tone, `${tone}-soft`, 4.5)
  need('on-invert', 'invert', 4.5)
}
if (problems.length) throw new Error(`theme variants fail contrast:\n${problems.join('\n')}`)

const variantCss = variants
  .filter((v) => Object.keys(v.values).length + Object.keys(v.shadow ?? {}).length > 0)
  .map((v) => {
    const base = Object.fromEntries(colors.map((t) => [t.name, resolve(t.value, v.theme)]))
    const c = variantColors(v)
    const lines = [
      ...colors.filter((t) => c[t.name] !== base[t.name]).map((t) => `  --${t.name}: ${c[t.name]};`),
      ...Object.entries(v.shadow ?? {}).map(([name, value]) => `  --${shadowVar(name)}: ${value};`),
    ]
    return `[data-theme='${v.theme}'][data-variant='${v.id}'] {\n${lines.join('\n')}\n}\n`
  })
  .join('\n')

const families = tokens.type.families
const styles = tokens.type.groups.flatMap((g) => g.styles.map((s) => ({ ...s, family: g.family })))
const textVars = styles
  .map((s) =>
    [
      `  --text-${s.name}: ${s.fontSize};`,
      `  --text-${s.name}--line-height: ${s.lineHeight};`,
      s.letterSpacing ? `  --text-${s.name}--letter-spacing: ${s.letterSpacing};` : null,
      `  --text-${s.name}--font-weight: ${s.fontWeight};`,
    ]
      .filter(Boolean)
      .join('\n'),
  )
  .join('\n')

// The selectors aren't tied to :root, so an element can draw a different theme inside the page (the
// variant previews in Settings): it takes data-theme and data-variant like <html> does.
const css = `/* Generated by packages/tokens/scripts/build.mjs from tokens.json. Do not edit. */
:root,
[data-theme='dark'] {
  color-scheme: dark;
${themeVars('dark')}
}

[data-theme='light'] {
  color-scheme: light;
${themeVars('light')}
}

${variantCss}
@theme inline {
  --color-*: initial;
  --color-transparent: transparent;
  --color-current: currentColor;
${colors.map((t) => `  --color-${t.name}: var(--${t.name});`).join('\n')}
  --shadow-lg: var(--elevation-lg);
  --shadow-focus: var(--focus-ring);
}

@theme {
  --font-sans: ${families.sans};
  --font-mono: ${families.mono};
  --text-*: initial;
${textVars}
  --radius-*: initial;
${tokens.radius.tokens.map((t) => `  --radius-${t.name.replace('radius-', '')}: ${t.value};`).join('\n')}
}
`
writeFileSync(join(out, 'theme.css'), css)

const ts = `// Generated by packages/tokens/scripts/build.mjs from tokens.json. Do not edit.
export const colors = ${JSON.stringify(
  Object.fromEntries(
    colors.map((t) => [t.name, { dark: resolve(t.value, 'dark'), light: resolve(t.value, 'light') }]),
  ),
  null,
  2,
)} as const

export type ColorToken = keyof typeof colors

/** The variants of each theme; the first of each is the default. Colours are the resolved tokens. */
export const themeVariants = ${JSON.stringify(
  variants.map((v) => ({
    id: v.id,
    theme: v.theme,
    name: v.name,
    description: v.description,
    colors: variantColors(v),
  })),
  null,
  2,
)} as const

export type ThemeVariant = (typeof themeVariants)[number]
export type DarkVariantId = Extract<ThemeVariant, { theme: 'dark' }>['id']
export type LightVariantId = Extract<ThemeVariant, { theme: 'light' }>['id']

export const typeStyles = ${JSON.stringify(Object.fromEntries(styles.map((s) => [s.name, s])), null, 2)} as const

export const fontFamilies = ${JSON.stringify(families, null, 2)} as const

export const sizes = ${JSON.stringify(Object.fromEntries(tokens.size.tokens.map((t) => [t.name, t.value])), null, 2)} as const
`
writeFileSync(join(out, 'tokens.ts'), ts)
console.log(
  `tokens: ${colors.length} colors, ${variants.length} theme variants, ${styles.length} type styles → src/generated`,
)
