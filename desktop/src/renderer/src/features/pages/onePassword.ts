// What the 1Password picker (`OnePasswordPicker.tsx`) works out on its own:
// the variable name a field suggests, and which fields start ticked; and
// what makes a name one an environment variable can have.

import { t } from '@/i18n'

/** Why `name` cannot be used, as far as can be told here (the service has the last word). */
export function nameProblem(name: string): string | undefined {
  if (!name) return t('Give it a name')
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return t('Letters, digits and underscores, not starting with a digit')
  return undefined
}

/** Whether the service's complaint is that op is not on the Mac (`vars.rs` OP_MISSING). */
export const opMissing = (error: string): boolean => error.includes('1Password CLI (op) is not installed')

export interface OpAccount {
  /** The user id op takes as `--account`. */
  id: string
  email: string
  url: string
  /** The account's own name ("Our family"), once op has been asked. */
  name?: string | null
  /** FAMILY, INDIVIDUAL, BUSINESS or TEAM, once op has been asked. */
  type?: string | null
  /** The start of the account's id, to tell two apart when nothing else does. */
  short?: string
}

const KINDS: Record<string, string> = {
  FAMILY: 'Family',
  INDIVIDUAL: 'Personal',
  BUSINESS: 'Business',
  TEAM: 'Team',
}

/** What an account is called: its name, else its email. */
export const accountLabel = (a: OpAccount): string => a.name || a.email

/** What tells it apart: its kind, email and address; with no name, the start of its id. */
export function accountHint(a: OpAccount): string {
  const kind = a.type ? KINDS[a.type] : undefined
  return [
    kind ? t(kind) : undefined,
    a.name ? a.email : undefined,
    a.url,
    !a.name && a.short ? `ID ${a.short}` : undefined,
  ]
    .filter(Boolean)
    .join(' · ')
}

export interface OpItem {
  id: string
  title: string
  category?: string
  tags?: string[]
  vault: { id: string; name: string }
}

/** An item, told apart from one of the same id in another vault. */
export const itemKey = (i: OpItem): string => `${i.vault.id}/${i.id}`

/** Whether `item` is one a search for `query` finds: by title, vault or tag. */
export function itemMatches(item: OpItem, query: string): boolean {
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  return [item.title, item.vault.name, ...(item.tags ?? [])].some((text) => text.toLowerCase().includes(needle))
}

export interface OpField {
  id: string
  label: string
  type?: string
  section?: string | null
  reference: string
}

/** Whether `label` is already written as an environment variable is (`SIGNOZ_API_KEY`). */
export const looksLikeVariable = (label: string): boolean => /^[A-Z_][A-Z0-9_]*$/.test(label)

/** `text` as a variable name: upper case, words joined by underscores. */
export function asVariable(text: string): string {
  const name = text
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase()
  return /^[0-9]/.test(name) ? `_${name}` : name
}

/** The name a field of `item` suggests: its own label when written as one, else item and field together. */
export function suggestName(item: string, field: OpField): string {
  if (looksLikeVariable(field.label)) return field.label
  const name = asVariable([item, field.section ?? '', field.label].filter(Boolean).join(' '))
  return name || asVariable(field.label) || 'SECRET'
}

/**
 * The fields ticked to begin with: those already named as variables (an
 * item kept for Aries), else the first secret one (a login's password, an
 * API credential's key).
 */
export function initiallyTicked(fields: OpField[]): Set<string> {
  const named = fields.filter((f) => looksLikeVariable(f.label))
  if (named.length) return new Set(named.map((f) => f.id))
  const secret = fields.find((f) => f.type === 'CONCEALED')
  return new Set(secret ? [secret.id] : [])
}

/** The 1Password CLI on the Mac, as the service finds it (`env/op/status`). */
export interface OpStatus {
  installed: boolean
  version: string | null
  /** Whether it knows 1Password Environments (2.42 on). */
  environments: boolean
  /** How it is updated: by Homebrew, which put it there; else Aries fetches it from 1Password. */
  via: 'brew' | 'aries'
}

/** The name an Environment's secret suggests: its own, made a variable's if it is not one. */
export const environmentName = (name: string): string => (looksLikeVariable(name) ? name : asVariable(name) || 'SECRET')
