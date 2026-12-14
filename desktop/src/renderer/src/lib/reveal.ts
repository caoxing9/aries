import { t } from '@/i18n'

/** What showing a file where it is on the disk (`revealPath`) is called: by the name of the system's own file manager. */
export function revealLabel(platform: string | undefined = window.aries?.platform): string {
  if (platform === 'darwin') return t('Show in Finder')
  if (platform === 'win32') return t('Show in File Explorer')
  return t('Show in file manager')
}

/** What opening a folder in that file manager is called. */
export function openFolderLabel(platform: string | undefined = window.aries?.platform): string {
  if (platform === 'darwin') return t('Open in Finder')
  if (platform === 'win32') return t('Open in File Explorer')
  return t('Open in file manager')
}
