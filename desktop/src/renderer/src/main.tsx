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

createRoot(document.getElementById('root') as HTMLElement).render(
  <StrictMode>
    <TooltipProvider delayDuration={400}>
      <Root />
    </TooltipProvider>
  </StrictMode>,
)
