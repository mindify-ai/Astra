# Astra Starter

A complete Astra extension, and a template for your own: two color themes (one includes a shared base file) and
a file icon theme. It is a plain VS Code extension, so the same package installs in VS Code, VSCodium and Astra.

```bash
npx @vscode/vsce package     # → astra-starter-1.0.0.vsix
npx ovsx publish astra-starter-1.0.0.vsix -p <open-vsx token>
```

Install the `.vsix` in Astra from **Extensions → Install from file**, or publish it to Open VSX and install it
by id (`mindify.astra-starter`). The `astra` section in `themes/starter-dark.json` sets Astra's design tokens
and syntax slots exactly; VS Code ignores it. See [docs/EXTENSIONS.md](../../../docs/EXTENSIONS.md).

The Astra test suites build this folder into a `.vsix` and install it (`packages/client/test/extensions.test.ts`).
