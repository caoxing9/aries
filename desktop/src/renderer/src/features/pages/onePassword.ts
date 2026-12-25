import { t } from '@/i18n'

export function nameProblem(name: string): string | undefined {
  if (!name) return t('Give it a name')
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return t('Letters, digits and underscores, not starting with a digit')
  return undefined
}

export const opMissing = (error: string): boolean => error.includes('1Password CLI (op) is not installed')

export interface OpAccount {
  id: string
  email: string
  url: string
  name?: string | null
  type?: string | null
  short?: string
}

const KINDS: Record<string, string> = {
  FAMILY: 'Family',
  INDIVIDUAL: 'Personal',
  BUSINESS: 'Business',
  TEAM: 'Team',
}

export const accountLabel = (a: OpAccount): string => a.name || a.email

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

export const itemKey = (i: OpItem): string => `${i.vault.id}/${i.id}`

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

export const looksLikeVariable = (label: string): boolean => /^[A-Z_][A-Z0-9_]*$/.test(label)

export function asVariable(text: string): string {
  const name = text
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase()
  return /^[0-9]/.test(name) ? `_${name}` : name
}

export function suggestName(item: string, field: OpField): string {
  if (looksLikeVariable(field.label)) return field.label
  const name = asVariable([item, field.section ?? '', field.label].filter(Boolean).join(' '))
  return name || asVariable(field.label) || 'SECRET'
}

export function initiallyTicked(fields: OpField[]): Set<string> {
  const named = fields.filter((f) => looksLikeVariable(f.label))
  if (named.length) return new Set(named.map((f) => f.id))
  const secret = fields.find((f) => f.type === 'CONCEALED')
  return new Set(secret ? [secret.id] : [])
}

export interface OpStatus {
  installed: boolean
  version: string | null
  environments: boolean
  via: 'brew' | 'aries'
}

export const environmentName = (name: string): string => (looksLikeVariable(name) ? name : asVariable(name) || 'SECRET')
