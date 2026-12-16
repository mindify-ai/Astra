/**
 * JSON with comments and trailing commas, as VS Code reads `package.json` contributions, color themes and icon
 * themes. Comments and trailing commas are blanked out (strings are left alone), then the text goes to
 * `JSON.parse`, so nothing in the file is evaluated.
 */
export function parseJsonc(text: string): unknown {
  return JSON.parse(stripJsonc(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text))
}

export function stripJsonc(text: string): string {
  let out = ''
  let i = 0
  const n = text.length
  while (i < n) {
    const c = text[i]
    if (c === '"') {
      // A string: copy it through, escapes included.
      let j = i + 1
      while (j < n && text[j] !== '"') j += text[j] === '\\' ? 2 : 1
      out += text.slice(i, j + 1)
      i = j + 1
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < n && text[i] !== '\n') i++
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      i = end < 0 ? n : end + 2
    } else if (c === ',') {
      // A trailing comma: the next significant character closes the object or array.
      let j = i + 1
      for (;;) {
        while (j < n && /\s/.test(text[j] as string)) j++
        if (text[j] === '/' && text[j + 1] === '/') {
          while (j < n && text[j] !== '\n') j++
        } else if (text[j] === '/' && text[j + 1] === '*') {
          const end = text.indexOf('*/', j + 2)
          j = end < 0 ? n : end + 2
        } else break
      }
      if (text[j] !== '}' && text[j] !== ']') out += ','
      i++
    } else {
      out += c
      i++
    }
  }
  return out
}
