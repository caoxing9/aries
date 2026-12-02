// A file of the workspace shown as what it is, not as text: a PDF in Chromium's viewer, a video or a sound in its
// player. Images are the files panel's own (`ImagePreview`).

/** The preview a file gets past an image's, by its extension: its type, or `undefined` for text and kinds not drawn here. */
export function previewType(path: string): string | undefined {
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase()
  switch (ext) {
    case 'pdf':
      return 'application/pdf'
    case 'mp4':
    case 'm4v':
      return 'video/mp4'
    case 'mov':
      return 'video/quicktime'
    case 'webm':
      return 'video/webm'
    case 'mp3':
      return 'audio/mpeg'
    case 'm4a':
    case 'aac':
      return 'audio/mp4'
    case 'wav':
      return 'audio/wav'
    case 'flac':
      return 'audio/flac'
    case 'aif':
    case 'aiff':
      return 'audio/aiff'
    default:
      return undefined
  }
}

/** The file at `url` (its bytes, fetched whole) as its kind shows it. */
export function FilePreview({ url, type, name }: { url: string; type: string; name: string }) {
  if (type === 'application/pdf')
    return (
      <iframe
        title={name}
        src={url}
        className="min-h-0 w-full flex-1 border-0 bg-background"
        data-testid="pdf-preview"
      />
    )
  if (type.startsWith('video/'))
    return <video src={url} controls className="min-h-0 w-full flex-1 bg-black" data-testid="media-preview" />
  return (
    <div className="flex flex-1 items-center justify-center p-6">
      <audio src={url} controls className="w-full max-w-md" data-testid="media-preview" />
    </div>
  )
}
