import { t } from '@/i18n'

export function revealLabel(platform: string | undefined = window.aries?.platform): string {
  if (platform === 'darwin') return t('Show in Finder')
  if (platform === 'win32') return t('Show in File Explorer')
  return t('Show in file manager')
}

export function openFolderLabel(platform: string | undefined = window.aries?.platform): string {
  if (platform === 'darwin') return t('Open in Finder')
  if (platform === 'win32') return t('Open in File Explorer')
  return t('Open in file manager')
}
