import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { setLang, useZh } from '@/i18n'
import { useSettings } from '@/store/settings'
import { TooltipProvider } from '@/components/ui/tooltip'
import './features'
import './styles.css'

// The language before the first render, and again whenever it is changed.
setLang(useSettings.getState().language)
useSettings.subscribe((settings) => setLang(settings.language))

/** The app, mounted again in the other language when it changes (as the NSH app does). */
function Root() {
  const zh = useZh()
  return <App key={zh ? 'zh' : 'en'} />
}

// Run a second time (in development, an update that reaches this module), it
// reloads the page: mounted again, a second app would sit over the first, two
// of everything, one of them no longer shown.
const mounted = window as unknown as { __sophonMounted?: boolean }
if (mounted.__sophonMounted) location.reload()
else {
  mounted.__sophonMounted = true
  createRoot(document.getElementById('root') as HTMLElement).render(
    <StrictMode>
      <TooltipProvider delayDuration={400}>
        <Root />
      </TooltipProvider>
    </StrictMode>,
  )
}
