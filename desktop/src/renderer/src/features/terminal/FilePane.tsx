// A file tab: its path, a
// download and Save over the file in the code editor, saved back through the
// service (refused when the file changed on disk meanwhile). A picture, a
// PDF, a video or a sound shows as what it is; anything else that is not
// text offers its download.

import { CircleAlert, Download, File, FileText, TriangleAlert } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { Button } from '@/components/ui/button'
import { t, tf } from '@/i18n'
import { notify } from '@/store/app'
import { FilePreview, previewType } from '../timeline/Preview'
import { CodeEditor } from './CodeEditor'
import { downloadFile, editFile, fileKey, isDirty, type OpenFile, reloadFile, saveFile, useFiles } from './files'
import { nameOf } from './paths'
import { WorkingMark } from '@/features/shell/Mark'

/** Opens the workspace's file in the app the system picks for it (this Mac's files). */
async function openInItsApp(cwd: string, path: string) {
  const error = await window.aries.files.open(`${cwd.replace(/\/+$/, '')}/${path}`)
  if (error) notify(t(error), 'error')
}

/** Shown by its name only: why, its download, and its own app. */
function Fallback({ icon, why, cwd, path }: { icon: ReactNode; why: string; cwd: string; path: string }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
      <span className="text-muted-foreground/60 [&>svg]:size-10 [&>svg]:stroke-[1.5]">{icon}</span>
      <p className="text-[14px] text-muted-foreground">{why}</p>
      <div className="flex gap-2">
        <Button onClick={() => void downloadFile(cwd, path)}>
          <Download />
          {t('Download')}
        </Button>
        <Button variant="secondary" onClick={() => void openInItsApp(cwd, path)}>
          {t('Open in its app')}
        </Button>
      </div>
    </div>
  )
}

/** A small image (an icon) is shown larger, in whole steps, its pixels kept sharp. */
function scaleOf(size: { w: number; h: number } | null): number {
  if (!size) return 1
  const longest = Math.max(size.w, size.h)
  return longest > 0 && longest < 96 ? Math.min(8, Math.floor(160 / longest)) : 1
}

function ImagePreview({ file }: { file: OpenFile }) {
  const [size, setSize] = useState<{ w: number; h: number } | null>(null)
  const scale = scaleOf(size)
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-6" data-preview="image">
      <img
        src={file.imageUrl}
        alt={nameOf(file.path)}
        onLoad={(e) => setSize({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
        className="max-h-full max-w-full object-contain"
        style={
          scale > 1 && size ? { width: size.w * scale, height: size.h * scale, imageRendering: 'pixelated' } : undefined
        }
        draggable={false}
      />
    </div>
  )
}

function Body({ cwd, path, file }: { cwd: string; path: string; file: OpenFile }) {
  if (file.status === 'loading') {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center">
        <WorkingMark className="size-7" />
      </div>
    )
  }
  if (file.status === 'error')
    return <Fallback icon={<CircleAlert />} why={file.error ?? t('Could not open it')} cwd={cwd} path={path} />
  if (file.kind === 'image') return <ImagePreview file={file} />
  // A PDF, a video, a sound: shown as the conversation's previews show them.
  const type = previewType(path)
  if ((file.kind === 'pdf' || file.kind === 'media') && type && file.imageUrl) {
    return <FilePreview url={file.imageUrl} type={type} name={nameOf(path)} />
  }
  if (file.kind === 'binary') {
    return <Fallback icon={<File />} why={tf("This {} file can't be shown as text", 'binary')} cwd={cwd} path={path} />
  }
  return (
    <div className="min-h-0 flex-1">
      <CodeEditor
        stateKey={fileKey(cwd, path)}
        version={file.version}
        fileName={nameOf(path)}
        doc={file.draft}
        onChange={(text) => editFile(cwd, path, text)}
        onSave={() => void saveFile(cwd, path)}
      />
    </div>
  )
}

export function FilePane({ cwd, path }: { cwd: string; path: string }) {
  const file = useFiles((s) => s.files[fileKey(cwd, path)])
  if (!file) return null
  const dirty = isDirty(file)
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-pane="file" data-path={path}>
      <div className="flex h-10 shrink-0 items-center gap-2 border-b px-4">
        <FileText className="size-[15px] shrink-0 text-muted-foreground" />
        <span className="selectable min-w-0 flex-1 truncate font-mono text-[14px]" title={path}>
          {path}
        </span>
        {dirty && <span className="text-[12px] text-muted-foreground">{t('Unsaved')}</span>}
        <Button
          variant="ghost"
          size="icon-sm"
          className="text-muted-foreground"
          title={t('Download…')}
          aria-label={t('Download…')}
          onClick={() => void downloadFile(cwd, path)}
        >
          <Download className="size-4" />
        </Button>
        {/* Only what can be edited here has a Save. */}
        {file.kind === 'text' && (
          <Button
            size="sm"
            disabled={!dirty || file.saving}
            title={t('Save') + ' (⌘S)'}
            onClick={() => void saveFile(cwd, path)}
          >
            {file.saving ? t('Saving…') : t('Save')}
          </Button>
        )}
      </div>
      {file.conflict && (
        <div className="flex shrink-0 items-center gap-2 border-b border-warning/30 bg-warning/10 px-4 py-2 text-[12.5px]">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0 self-start text-warning" />
          <span className="min-w-0 flex-1">
            {t(
              'This file changed on disk since you opened it. Reload it to see the latest, or overwrite it with yours.',
            )}
          </span>
          <Button size="sm" variant="outline" className="h-6 px-2" onClick={() => void reloadFile(cwd, path)}>
            {t('Reload')}
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="h-6 px-2"
            onClick={() => void saveFile(cwd, path, { overwrite: true })}
          >
            {t('Overwrite')}
          </Button>
        </div>
      )}
      <Body cwd={cwd} path={path} file={file} />
    </div>
  )
}
