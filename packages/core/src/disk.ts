export function diskUsage({ totalBytes, availableBytes }: Record<string, unknown>) {
  if (
    typeof totalBytes !== 'number' ||
    !Number.isFinite(totalBytes) ||
    totalBytes <= 0 ||
    typeof availableBytes !== 'number' ||
    !Number.isFinite(availableBytes) ||
    availableBytes < 0 ||
    availableBytes > totalBytes
  )
    return null
  const used = totalBytes - availableBytes
  return {
    percent: Math.round((used / totalBytes) * 100),
    used: size(used),
    total: size(totalBytes),
    free: size(availableBytes),
  }
}

function size(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']
  let i = 0
  while (bytes >= 1024 && i < units.length - 1) {
    bytes /= 1024
    i++
  }
  return `${Number(bytes.toFixed(1))} ${units[i]}`
}
