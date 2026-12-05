// What dictation is doing, shown beside its button: the voice as it is
// heard (the last second of it, moving left: a dot where it was quiet, a
// bar as tall as it was loud), dots that beat where macOS listens and the
// app hears nothing, or the last words being written.

import { Spinner } from '@/components/blocks'
import { t } from '@/i18n'
import { useComposerUi } from './attach'
import { useMic } from './speech'

/** Under this it is a dot: the room, not the voice. */
const QUIET = 0.18

const shell = 'flex h-7 shrink-0 items-center px-1.5 text-foreground/70'

export function DictationStatus() {
  const dictating = useComposerUi((s) => s.dictating)
  const transcribing = useComposerUi((s) => s.transcribing)
  const heard = useMic((s) => s.heard)
  if (transcribing) {
    return (
      <span
        role="status"
        data-testid="dictation-status"
        className={`${shell} gap-1.5 text-[12px] text-muted-foreground`}
      >
        <Spinner className="size-3.5" />
        {t('Writing what you said…')}
      </span>
    )
  }
  if (!dictating) return null
  return (
    <span
      role="status"
      aria-label={t('Listening')}
      data-testid="dictation-status"
      // What is oldest fades out at the left.
      className={`${shell} gap-[3px] [mask-image:linear-gradient(to_right,transparent,black_45%)]`}
    >
      {heard.length
        ? heard.map((level, i) => (
            <span
              key={i}
              className="w-[2px] rounded-full bg-current"
              style={{ height: level < QUIET ? 2 : Math.round(4 + 14 * level) }}
            />
          ))
        : Array.from({ length: 5 }, (_, i) => (
            <span
              key={i}
              className="pulse-dot size-[3px] rounded-full bg-current"
              style={{ animationDelay: `${i * 0.15}s` }}
            />
          ))}
    </span>
  )
}
