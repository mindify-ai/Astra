# Astra Extension Protocol (AXP), version 1

People make Astra look the way they work: a color theme, a file icon pack, the colours their code is
highlighted in. Thousands of these already exist as VS Code extensions. This protocol lets Astra install them as
they are, and lets anyone publish one package that installs in VS Code, VSCodium and Astra alike.

The design in four lines:

- **An Astra extension is a VS Code extension.** The package is a `.vsix`; the contributions are VS Code's
  (`themes`, `iconThemes`), read the way VS Code reads them. Nothing new to learn, nothing to port.
- **Open distribution.** Astra installs from any registry that speaks the read-only
  [Open VSX](https://open-vsx.org) API (open-vsx.org by default, or one an organisation runs), or from a `.vsix`
  file. The Visual Studio Marketplace is not used: its terms allow only Microsoft's products to download from it.
- **Declarative only.** Astra applies what an extension _draws_. An extension's code (`main`, `browser`) never
  runs, so installing one can't run anything on your machine, read your files or reach the network.
- **Converted once, at install.** A package is read, checked and converted into Astra's own form (design tokens,
  syntax slots, icon images), which is what the device keeps. Drawing an installed theme costs nothing more than
  a built-in one.

Code: `packages/client/src/extensions/` (reading, converting, the registry client, the store),
`packages/app/src/extensions.tsx` (applying them) and `packages/app/src/screens/Extensions.tsx` (the screen).
A complete example extension, which is also the test fixture: `fixtures/extensions/starter/`.

## Contents

1. [Packages](#packages)
2. [What Astra applies](#what-astra-applies)
3. [Color themes](#color-themes)
4. [Syntax highlighting](#syntax-highlighting)
5. [File icon themes](#file-icon-themes)
6. [The `astra` section](#the-astra-section)
7. [Registry](#registry)
8. [Installing: the entry points](#installing-the-entry-points)
9. [On the device](#on-the-device)
10. [Trust](#trust)
11. [Making an extension](#making-an-extension)
12. [What comes next](#what-comes-next)

## Packages

A package is a VSIX: a zip with `extension.vsixmanifest`, `[Content_Types].xml` and the extension's files under
`extension/`, exactly as `vsce package` and `ovsx` produce it.

| Rule              | Value                                                                                          |
| ----------------- | ---------------------------------------------------------------------------------------------- |
| Package size      | at most 32 MB compressed                                                                       |
| Read from the zip | `.json`, `.jsonc`, `.svg`, `.png` under `extension/` only; every other entry is never inflated |
| Unpacked          | at most 64 MB and 20 000 entries                                                               |
| Paths             | resolved inside `extension/` (`./`, `../`, `\`); absolute paths, URLs and escapes are refused  |
| JSON              | JSON with comments and trailing commas (JSONC), as VS Code reads it; a UTF-8 BOM is allowed    |

**Identity.** An extension's id is `publisher.name` from `extension/package.json`, lower-cased: the same id as
VS Code and Open VSX (`zhuangtongfa.material-theme`). Installing an id that is already installed replaces it
(an update or a downgrade).

**`package.json`.** Astra reads `publisher`, `name`, `version` (required), `displayName`, `description`,
`engines`, `main`, `browser` and `contributes`. `engines.vscode` is VS Code's and is not checked: the
contributions Astra reads have been stable since VS Code 1.0.

**`engines.astra`** (optional) names the versions of this protocol an extension needs. This is protocol version
**1**. Ranges name the major version: `*`, `1`, `^1`, `^1.0.0`, `~1.2`, `>=1`. A range that starts above 1
(`^2`, `>=2`) is refused with _"This extension needs a newer Astra"_. VS Code ignores the field.

## What Astra applies

| Contribution (VS Code)                                 | In Astra                                                                                      |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| `themes` (color themes)                                | **Applied**: a variant of the dark or light theme ([Color themes](#color-themes))             |
| … their `tokenColors`                                  | **Applied**: the code editor's and notebooks' syntax colours ([Syntax](#syntax-highlighting)) |
| `iconThemes` (file icons)                              | **Applied**: explorer, tabs and file lists ([File icon themes](#file-icon-themes))            |
| … `semanticTokenColors`                                | Not yet: Astra's editor has no semantic tokens                                                |
| `grammars`, `languages`                                | Not yet ([What comes next](#what-comes-next)); files keep Astra's highlighting                |
| `snippets`                                             | Not yet                                                                                       |
| `productIconThemes`                                    | Not applied: Astra keeps its own interface icons                                              |
| `commands`, `configuration`, `keybindings`, `views`, … | Never: they need the extension's code                                                         |
| `main`, `browser` (code)                               | **Never runs**                                                                                |

A package with neither a color theme nor a file icon theme is refused (_"Nothing here Astra can apply"_). One
with both, or with code beside them, is installed for the parts Astra applies, and the Extensions screen lists
what it left out under _notes_: theme packs such as One Dark Pro ship a little code for their settings, and still
install.

## Color themes

```jsonc
// package.json
"contributes": {
  "themes": [{ "label": "Starter Dark", "uiTheme": "vs-dark", "path": "./themes/starter-dark.json" }]
}
```

`uiTheme` decides which Astra theme the color theme is a variant of: `vs-dark` and `hc-black` → **dark**,
`vs` and `hc-light` → **light**. `label` (or `id`) names it; an entry without a label, path or valid `uiTheme` is
left out.

The theme file is VS Code's: `colors` (workbench colour ids), `tokenColors` (TextMate rules), and `include` (a
base file, followed up to 8 deep; the including file wins for `colors`, and its rules come after the included
ones). `tokenColors` given as a path to a `.tmTheme` file is not read yet; the theme installs without its syntax
colours and says so.

### Colours accepted

Only hex colours, in VS Code's four forms: `#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`. They are stored as
`#RRGGBB` or `#RRGGBBAA`. Anything else (`red`, `rgb()`, a string with a `;`) is dropped, never escaped: the
values end up in a style sheet.

### Workbench colours → design tokens

A theme is drawn over the **house look** of its theme (the first variant in `packages/tokens/tokens.json`), so
every token it doesn't give keeps Astra's value. For each token, the first VS Code colour present wins:

| Astra token            | VS Code colour ids (first present wins)                                                                        |
| ---------------------- | -------------------------------------------------------------------------------------------------------------- |
| `surface-sunken`       | `editor.background` (code wells: the editor itself)                                                            |
| `surface`              | `sideBar.background`, `editor.background`                                                                      |
| `surface-alt`          | `activityBar.background`, `titleBar.activeBackground`, `sideBarSectionHeader.background`, `sideBar.background` |
| `surface-raised`       | `editorWidget.background`, `input.background`, `dropdown.background`                                           |
| `surface-overlay`      | `menu.background`, `quickInput.background`, `editorWidget.background`                                          |
| `line-subtle`          | `editorIndentGuide.background1`, `editorIndentGuide.background`, `tree.indentGuidesStroke`                     |
| `line`                 | `sideBar.border`, `editorGroup.border`, `panel.border`, `contrastBorder`                                       |
| `line-strong`          | `input.border`, `dropdown.border`, `checkbox.border`, `contrastBorder`                                         |
| `ink`                  | `editor.foreground`, `foreground`                                                                              |
| `ink-muted`            | `descriptionForeground`, `editorLineNumber.activeForeground`                                                   |
| `invert` / `on-invert` | `button.background` / `button.foreground` (Astra's solid button)                                               |
| `success`              | `gitDecoration.addedResourceForeground`, `terminal.ansiGreen`                                                  |
| `warning`              | `editorWarning.foreground`, `list.warningForeground`, `terminal.ansiYellow`                                    |
| `danger`               | `errorForeground`, `editorError.foreground`, `terminal.ansiRed`                                                |
| `selection`            | `editor.selectionBackground`                                                                                   |
| `selection-inactive`   | `editor.inactiveSelectionBackground`                                                                           |
| `selection-match`      | `editor.selectionHighlightBackground`, `editor.findMatchHighlightBackground`                                   |

Then, in order:

1. **Translucent colours** for anything but selections are laid over `editor.background`, so tokens stay opaque.
2. **Steps a theme leaves out** follow from its ground and text: `surface-alt/raised/overlay` are `surface` with
   3, 5 and 7 % of `ink`; `ink-muted` is `ink` 30 % toward `surface`; `line-strong` is 45 % of `ink`.
3. **Hairlines stay quiet.** A `line` above 2.2:1 or a `line-subtle` above 1.8:1 against `surface` (an accent
   border such as Dracula's purple) is replaced by `surface` with 15 % (8 %) of `ink`: in Astra these rule every
   section, not a few panels.
4. **Tints** (`*-soft`) are `surface` with 14 % of their tone; `focus` is `signal`; `chart-1` is `ink` and
   `chart-4` is `line-strong`.
5. **Contrast.** The rules the token build checks for Astra's own variants (`packages/tokens/scripts/build.mjs`)
   hold for every extension theme: `ink`, `ink-muted`, `signal`, `success`, `warning` and `danger` at 4.5:1 on
   all five surfaces, `line-strong` at 3:1, each tone at 4.5:1 on its tint, `on-invert` at 4.5:1 on `invert`. A
   colour that fails moves toward white (dark) or black (light) in 5 % steps until it passes; a button pair that
   can't is replaced by `ink` on `surface`. The screen notes how many colours moved.

Tokens that carry meaning across themes are never set by an extension: `brand`, the window controls, the data
markings, `scrim` and `on-media`. `signal` (Mindify AI green) stays unless the [`astra` section](#the-astra-section)
sets it.

### How a theme is drawn

Each color theme gets a **variant id**: `ext-` and a slug of `publisher.name-label`, lower-case letters, digits
and hyphens only, at most 80 characters (`ext-mindify-astra-starter-starter-dark`). The app writes one rule per
theme into a single `<style id="astra-extension-themes">`, scoped exactly like the built-in variants:

```css
[data-theme="dark"][data-variant="ext-mindify-astra-starter-starter-dark"] {
  color-scheme: dark;
  --surface: #101216;
  --surface-sunken: #14161b;
  /* … every themeable token … */
  --syntax-keyword: #c792ea;
  --syntax-comment-style: italic;
}
```

Choosing the theme (Settings → Appearance, or **Use** on the Extensions screen) sets `data-variant` on the
document, as for Graphite or Paper; the theme previews in Settings are drawn the same way. Everything that reads
tokens follows, the terminal and 3-D views included.

## Syntax highlighting

Astra's code editor (CodeMirror) and notebook cells highlight through fixed **syntax slots**. Each slot has the
TextMate scopes that stand for it, most specific first; a theme's `tokenColors` are matched against them as VS
Code matches them:

| Slot                   | Scopes probed                                                                                                        | Default token          |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| `keyword`              | `keyword.control`, `keyword`, `storage.type`, `storage.modifier`                                                     | `chart-3`              |
| `operator`             | `keyword.operator`                                                                                                   | `ink-muted`            |
| `string`               | `string.quoted.double`, `string`                                                                                     | `signal`               |
| `number`               | `constant.numeric`                                                                                                   | `warning`              |
| `constant`             | `constant.language`, `constant`                                                                                      | `warning`              |
| `regexp`               | `string.regexp`                                                                                                      | `danger`               |
| `escape`               | `constant.character.escape`                                                                                          | `danger`               |
| `comment`              | `comment.line.double-slash`, `comment.line`, `comment`                                                               | `ink-muted`, italic    |
| `type`                 | `entity.name.type`, `support.type`, `entity.name.class`, `support.class`                                             | `success`              |
| `namespace`            | `entity.name.namespace`, `entity.name.type.module`                                                                   | `success`              |
| `function`             | `entity.name.function`, `support.function`, `meta.function-call`                                                     | `ink`, 600             |
| `property`             | `variable.other.property`, `variable.other.object.property`, `support.type.property-name`, `meta.object-literal.key` | `marking-confidential` |
| `attribute`            | `entity.other.attribute-name`                                                                                        | `marking-confidential` |
| `tag`                  | `entity.name.tag`                                                                                                    | `chart-3`              |
| `variable`             | `variable.other.readwrite`, `variable.other`, `variable`                                                             | `ink`                  |
| `punctuation`          | `punctuation.separator`, `punctuation`                                                                               | `ink-muted`            |
| `meta`                 | `meta.decorator`, `entity.name.function.decorator`, `storage.type.annotation`                                        | `ink-muted`            |
| `heading`              | `markup.heading`, `entity.name.section`                                                                              | `ink`, 600             |
| `link`                 | `markup.underline.link`, `string.other.link`                                                                         | `chart-3`, underlined  |
| `emphasis` · `strong`  | `markup.italic` · `markup.bold`                                                                                      | italic · 600           |
| `inserted` · `deleted` | `markup.inserted` · `markup.deleted`                                                                                 | `signal` · `danger`    |
| `invalid`              | `invalid.illegal`, `invalid`                                                                                         | `danger`               |

**Matching.** A rule's `scope` is a string (comma-separated) or an array of selectors. A selector `S` matches a
probe `P` when `P` is `S` or starts with `S.`; the deepest selector (most dot-separated parts) wins, and among
equals the later rule wins. `foreground` and `fontStyle` are resolved separately, as in VS Code, so a rule that
only sets italics doesn't clear a colour. Each slot takes the first of its probes that something matches.
Descendant selectors (`meta.embedded string`) and exclusions (`a - b`) are skipped: they apply in a context the
editor's parser doesn't have, and would colour the wrong text. `fontStyle` words are `italic`, `bold`,
`underline`; `""` resets all three.

**Drawing.** A slot becomes four CSS variables on the theme's rule: `--syntax-<slot>` (colour),
`--syntax-<slot>-style` (`italic`/`normal`), `--syntax-<slot>-weight` (`600`/`400`) and
`--syntax-<slot>-decoration` (`underline`/`none`). The editor's highlight style reads
`var(--syntax-keyword, var(--chart-3))` and so on, so with no extension theme chosen nothing changes, and a
theme that leaves a slot out keeps Astra's look for it.

## File icon themes

```jsonc
"contributes": {
  "iconThemes": [{ "id": "starter-icons", "label": "Starter Icons", "path": "./icons/starter-icons.json" }]
}
```

The icon theme file is VS Code's: `iconDefinitions`, `file`, `folder`, `folderExpanded`, `fileExtensions`,
`fileNames`, `folderNames`, `folderNamesExpanded`, `languageIds`, and a `light` section that overrides any of them
on the light theme. Its id in Astra is `<extension id>/<icon theme id>`.

- **Icons.** A definition's `iconPath` (relative to the icon theme file) must be an SVG or PNG in the package, at
  most 256 KB. Each becomes a `data:image/svg+xml` or `data:image/png` URL, drawn with `<img>`: an SVG shown as
  an image runs no script and loads nothing. Definitions that are font glyphs (`fontCharacter`, as in Seti) are
  not drawn yet; those names keep Astra's icon. An icon theme with no drawable icon is refused.
- **Choosing an icon**, as VS Code does: the exact file name (`fileNames`, case-insensitive); then each compound
  extension from the longest (`app.spec.ts` tries `spec.ts`, then `ts`); then the file's language through
  `languageIds` (Astra maps common extensions to VS Code's language ids: `ts` → `typescript`, `rs` → `rust`, …);
  then `file`. Folders: `folderNamesExpanded` (when open), `folderExpanded`, `folderNames`, then `folder`. On the
  light theme each table is looked up in `light` first. No match at all: Astra's own icon.
- `highContrast`, `rootFolder*`, `fonts` and `hidesExplorerArrows` are not read yet.

`FileIcon` in `@astra/ui` takes the icon from a `FileIconSourceContext` when the app provides one (an icon theme
is chosen), and otherwise draws its own. The file name beside an icon always carries the meaning; icons are
decorative (`alt=""`).

## The `astra` section

A color theme file may carry an `astra` object for values VS Code has no colour id for, or to set Astra's tokens
exactly instead of through the mapping. VS Code ignores it at run time (its theme schema may flag it while you
edit the file). Schema: [`docs/schemas/astra-color-theme.schema.json`](schemas/astra-color-theme.schema.json).

```jsonc
{
  "colors": { "editor.background": "#14161B" },
  "tokenColors": [],
  "astra": {
    "tokens": { "signal": "#8CD44A", "line": "#22262E" },
    "syntax": { "function": { "foreground": "#82AAFF", "fontStyle": "bold" } }
  }
}
```

- `astra.tokens`: any [themeable token](#workbench-colours--design-tokens) → hex colour. It overrides the mapping
  (setting a tone without its tint re-derives the tint). The contrast rules still apply.
- `astra.syntax`: any [slot](#syntax-highlighting) → `{ "foreground", "fontStyle" }`, as in `tokenColors`. It
  overrides the matched rule for that slot.
- Unknown keys, unknown tokens and non-hex values are left out, with a note.

## Registry

Astra uses the read-only part of the [Open VSX API](https://open-vsx.org/swagger-ui/index.html). Any server that
serves these paths, with `Access-Control-Allow-Origin` (the web app calls it from the browser), works as a
registry:

| Call                                                               | Use                                                |
| ------------------------------------------------------------------ | -------------------------------------------------- |
| `GET {registry}/api/-/search?query=&category=Themes&size=&offset=` | Search (`extensions[]`)                            |
| `GET {registry}/api/{namespace}/{name}[/{version}]`                | One extension, latest unless a version is given    |
| `files.download` from that answer                                  | The `.vsix` (redirects are followed; https only)   |
| `files.sha256` from that answer                                    | The package's SHA-256 as hex; checked when present |

From each answer Astra reads `namespace`, `name`, `version`, `displayName`, `description`, `downloadCount`,
`verified` and `files.{download,sha256,icon}`. Entries without a namespace, name, version or an https download
link are skipped; links that aren't https are dropped. Registry icons are not shown yet (the desktop app's
content policy allows images from the app and `data:` only).

**The registry address** is a per-device preference (Extensions → Registry): https, no user name, query or
fragment (`http://localhost` is allowed for development). Default: `https://open-vsx.org`. To run your own, deploy
[Open VSX](https://github.com/eclipse/openvsx) or any server with the four calls above.

## Installing: the entry points

| Entry                                 | What happens                                                                                                                                                       |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Extensions** screen (`/extensions`) | Search the registry (an exact `publisher.name` opens that extension), **Install**, **Update to x.y**, **Install from file** (`.vsix`), **Use** a theme, **Remove** |
| Settings → Appearance                 | Installed color themes appear beside Graphite, Midnight, Paper…; installed icon themes under _File icons_; a link to Extensions                                    |
| Command palette                       | _Extensions: themes and icon packs_                                                                                                                                |
| Install link (web)                    | `https://<app>/extensions?install=publisher.name`                                                                                                                  |
| Install link (desktop)                | `astra://extensions/install?id=publisher.name` (reserved; see [What comes next](#what-comes-next))                                                                 |

An **install link never installs by itself**. It opens the Extensions screen with the extension filled in and
asks: _"Install publisher.name from open-vsx.org? Astra applies its color themes and file icons; any code in it
never runs."_ Nothing is fetched until the person confirms. A link whose `install` is not a valid id says so and
offers nothing to press. Links install from the device's own registry, never from one named in the link.

Installing from the registry checks that the package's `publisher.name` is the one asked for; a mismatch is
refused. Installing does not choose the theme: **Use** (or Settings) does.

## On the device

Extensions are kept **per device**, like the theme: they are preferences, not workspace data, and never go to
the relay.

| Where                                      | What                                                                                                                                                                                                                             |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| IndexedDB `astra-extensions` / `installed` | One record per extension id (`InstalledExtension`, format `astra.extension` v1): metadata, source, the package's SHA-256, the converted color and icon themes, the notes. A record with another format or version is passed over |
| `localStorage astra.themeVariants`         | The chosen variant of each theme; an `ext-…` id is kept even before its extension is installed here (the theme draws in its house look until it is)                                                                              |
| `localStorage astra.iconTheme`             | The chosen icon theme id, or empty for Astra's icons                                                                                                                                                                             |
| `localStorage astra.extensionThemes`       | The converted color themes from the last run, so the chosen one draws on the first frame                                                                                                                                         |
| `localStorage astra.extensionRegistry`     | The registry address, if not open-vsx.org                                                                                                                                                                                        |

Settings → Configuration exports and imports the chosen variant and icon theme with the other preferences (not
the extensions themselves). Removing an extension that is in use puts Astra's own look and icons back.

## Trust

What an extension can and can't do, and why:

- **No code runs.** `main`, `browser`, commands and settings are never loaded; there is no extension host. This
  is the whole security model, and why declarative contributions are the only ones applied.
- **Style sheets from validated values only.** Every value written into the theme style sheet is a hex colour
  that passed `normalizeHex` or one of a few fixed keywords (`italic`, `600`, `none`…), and every selector is a
  variant id matching `ext-[a-z0-9-]{1,80}`; the CSS is regenerated from the stored themes through the same
  check, so a damaged store can't inject rules.
- **Images, not markup.** Icons are `data:` URLs in `<img>`; SVG in an image runs no script and fetches nothing.
- **Bounded unpacking.** Size, entry-count and path limits above; only the file types Astra reads are inflated.
- **Links ask first**, and never choose the registry.
- **Checksum, not signature.** The SHA-256 Astra checks comes from the same registry, over the same TLS, as the
  package: it catches damage in transit or on the CDN, not a registry or a publisher account that serves a bad
  package. Trust in what you install is trust in the registry and its publisher. Open VSX also signs packages
  (`files.signature`, a `.sigzip`, with `files.publicKey`); verifying that is not done yet. Open VSX signs with
  Ed25519, which Astra's cryptography policy lists as restricted (standalone classical ECC), so adopting it needs
  a security-owner decision and review first. Since no code runs, the most a bad package can do is draw badly.

## Making an extension

Start from `fixtures/extensions/starter/`: two color themes (the light one `include`s a base file), an `astra`
section, and a small icon theme with `light` overrides and a font glyph Astra notes and skips.

1. Write `package.json` with `publisher`, `name`, `version`, `engines.vscode`, optionally `engines.astra: "^1"`,
   and `contributes.themes` / `contributes.iconThemes`. Add `"categories": ["Themes"]` so Astra's search finds
   it.
2. Write the theme in VS Code's format. Check it in VS Code (_Developer: Generate Color Theme From Current
   Settings_ is a good start) and in Astra (**Install from file**: the notes list anything left out or adjusted).
3. Package and publish:

   ```bash
   npx @vscode/vsce package
   ```

   ```bash
   npx ovsx publish <name>-<version>.vsix -p <open-vsx token>
   ```

4. Share `https://<app>/extensions?install=<publisher>.<name>`.

## What comes next

1. **Grammars and languages.** TextMate grammars need the Oniguruma regex engine (WebAssembly) and
   `vscode-textmate`, loaded only when a file of that language opens, mapping TextMate scopes onto the same syntax
   slots. Until then, `languages` could already map new file extensions to Astra's built-in highlighting.
2. **Font glyph icons** (`fontCharacter`, `fonts`) through `FontFace` from the package's font, and `highContrast`.
3. **Signature verification** of Open VSX packages, after the cryptography review above.
4. **Updates.** Check installed extensions against the registry and offer **Update** in the installed list.
5. **The desktop link scheme** `astra://extensions/install?id=…` through Tauri's deep-link plugin, opening the
   same confirmation.
6. **Recommended extensions per repository.** `.astra/extensions.json` (or `.vscode/extensions.json`'s
   `recommendations`) offered, never installed silently, when a repository opens.
7. **Semantic token colours** once the editor has a language server's semantic tokens.
