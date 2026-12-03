/** Byte helpers shared by the document parsers: bounds-checked little-endian reads and text decoding. */

/** A readable error for a damaged or unsupported file; the editor shows its message as-is. */
export class DocumentError extends Error {}

export class Reader {
  private readonly view: DataView
  readonly length: number

  constructor(readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    this.length = bytes.length
  }

  private check(offset: number, size: number) {
    if (offset < 0 || offset + size > this.length) throw new DocumentError('The file ends unexpectedly.')
  }
  u8(o: number): number {
    this.check(o, 1)
    return this.view.getUint8(o)
  }
  u16(o: number): number {
    this.check(o, 2)
    return this.view.getUint16(o, true)
  }
  i16(o: number): number {
    this.check(o, 2)
    return this.view.getInt16(o, true)
  }
  u32(o: number): number {
    this.check(o, 4)
    return this.view.getUint32(o, true)
  }
  i32(o: number): number {
    this.check(o, 4)
    return this.view.getInt32(o, true)
  }
  f64(o: number): number {
    this.check(o, 8)
    return this.view.getFloat64(o, true)
  }
  slice(start: number, end: number): Uint8Array {
    this.check(start, Math.max(0, end - start))
    return this.bytes.subarray(start, end)
  }
}

const decoders = new Map<string, TextDecoder>()
function decoder(label: string): TextDecoder {
  let d = decoders.get(label)
  if (!d) {
    d = new TextDecoder(label)
    decoders.set(label, d)
  }
  return d
}

export const utf16le = (bytes: Uint8Array): string => decoder('utf-16le').decode(bytes)
export const utf8 = (bytes: Uint8Array): string => decoder('utf-8').decode(bytes)

/** Windows code pages by number, as the Office binary formats and Outlook name them. */
const codePages: Record<number, string> = {
  437: 'ibm866',
  874: 'windows-874',
  932: 'shift_jis',
  936: 'gbk',
  949: 'euc-kr',
  950: 'big5',
  1200: 'utf-16le',
  1250: 'windows-1250',
  1251: 'windows-1251',
  1252: 'windows-1252',
  1253: 'windows-1253',
  1254: 'windows-1254',
  1255: 'windows-1255',
  1256: 'windows-1256',
  1257: 'windows-1257',
  1258: 'windows-1258',
  20127: 'windows-1252',
  20866: 'koi8-r',
  28591: 'windows-1252',
  28592: 'iso-8859-2',
  28595: 'iso-8859-5',
  28597: 'iso-8859-7',
  28599: 'windows-1254',
  28605: 'iso-8859-15',
  50220: 'iso-2022-jp',
  51932: 'euc-jp',
  51949: 'euc-kr',
  54936: 'gb18030',
  65001: 'utf-8',
}

/** Decodes with a named charset (a MIME label or a Windows code page); unknown ones read as Windows-1252. */
export function decodeText(bytes: Uint8Array, charset: string | number | null | undefined): string {
  const label = typeof charset === 'number' ? codePages[charset] : charset?.trim().toLowerCase()
  if (label) {
    try {
      return decoder(label).decode(bytes)
    } catch {
      // An encoding this runtime doesn't know: fall through.
    }
  }
  return decoder('windows-1252').decode(bytes)
}

/** UTF-8 when the bytes are valid UTF-8, else the fallback charset: for text whose encoding isn't stated. */
export function decodeGuess(bytes: Uint8Array, fallback: string | number | null = null): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return decodeText(bytes, fallback)
  }
}

export function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

const mimes: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jpe: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  avif: 'image/avif',
  svg: 'image/svg+xml',
}

/** The image type a browser can draw for this file name, or null (EMF, WMF, TIFF and the like). */
export function imageMime(name: string): string | null {
  const dot = name.lastIndexOf('.')
  return mimes[name.slice(dot + 1).toLowerCase()] ?? null
}

/**
 * An image as a `data:` URL. Documents carry their pictures inside the file; a data URL draws them without
 * a network request and under the desktop shell's content security policy, which has no `blob:` source.
 */
export function dataUrl(bytes: Uint8Array, mime: string): string {
  return `data:${mime};base64,${toBase64(bytes)}`
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}
