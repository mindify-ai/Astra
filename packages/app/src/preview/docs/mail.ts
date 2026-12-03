import { DocumentError, dataUrl, decodeGuess, decodeText, imageMime, Reader, utf16le } from './bytes'
import { type Cfb, readCfb } from './cfb'
import { externalHref, type RichNode, sanitizeHtml } from './html'

export interface MailAddress {
  name: string
  address: string
}

export interface MailAttachment {
  name: string
  type: string | null
  size: number
  /** Shown inside the body (a picture the message refers to) rather than listed as a file. */
  inline: boolean
}

/** A mail message, from an Outlook .msg file or an .eml file. Read, never changed. */
export interface Mail {
  kind: 'msg' | 'eml'
  readOnly: true
  subject: string
  from: MailAddress | null
  to: MailAddress[]
  cc: MailAddress[]
  bcc: MailAddress[]
  date: Date | null
  text: string | null
  /** The HTML body, sanitized. Remote pictures are never fetched; `remote` counts those left out. */
  html: RichNode[] | null
  remote: number
  attachments: MailAttachment[]
  /** Something the reader should know: the item isn't a mail, or its body is in a form not decoded. */
  note: string | null
}

/** Sanitizes a message's HTML body. Pictures come only from the message itself (`cid:` parts). */
function mailHtml(html: string, inline: Map<string, string>): { nodes: RichNode[]; remote: number } {
  let remote = 0
  const nodes = sanitizeHtml(html, {
    image(src) {
      if (/^cid:/i.test(src)) return inline.get(src.slice(4).toLowerCase()) ?? null
      if (/^data:image\/(png|jpeg|gif|webp|bmp);base64,/i.test(src)) return src
      // Fetching a remote picture tells its server the message was opened, and when.
      remote++
      return null
    },
    link(href) {
      const external = externalHref(href)
      return external ? { href: external } : null
    },
  })
  return { nodes, remote }
}

// ── Outlook .msg ───────────────────────────────────────────────────────────

export function openMsg(bytes: Uint8Array): Mail {
  const cfb = readCfb(bytes, 'Outlook message')
  if (!cfb.read('__properties_version1.0')) {
    throw new DocumentError("This file isn't an Outlook message: it has no message properties.")
  }
  const root = properties(cfb, '', 32)
  const codepage = root.long(0x3fde) ?? root.long(0x3ffd)
  const read = (base: string) => stringReader(cfb, base, codepage)
  const str = read('')

  const recipients: { address: MailAddress; type: number }[] = []
  const attachments: MailAttachment[] = []
  const inline = new Map<string, string>()
  for (const e of cfb.children('')) {
    if (!e.storage) continue
    if (/^__recip_version1\.0_#/i.test(e.name)) {
      const s = read(e.path)
      const smtp = s(0x39fe) ?? s(0x3003) ?? ''
      recipients.push({
        address: { name: s(0x3001) ?? '', address: smtp.startsWith('/') ? '' : smtp },
        type: properties(cfb, e.path, 8).long(0x0c15) ?? 1,
      })
    } else if (/^__attach_version1\.0_#/i.test(e.name)) {
      const s = read(e.path)
      const props = properties(cfb, e.path, 8)
      const embedded = props.long(0x3705) === 5
      const name = s(0x3707) ?? s(0x3704) ?? s(0x3001) ?? (embedded ? 'Embedded message' : 'Attachment')
      const data = cfb.read(`${e.path}/__substg1.0_37010102`)
      const contentId = s(0x3712)?.replace(/^<|>$/g, '').toLowerCase() ?? null
      const mime = imageMime(name)
      if (contentId && data && mime && mime !== 'image/svg+xml') inline.set(contentId, dataUrl(data, mime))
      attachments.push({
        name,
        type: s(0x370e) ?? (embedded ? 'message/rfc822' : null),
        size:
          data?.length ??
          cfb.entries.filter((x) => x.path.startsWith(`${e.path}/`)).reduce((n, x) => n + x.size, 0),
        inline: contentId !== null && inline.has(contentId),
      })
    }
  }

  const htmlBytes = cfb.read('__substg1.0_10130102')
  const htmlText = htmlBytes ? decodeHtmlBytes(htmlBytes, codepage) : str(0x1013)
  const html = htmlText ? mailHtml(htmlText, inline) : null
  const text = str(0x1000)
  const kind = (str(0x001a) ?? 'IPM.Note').toUpperCase()
  const notes: string[] = []
  if (!kind.startsWith('IPM.NOTE') && kind !== 'IPM') {
    const names: [string, string][] = [
      ['IPM.APPOINTMENT', 'a calendar item'],
      ['IPM.SCHEDULE', 'a meeting request'],
      ['IPM.CONTACT', 'a contact'],
      ['IPM.TASK', 'a task'],
      ['IPM.STICKYNOTE', 'a note'],
    ]
    const what = names.find(([prefix]) => kind.startsWith(prefix))?.[1] ?? 'not a mail message'
    notes.push(`This Outlook item is ${what}; only its subject and text are shown.`)
  }
  if (!text && !html && cfb.read('__substg1.0_10090102')) {
    notes.push('The body of this message is stored as compressed rich text, which Astra doesn’t decode.')
  }

  const sender = str(0x5d01) ?? str(0x0c1f) ?? str(0x0065) ?? ''
  const senderName = str(0x0c1a) ?? str(0x0042) ?? ''
  const of = (type: number) => recipients.filter((r) => r.type === type).map((r) => r.address)
  return {
    kind: 'msg',
    readOnly: true,
    subject: str(0x0037) ?? '',
    from: sender || senderName ? { name: senderName, address: sender.startsWith('/') ? '' : sender } : null,
    to: of(1),
    cc: of(2),
    bcc: of(3),
    date: root.time(0x0039) ?? root.time(0x0e06),
    text: text ?? null,
    html: html?.nodes ?? null,
    remote: html?.remote ?? 0,
    attachments,
    note: notes.join(' ') || null,
  }
}

/** A storage's string properties: UTF-16 streams, or 8-bit ones in the message's code page. */
function stringReader(cfb: Cfb, base: string, codepage: number | null) {
  const prefix = base ? `${base}/` : ''
  return (id: number): string | null => {
    const tag = id.toString(16).toUpperCase().padStart(4, '0')
    const wide = cfb.read(`${prefix}__substg1.0_${tag}001F`)
    if (wide) return utf16le(wide).replace(/\0+$/, '')
    const narrow = cfb.read(`${prefix}__substg1.0_${tag}001E`)
    if (!narrow) return null
    return (codepage ? decodeText(narrow, codepage) : decodeGuess(narrow, 1252)).replace(/\0+$/, '')
  }
}

/** The fixed-size properties of a storage: numbers and times, in 16-byte entries after a header. */
function properties(cfb: Cfb, base: string, headerSize: number) {
  const data = cfb.read(base ? `${base}/__properties_version1.0` : '__properties_version1.0')
  const r = data ? new Reader(data) : null
  const find = (id: number, type: number): number | null => {
    if (!r) return null
    for (let o = headerSize; o + 16 <= r.length; o += 16) {
      if (r.u16(o) === type && r.u16(o + 2) === id) return o + 8
    }
    return null
  }
  return {
    long(id: number): number | null {
      const at = find(id, 0x0003)
      return at === null || !r ? null : r.i32(at)
    },
    /** A time stored as 100-nanosecond ticks since 1601. */
    time(id: number): Date | null {
      const at = find(id, 0x0040)
      if (at === null || !r) return null
      const ticks = r.u32(at + 4) * 2 ** 32 + r.u32(at)
      const ms = ticks / 10000 - 11_644_473_600_000
      return ticks === 0 || !Number.isFinite(ms) ? null : new Date(ms)
    },
  }
}

function decodeHtmlBytes(bytes: Uint8Array, codepage: number | null): string {
  if (codepage) return decodeText(bytes, codepage)
  const head = decodeText(bytes.subarray(0, 2048), 1252)
  const declared = /charset\s*=\s*["']?([\w-]+)/i.exec(head)?.[1]
  return declared ? decodeText(bytes, declared) : decodeGuess(bytes, 1252)
}

// ── Internet mail (.eml) ───────────────────────────────────────────────────

/** Bytes as a string of the same length, one character per byte, so offsets and MIME boundaries line up. */
function binary(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return out
}
function unbinary(text: string): Uint8Array {
  const out = new Uint8Array(text.length)
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff
  return out
}

interface Part {
  headers: Map<string, string>
  body: string
}

function splitPart(raw: string): Part {
  const m = /\r?\n\r?\n/.exec(raw)
  const head = m ? raw.slice(0, m.index) : raw
  const headers = new Map<string, string>()
  // A header continues on the next line when that line starts with whitespace.
  for (const line of head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const name = line.slice(0, colon).trim().toLowerCase()
    if (!headers.has(name)) headers.set(name, line.slice(colon + 1).trim())
  }
  return { headers, body: m ? raw.slice(m.index + m[0].length) : '' }
}

/** Decodes `=?charset?B?…?=` words in a header, and reads raw 8-bit text as UTF-8 when it is. */
function headerText(value: string | undefined): string {
  if (!value) return ''
  const joined = value.replace(/(\?=)\s+(=\?)/g, '$1$2')
  const decoded = joined.replace(
    /=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g,
    (_m, charset: string, enc: string, data: string) => {
      try {
        const bytes =
          enc.toLowerCase() === 'b'
            ? unbinary(atob(data))
            : unbinary(quotedPrintable(data.replaceAll('_', ' ')))
        return binary(new TextEncoder().encode(decodeText(bytes, charset.split('*')[0] as string)))
      } catch {
        return data
      }
    },
  )
  return decodeGuess(unbinary(decoded), 1252)
}

function quotedPrintable(text: string): string {
  return text
    .replace(/=\r?\n/g, '')
    .replace(/=([0-9A-Fa-f]{2})/g, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
}

/** A header's main value and its `name=value` parameters. */
function parameters(value: string | undefined): { value: string; params: Map<string, string> } {
  const params = new Map<string, string>()
  if (!value) return { value: '', params }
  const parts = value.match(/(?:[^;"]|"(?:[^"\\]|\\.)*")+/g) ?? []
  for (const p of parts.slice(1)) {
    const eq = p.indexOf('=')
    if (eq < 0) continue
    let name = p.slice(0, eq).trim().toLowerCase()
    let v = p
      .slice(eq + 1)
      .trim()
      .replace(/^"(.*)"$/s, '$1')
      .replace(/\\(.)/g, '$1')
    // RFC 2231: name*=utf-8''percent-encoded
    if (name.endsWith('*')) {
      name = name.slice(0, -1)
      const m = /^([^']*)'[^']*'(.*)$/.exec(v)
      if (m) {
        try {
          v = binary(
            new TextEncoder().encode(decodeText(unbinary(unescape(m[2] as string)), m[1] || 'utf-8')),
          )
        } catch {
          v = m[2] as string
        }
      }
    }
    if (!params.has(name)) params.set(name, v)
  }
  return { value: (parts[0] ?? '').trim().toLowerCase(), params }
}

export function parseAddresses(value: string): MailAddress[] {
  const out: MailAddress[] = []
  for (const part of value.match(/(?:[^,"<(]|"(?:[^"\\]|\\.)*"|<[^>]*>|\([^)]*\))+/g) ?? []) {
    const text = part.trim()
    if (text === '') continue
    const angle = /^(.*)<([^>]*)>\s*$/s.exec(text)
    if (angle) {
      const name = (angle[1] as string)
        .trim()
        .replace(/^"(.*)"$/s, '$1')
        .replace(/\\(.)/g, '$1')
      out.push({ name, address: (angle[2] as string).trim() })
    } else out.push({ name: '', address: text.replace(/\([^)]*\)/g, '').trim() })
  }
  return out
}

export function openEml(bytes: Uint8Array): Mail {
  const top = splitPart(binary(bytes))
  if (!top.headers.has('from') && !top.headers.has('subject') && !top.headers.has('date')) {
    throw new DocumentError("This file isn't a mail message: it has no message headers.")
  }
  let text: string | null = null
  let htmlSource: string | null = null
  const attachments: MailAttachment[] = []
  const inline = new Map<string, string>()

  const visit = (part: Part, depth: number) => {
    const type = parameters(part.headers.get('content-type') ?? 'text/plain')
    const disposition = parameters(part.headers.get('content-disposition'))
    if (type.value.startsWith('multipart/') && depth < 20) {
      const boundary = type.params.get('boundary')
      if (!boundary) return
      const pieces = part.body.split(
        new RegExp(
          `(?:^|\\r?\\n)--${boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:--)?[ \\t]*(?:\\r?\\n|$)`,
        ),
      )
      for (const piece of pieces.slice(1)) if (piece.trim() !== '') visit(splitPart(piece), depth + 1)
      return
    }
    const encoding = (part.headers.get('content-transfer-encoding') ?? '').trim().toLowerCase()
    const decode = (): Uint8Array => {
      if (encoding === 'base64') {
        try {
          return unbinary(atob(part.body.replace(/[^A-Za-z0-9+/=]/g, '')))
        } catch {
          return new Uint8Array(0)
        }
      }
      return unbinary(encoding === 'quoted-printable' ? quotedPrintable(part.body) : part.body)
    }
    const name = headerText(disposition.params.get('filename') ?? type.params.get('name'))
    const attached = disposition.value === 'attachment' || (name !== '' && !type.value.startsWith('text/'))
    if (!attached && type.value === 'text/plain' && text === null) {
      text = decodeText(decode(), type.params.get('charset') ?? 'utf-8')
    } else if (!attached && type.value === 'text/html' && htmlSource === null) {
      htmlSource = decodeText(decode(), type.params.get('charset') ?? 'utf-8')
    } else if ((type.value !== 'text/plain' && type.value !== 'text/html') || attached) {
      const data = decode()
      const contentId = part.headers.get('content-id')?.replace(/^<|>$/g, '').toLowerCase() ?? null
      const picture = /^image\/(png|jpeg|gif|webp|bmp)$/.test(type.value)
      if (contentId && picture) inline.set(contentId, dataUrl(data, type.value))
      attachments.push({
        name: name || (type.value === 'message/rfc822' ? 'Forwarded message.eml' : 'Attachment'),
        type: type.value || null,
        size: data.length,
        inline: contentId !== null && picture && disposition.value !== 'attachment',
      })
    }
  }
  visit(top, 0)

  const html = htmlSource === null ? null : mailHtml(htmlSource, inline)
  const list = (name: string) => parseAddresses(headerText(top.headers.get(name)))
  const date = new Date(top.headers.get('date') ?? '')
  return {
    kind: 'eml',
    readOnly: true,
    subject: headerText(top.headers.get('subject')),
    from: list('from')[0] ?? null,
    to: list('to'),
    cc: list('cc'),
    bcc: list('bcc'),
    date: Number.isNaN(date.getTime()) ? null : date,
    text,
    html: html?.nodes ?? null,
    remote: html?.remote ?? 0,
    attachments,
    note: null,
  }
}
