// Dictation into the composer, as the NSH app's microphone button and its
// Fn shortcut: macOS's own dictation, started in the composer's text (the
// main process sends `startDictation:` to the focused field, as Edit ›
// Start Dictation does; the words go in at the caret as they are heard).
// The Web Speech API has no recognizer in Electron. Pressed again while
// it listens, it stops. The 🌐/Fn key, set in System Settings to start
// dictation, does the same anywhere.

import { t, tf } from '@/i18n'
import { notify } from '@/store/app'
import { useComposerUi } from './attach'
import { viewOf } from './editor'

/** Starts dictating into composer `key` at its caret, or stops. */
export function dictate(key?: string | null): void {
  const target = key ?? useComposerUi.getState().shown
  const api = window.sophon?.composer
  if (!target || !api) return
  const view = viewOf(target)
  view?.focus()
  const on = useComposerUi.getState().dictating
  useComposerUi.setState({ dictating: !on })
  api
    .dictate(on)
    .then((ok) => {
      if (!ok) {
        useComposerUi.setState({ dictating: false })
        notify(tf('Dictation stopped: {}', t('Unknown')))
      }
    })
    .catch((e: Error) => {
      useComposerUi.setState({ dictating: false })
      notify(tf('Dictation stopped: {}', e.message), 'error')
    })
  if (!on && view) {
    // macOS's dictation ends with the field's keys: when the composer loses them, it is over.
    const done = () => {
      useComposerUi.setState({ dictating: false })
      view.contentDOM.removeEventListener('blur', done)
    }
    view.contentDOM.addEventListener('blur', done)
  }
}

/** Whether dictation is listening. */
export const dictating = (): boolean => useComposerUi.getState().dictating
