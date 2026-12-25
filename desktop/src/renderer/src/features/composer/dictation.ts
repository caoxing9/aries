import { t, tf } from '@/i18n'
import { notify } from '@/store/app'
import { useSettings } from '@/store/settings'
import { useComposerUi } from './attach'
import { viewOf } from './editor'
import { dictateLocally } from './speech'

export function dictate(key?: string | null): void {
  const target = key ?? useComposerUi.getState().shown
  if (!target) return
  const engine = useSettings.getState().dictationEngine
  if (engine !== 'system') return void dictateLocally(target, engine)
  const api = window.aries?.composer
  if (!api) return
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
    const done = () => {
      useComposerUi.setState({ dictating: false })
      view.contentDOM.removeEventListener('blur', done)
    }
    view.contentDOM.addEventListener('blur', done)
  }
}

export const dictating = (): boolean => useComposerUi.getState().dictating
