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

catchUp()

setLang(useSettings.getState().language)
useSettings.subscribe((settings) => setLang(settings.language))

const syncDocumentVisibility = () => {
  if (document.hidden) document.documentElement.dataset.hidden = ''
  else delete document.documentElement.dataset.hidden
}
syncDocumentVisibility()
document.addEventListener('visibilitychange', syncDocumentVisibility)

function Root() {
  const zh = useZh()
  return <App key={zh ? 'zh' : 'en'} />
}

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
