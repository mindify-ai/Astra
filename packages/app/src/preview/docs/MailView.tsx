import { Data, Spec, SpecStatus } from '@astra/ui'
import { useState } from 'react'
import { PreviewFrame, Toggle } from '../frame'
import { formatBytes } from './bytes'
import type { Mail, MailAddress } from './mail'
import { Rich } from './Rich'
import type { ViewProps } from './viewProps'

const person = (a: MailAddress) =>
  a.name && a.address ? `${a.name} <${a.address}>` : a.name || a.address || 'Unknown'

const when = (date: Date) => {
  try {
    return new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeStyle: 'short' }).format(date)
  } catch {
    return date.toISOString()
  }
}

/** A mail message: who, when, the body, and what is attached. Nothing in it is fetched from the network. */
export function MailView({ label, model }: ViewProps<Mail>) {
  const [plain, setPlain] = useState(false)
  const rich = model.html !== null && !(plain && model.text !== null)
  const rows: [string, string][] = [
    ['From', model.from ? person(model.from) : ''],
    ['To', model.to.map(person).join(', ')],
    ['Cc', model.cc.map(person).join(', ')],
    ['Bcc', model.bcc.map(person).join(', ')],
    ['Date', model.date ? when(model.date) : ''],
  ]
  const files = model.attachments.filter((a) => !a.inline)
  const inline = model.attachments.length - files.length

  return (
    <PreviewFrame
      label={label}
      asideLabel="Message details"
      toolbar={
        model.html !== null && model.text !== null ? (
          <fieldset className="m-0 flex items-center border-0 p-0">
            <legend className="sr-only">Show the message as</legend>
            <Toggle pressed={!plain} onChange={() => setPlain(false)}>
              RICH
            </Toggle>
            <Toggle pressed={plain} onChange={() => setPlain(true)}>
              TEXT
            </Toggle>
          </fieldset>
        ) : null
      }
      aside={
        <>
          <div>
            <Spec as="h4" className="m-0 mb-2">
              ATTACHMENTS · {files.length}
            </Spec>
            {files.length === 0 ? (
              <p className="m-0 text-body-sm text-ink-muted">Nothing is attached.</p>
            ) : (
              <ul className="m-0 flex list-none flex-col gap-2 p-0">
                {files.map((file, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: two attachments can share a name
                  <li key={i} className="border border-line bg-surface-raised px-3 py-2">
                    <span className="block truncate text-body-sm" title={file.name}>
                      {file.name}
                    </span>
                    <Spec>
                      {file.type ? `${file.type} · ` : ''}
                      {formatBytes(file.size)}
                    </Spec>
                  </li>
                ))}
              </ul>
            )}
            {inline > 0 ? (
              <p className="mt-2 mb-0 text-body-sm text-ink-muted">
                {inline === 1 ? 'One picture is' : `${inline} pictures are`} shown inside the message.
              </p>
            ) : null}
          </div>
          <p className="m-0 text-body-sm text-ink-muted">
            Messages open read-only. Scripts, forms and remote content in the message are never run or loaded.
          </p>
        </>
      }
    >
      <div className="min-h-0 grow overflow-auto">
        <article className="mx-auto box-border min-h-full max-w-[816px] border-x border-line bg-surface px-12 py-10">
          <h2 className="m-0 text-title">{model.subject || 'No subject'}</h2>
          <dl className="mt-4 mb-0 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
            {rows.map(([name, value]) =>
              value ? (
                <div key={name} className="contents">
                  <dt>
                    <Spec>{name}</Spec>
                  </dt>
                  <dd className="m-0 min-w-0 break-words">
                    <Data>{value}</Data>
                  </dd>
                </div>
              ) : null,
            )}
          </dl>
          {model.note ? <p className="mt-4 mb-0 text-body-sm text-ink-muted">{model.note}</p> : null}
          {rich && model.remote > 0 ? (
            <p className="mt-4 mb-0 flex flex-wrap items-center gap-3">
              <SpecStatus tone="needsYou">
                {model.remote === 1
                  ? '1 REMOTE PICTURE NOT LOADED'
                  : `${model.remote} REMOTE PICTURES NOT LOADED`}
              </SpecStatus>
              <span className="text-body-sm text-ink-muted">
                Loading it would tell the sender this message was opened.
              </span>
            </p>
          ) : null}
          <hr className="my-6 border-0 border-t border-line" />
          {rich && model.html ? (
            <div className="text-body">
              <Rich nodes={model.html} />
            </div>
          ) : model.text ? (
            <div className="whitespace-pre-wrap break-words text-body">{model.text}</div>
          ) : (
            <p className="m-0 text-ink-muted">This message has no text.</p>
          )}
        </article>
      </div>
    </PreviewFrame>
  )
}
