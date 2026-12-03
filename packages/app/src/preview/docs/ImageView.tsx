import { Data, KVList, Spec } from '@astra/ui'
import { useState } from 'react'
import { PreviewFrame, Toggle } from '../frame'
import { formatBytes } from './bytes'
import type { ImageFile } from './document'
import type { ViewProps } from './viewProps'

/** A picture, fitted to the pane or at its own size. */
export function ImageView({ path, label, model }: ViewProps<ImageFile>) {
  const [actual, setActual] = useState(false)
  const [size, setSize] = useState<{ w: number; h: number } | null>(null)
  const name = path.split('/').pop() ?? path
  return (
    <PreviewFrame
      label={label}
      asideLabel="Picture details"
      toolbar={
        <fieldset className="m-0 flex items-center border-0 p-0">
          <legend className="sr-only">Picture size</legend>
          <Toggle pressed={!actual} onChange={() => setActual(false)}>
            FIT
          </Toggle>
          <Toggle pressed={actual} onChange={() => setActual(true)}>
            100%
          </Toggle>
        </fieldset>
      }
      aside={
        <div>
          <Spec as="h4" className="m-0 mb-2">
            PICTURE
          </Spec>
          <KVList
            dense
            items={[
              { k: 'Type', v: <Data>{model.type}</Data> },
              { k: 'Size', v: <Data>{formatBytes(model.size)}</Data> },
              { k: 'Dimensions', v: <Data>{size ? `${size.w} × ${size.h} px` : '—'}</Data> },
            ]}
          />
        </div>
      }
    >
      <div
        className={
          actual ? 'min-h-0 grow overflow-auto p-6' : 'flex min-h-0 grow items-center justify-center p-6'
        }
      >
        <img
          src={model.url}
          alt={name}
          onLoad={(e) => setSize({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
          className={actual ? 'block max-w-none' : 'block max-h-full max-w-full object-contain'}
        />
      </div>
    </PreviewFrame>
  )
}
