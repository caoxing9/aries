// Host experiments are independent of account configuration. These two
// settings apply to all accounts of the same CLI family.
import { createStore } from 'zustand/vanilla'
import type { ServiceClient } from './client'
import { providerAvailable, providerFamily, type Provider } from './model'

export const experimentsAbout =
  'Try new features in Aries and its coding agents. Changes apply to all devices connected to this host.'
export const suggestionsAbout = 'Predict your next message based on the conversation. Predictions may use extra tokens.'
export const compactionAbout =
  'Prepare a summary while the agent works to reduce waiting in long conversations. Changes apply the next time a session starts or resumes.'
export const compactionOptions = [
  { id: 'inherit', label: 'Follow provider' },
  { id: 'on', label: 'On' },
  { id: 'off', label: 'Off' },
] as const
type Compaction = (typeof compactionOptions)[number]['id']
const labels = { claude: 'Claude Code', codex: 'Codex', grok: 'Grok Build' }
type Family = keyof typeof labels
type CompactionFamily = 'codex' | 'grok'
interface Values {
  promptSuggestions?: Partial<Record<Family, boolean>>
  backgroundCompaction?: Partial<Record<CompactionFamily, boolean | null>>
}
type Change =
  | { experiment: 'promptSuggestions'; family: Family; value: boolean }
  | { experiment: 'backgroundCompaction'; family: CompactionFamily; value: boolean | null }

export function experimentRows(providers: readonly Provider[], values: Values) {
  const available = new Set(providers.filter(providerAvailable).map((p) => providerFamily(p.id, providers)))
  const suggestions = (['claude', 'codex', 'grok'] as const)
    .filter((family) => available.has(family))
    .map((family) => ({
      family,
      label: labels[family],
      enabled: values.promptSuggestions?.[family] ?? family === 'claude',
    }))
  const compaction = (['codex', 'grok'] as const)
    .filter((family) => available.has(family))
    .map((family) => {
      const override = values.backgroundCompaction?.[family]
      const choice: Compaction = override == null ? 'inherit' : override ? 'on' : 'off'
      return { family, label: labels[family], choice }
    })
  return { suggestions, compaction }
}

export function compactionValue(choice: Compaction): boolean | null {
  return choice === 'inherit' ? null : choice === 'on'
}

interface State {
  values?: Values
  error?: string
  saving: boolean
}

/** Keep the two settings screens in sync without transferring the host's
 * provider credentials. Re-read on reconnect and discard late replies. */
export function experimentSettings(client: Pick<ServiceClient, 'onEvent' | 'onState' | 'request'>) {
  const store = createStore<State>(() => ({ saving: false }))
  let revision = 0
  const receive = (payload: Record<string, unknown>) => {
    store.setState({ values: (payload.experiments ?? {}) as Values, error: undefined })
  }
  async function request(change?: Change) {
    const current = ++revision
    store.setState({ saving: !!change, error: undefined })
    try {
      const reply = await client.request(change ? 'experiments.set.request' : 'experiments.get.request', change)
      if (current === revision) receive(reply)
    } catch (error) {
      if (current === revision) store.setState({ error: (error as Error).message })
    } finally {
      if (current === revision) store.setState({ saving: false })
    }
  }
  return {
    store,
    connect() {
      const off = client.onEvent((event, payload) => {
        if (event !== 'experiments_update') return
        // A push can overtake a read in flight when the page opens.
        if (!store.getState().saving) revision++
        receive(payload)
      })
      const unwatch = client.onState((state) => {
        if (state.status === 'open') void request()
        else {
          revision++
          store.setState({ values: undefined, saving: false, error: 'Not connected to the service' })
        }
      })
      return () => {
        revision++
        off()
        unwatch()
      }
    },
    refresh: () => void request(),
    set: (change: Change) => void request(change),
  }
}
