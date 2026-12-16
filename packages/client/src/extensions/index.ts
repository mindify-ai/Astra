export { contrast, normalizeHex } from './color'
export {
  colorThemesCss,
  convertColorTheme,
  isExtensionVariant,
  loadColorTheme,
  type RawColorTheme,
  type TokenColorRule,
  type UiTheme,
  variantId,
} from './colorTheme'
export { iconFor, loadIconTheme } from './iconTheme'
export {
  APPLIED_CONTRIBUTIONS,
  allowsProtocol,
  type ExtensionManifest,
  readExtension,
  readManifest,
} from './install'
export { parseJsonc } from './jsonc'
export {
  DEFAULT_REGISTRY,
  EXTENSION_ID,
  type ExtensionRegistry,
  normalizeRegistryUrl,
  OpenVsxRegistry,
  parseExtensionId,
  type RegistryExtension,
  type RegistrySearch,
} from './registry'
export {
  defaultExtensionStore,
  type ExtensionStore,
  idbExtensionStore,
  isInstalledExtension,
  memoryExtensionStore,
} from './store'
export * from './types'
export { type ExtensionPackage, MAX_PACKAGE_BYTES, openVsix, resolvePath } from './vsix'
