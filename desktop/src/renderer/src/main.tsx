// First: the page's storage from before the name, under the keys the stores read.
import './earlier'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { setLang, useZh } from '@/i18n'
import { useSettings } from '@/store/settings'
import { catchUp } from '@/store/share'
import { TooltipProvider } from '@/components/ui/tooltip'
import './features'
import './styles.css'

// A window opened after the main one: what is typed and queued in it, every store being there.
catchUp()

// The language before the first render, and again whenever it is changed.
setLang(useSettings.getState().language)
useSettings.subscribe((settings) => setLang(settings.language))

// Pause infinite CSS animations when the window is hidden or minimized.
const syncDocumentVisibility = () => {
  if (document.hidden) document.documentElement.dataset.hidden = ''
  else delete document.documentElement.dataset.hidden
}
syncDocumentVisibility()
document.addEventListener('visibilitychange', syncDocumentVisibility)

/** The app, mounted again in the other language when it changes. */
function Root() {
  const zh = useZh()
  return <App key={zh ? 'zh' : 'en'} />
}

// Run a second time (in development, an update that reaches this module), it
// reloads the page: mounted again, a second app would sit over the first, two
// of everything, one of them no longer shown.
const mounted = window as unknown as { __ariesMounted?: boolean }
if (mounted.__ariesMounted) location.reload()
else {
  mounted.__ariesMounted = true
  createRoot(document.getElementById('root') as HTMLElement).render(
    <StrictMode>
      <TooltipProvider delayDuration={400}>
        <Root />
      </TooltipProvider>
    </StrictMode>,
  )
}
