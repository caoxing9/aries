// Calm, dismissible readiness banner at the top of Settings › Agents & models
// when ≥2 providers are signed in.

import { Sparkles } from 'lucide-react'
import { useMemo } from 'react'
import { Button } from '@/components/ui/button'
import { t, tf, useZh } from '@/i18n'
import { showNewWorkspace, useApp } from '@/store/app'
import { Mark } from '../composer/marks'
import { usePages } from '../pages/store'
import { dismissSettingsBanner, signedInProviders, useOnboarding } from './onboarding'

function SignedInMarks({
  ids,
  size = 17,
  ringClass = 'ring-background',
}: {
  ids: string[]
  size?: number
  ringClass?: string
}) {
  const shown = ids.slice(0, 3)
  return (
    <span className="inline-flex shrink-0 items-center">
      {shown.map((id, i) => (
        <span
          key={id}
          className={`relative inline-flex items-center justify-center rounded-full bg-background ring-[1.5px] ${ringClass}`}
          style={{
            width: size + 3,
            height: size + 3,
            marginLeft: i === 0 ? 0 : -5,
            zIndex: shown.length - i,
          }}
        >
          <Mark provider={id} size={size} />
        </span>
      ))}
    </span>
  )
}

/**
 * Calm, dismissible readiness banner at the top of Settings › Agents & models
 * when ≥2 providers are signed in.
 */
export function MultiProviderReadyCard() {
  useZh()
  const providers = useApp((s) => s.providers)
  const agents = useApp((s) => s.agents)
  const diagnostics = usePages((s) => s.diagnostics)
  const signedIn = useMemo(() => signedInProviders(providers, diagnostics, agents), [providers, diagnostics, agents])
  const dismissed = useOnboarding((s) => s.settingsBannerDismissed)
  if (signedIn.length < 2 || dismissed) return null

  return (
    <div
      className="flex flex-wrap items-center gap-3 rounded-xl border border-primary/25 bg-primary/[0.04] px-4 py-3"
      data-testid="multi-provider-ready-card"
    >
      <SignedInMarks ids={signedIn.map((p) => p.id)} size={17} ringClass="ring-background" />
      <div className="flex min-w-[220px] flex-1 flex-col gap-0.5">
        <span className="flex items-center gap-1.5 text-[13px] font-semibold text-foreground">
          <Sparkles className="size-3.5 text-primary" />
          {t('Multi-model orchestration ready')}
        </span>
        <span className="text-[12px] leading-[17px] text-muted-foreground">
          {tf(
            '{} providers signed in — switch models mid-chat to hand off, type /delegate or /review-with or /btw, or ask your agent in plain language to split work in parallel.',
            signedIn.length,
          )}
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button size="sm" variant="secondary" className="h-7 px-2.5 text-[12px]" onClick={() => showNewWorkspace()}>
          {t('Try in new chat')}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="h-7 px-2 text-[12px] text-muted-foreground"
          onClick={dismissSettingsBanner}
        >
          {t('Got it')}
        </Button>
      </div>
    </div>
  )
}
