// Pictures in a note live inside the note itself, as `data:` URLs, so they sync with it and show offline. A picture
// is scaled and encoded to fit before it goes in.

/** A picture is scaled down until its longest side is at most this many pixels. */
export const MAX_IMAGE_SIDE = 1600
/** ... and re-encoded smaller until its `data:` URL is at most this long (about 1 MB of picture). */
export const MAX_IMAGE_CHARS = 1_400_000

export interface EmbeddedImage {
  src: string
  width: number
  height: number
}

const read = (file: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(new Error('The picture could not be read.'))
    reader.readAsDataURL(file)
  })

const load = (src: string): Promise<HTMLImageElement> =>
  new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('This file is not a picture Astra can show.'))
    img.src = src
  })

/** The picture types a note takes. */
export const isImageFile = (file: { type: string }): boolean =>
  /^image\/(png|jpeg|gif|webp|bmp|avif)$/.test(file.type)

/** A picture file as something a note can hold. Rejects with a message a person can read. */
export async function embedImage(file: Blob): Promise<EmbeddedImage> {
  if (!isImageFile(file)) throw new Error('Notes take PNG, JPEG, GIF and WebP pictures.')
  const original = await read(file)
  const img = await load(original)
  const { naturalWidth: w, naturalHeight: h } = img
  if (!w || !h) throw new Error('This file is not a picture Astra can show.')
  const fits = Math.max(w, h) <= MAX_IMAGE_SIDE && original.length <= MAX_IMAGE_CHARS
  // Small enough already (and an animated GIF keeps moving).
  if (fits && /^data:image\/(png|jpeg|gif|webp);base64,/.test(original))
    return { src: original, width: w, height: h }

  let scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(w, h))
  for (let attempt = 0; attempt < 6; attempt++) {
    const cw = Math.max(1, Math.round(w * scale))
    const ch = Math.max(1, Math.round(h * scale))
    const canvas = document.createElement('canvas')
    canvas.width = cw
    canvas.height = ch
    const ctx = canvas.getContext('2d')
    if (!ctx) break
    ctx.drawImage(img, 0, 0, cw, ch)
    // WebP keeps transparency and is small; where the engine cannot write it, PNG for pictures that may be
    // transparent and JPEG for the rest.
    let src = canvas.toDataURL('image/webp', 0.86)
    if (!src.startsWith('data:image/webp'))
      src = file.type === 'image/jpeg' ? canvas.toDataURL('image/jpeg', 0.86) : canvas.toDataURL('image/png')
    if (src.length <= MAX_IMAGE_CHARS) return { src, width: cw, height: ch }
    scale *= 0.7
  }
  throw new Error('This picture is too large to keep in a note.')
}
