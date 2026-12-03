// Multi-provider orchestration onboarding state & signed-in provider detection:
// surfaces readiness tips ONLY when ≥2 providers are configured & signed in.

import { create } from 'zustand'
import { type Agent, type Provider, providerAvailable } from '@aries/core/model'
import type { Diagnostic } from '../pages/records'

const STORAGE_KEY = 'aries.orch.onboarding'

export interface OnboardingPrefs {
  settingsBannerDismissed: boolean
}

const DEFAULTS: OnboardingPrefs = {
  settingsBannerDismissed: false,
}

function loadPrefs(): OnboardingPrefs {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return DEFAULTS
    const parsed = JSON.parse(raw) as Partial<OnboardingPrefs>
    return {
      settingsBannerDismissed: parsed.settingsBannerDismissed === true,
    }
  } catch {
    return DEFAULTS
  }
}

function savePrefs(prefs: OnboardingPrefs): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs))
  } catch {
    // Ignore storage quota / private mode failures.
  }
}

export const useOnboarding = create<OnboardingPrefs>(loadPrefs)

useOnboarding.subscribe(savePrefs)

export function dismissSettingsBanner(): void {
  useOnboarding.setState({ settingsBannerDismissed: true })
}

/**
 * Returns available providers that appear genuinely signed in on this host:
 * 1. Live CLI diagnostic (`diagnostics[id].login.signedIn`) wins when loaded.
 * 2. Fast local credential check (`provider.signedIn`) from service snapshot.
 * 3. Any provider already running a non-error conversation in `agents`.
 */
export function signedInProviders(
  providers: readonly Provider[],
  diagnostics: Record<string, Diagnostic | 'loading' | undefined>,
  agents: Record<string, Agent>,
): Provider[] {
  const provenByUsage = new Set<string>()
  for (const a of Object.values(agents)) {
    if (!a.archived && a.status !== 'error') provenByUsage.add(a.provider)
  }
  return providers.filter((p) => {
    if (!providerAvailable(p)) return false
    const diag = diagnostics[p.id]
    if (diag && diag !== 'loading' && diag.login) {
      return diag.login.signedIn
    }
    if (typeof p.signedIn === 'boolean') {
      return p.signedIn || provenByUsage.has(p.id)
    }
    return provenByUsage.has(p.id)
  })
}
