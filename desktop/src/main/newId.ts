// Aries for the Mac moves from Sophon's bundle id, `dev.sophon.app`, to its
// own, `dev.aries.app`. Squirrel installs only an update that satisfies the
// running app's signature, its id included, so an app with the old id
// cannot update itself to one with the new: this does it instead.
//
// The apps with the new id have a feed of their own, `aries-mac.yml` (their
// `publish.channel`, electron-builder.yml), beside the old `latest-mac.yml`
// (which goes on naming an app with the old id, this one, for apps older
// than it). An app with the old id that finds a newer version there
// downloads its zip, checks it (the hash the feed gives, then its
// signature: the new id, this app's own team) and, once it quits, a little
// script puts it in place of this app and, when restarting, opens it.
// Nothing else moves: the data is not tied to the id (`~/.aries`,
// `Application Support/dev.aries.desktop`).

import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { access, constants, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { app, net } from 'electron'
import { compareVersions } from './releaseNotes'

/** The id the apps move to. */
export const NEW_ID = 'dev.aries.app'
/** Their feed, beside the old one. */
const FEED = 'aries-mac.yml'
const DEFAULT_BASE = 'https://github.com/caoxing9/aries/releases/latest/download/'

/** One zip of a release, as its feed names it. */
export interface FeedFile {
  url: string
  sha512: string
}

/** The version a feed offers and its files (enough of electron-builder's `*-mac.yml`). */
export function parseFeed(text: string): { version: string; files: FeedFile[] } | null {
  const version = /^version:\s*['"]?([^'"\s]+)/m.exec(text)?.[1]
  if (!version) return null
  const files: FeedFile[] = []
  // The `files:` list (up to the next top-level key, before the release notes'
  // own list items): each `- url: …` and the `sha512: …` of the same entry.
  const list = /^files:\s*\n((?:[ \t].*\n?)*)/m.exec(text)?.[1] ?? ''
  for (const entry of list.split(/^\s*-\s+/m).slice(1)) {
    const url = /^url:\s*['"]?([^'"\s]+)/.exec(entry)?.[1]
    const sha512 = /sha512:\s*['"]?([^'"\s]+)/.exec(entry)?.[1]
    if (url && sha512 && url.endsWith('.zip')) files.push({ url, sha512 })
  }
  return { version, files }
}

/** The zip for this Mac's architecture (electron-builder names them `…-mac-arm64.zip`, `…-mac-x64.zip`). */
export function zipFor(files: FeedFile[], arch: string): FeedFile | null {
  const suffix = arch === 'arm64' ? '-mac-arm64.zip' : '-mac-x64.zip'
  return files.find((f) => f.url.endsWith(suffix)) ?? null
}

/** The `.app` this process runs from. */
export function ownBundle(): string {
  return dirname(dirname(dirname(app.getPath('exe'))))
}

/** This app's bundle id, from its Info.plist; null when it cannot be read. */
export async function ownBundleId(): Promise<string | null> {
  try {
    const plist = await readFile(join(ownBundle(), 'Contents', 'Info.plist'), 'utf8')
    return /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1] ?? null
  } catch {
    return null
  }
}

/** The feed's base: a local one when trying it out (`ARIES_UPDATE_URL`). */
function base(): string {
  const local = process.env.ARIES_UPDATE_URL
  return local ? local.replace(/\/?$/, '/') : DEFAULT_BASE
}

/** What the new id's feed offers, when newer than `current`: null when it has nothing newer (or is not there yet). */
export async function findNewer(current: string): Promise<{ version: string; zip: FeedFile } | null> {
  // A feed that does not answer fails the check, for the next one to ask again (`stall.ts`).
  const res = await net.fetch(new URL(FEED, base()).href, { cache: 'no-store', signal: AbortSignal.timeout(60_000) })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`${FEED}: ${res.status}`)
  const feed = parseFeed(await res.text())
  if (!feed || compareVersions(feed.version, current) <= 0) return null
  const zip = zipFor(feed.files, process.arch)
  if (!zip) throw new Error(`${FEED} has no zip for ${process.arch}`)
  return { version: feed.version, zip }
}

function run(file: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 120_000 }, (error, stdout, stderr) =>
      error ? reject(new Error(`${file} ${args[0]}: ${stderr.trim() || error.message}`)) : resolve({ stdout, stderr }),
    )
  })
}

/** A signed app's id and team, as `codesign -dv` says them (no team for an ad hoc signature). */
async function signer(bundle: string): Promise<{ id?: string; team?: string }> {
  const { stderr } = await run('/usr/bin/codesign', ['-dv', '--verbose=2', bundle])
  const team = /^TeamIdentifier=(.+)$/m.exec(stderr)?.[1]
  return { id: /^Identifier=(.+)$/m.exec(stderr)?.[1], team: team && team !== 'not set' ? team : undefined }
}

/** Whether the folder the app is in can take a new one in its place. */
async function replaceable(bundle: string): Promise<boolean> {
  try {
    await access(dirname(bundle), constants.W_OK)
    await access(bundle, constants.W_OK)
    return true
  } catch {
    return false
  }
}

/** The new app, downloaded, unpacked and checked: the path of its `Aries.app`. */
export async function download(version: string, zip: FeedFile, onPercent: (percent: number) => void): Promise<string> {
  const bundle = ownBundle()
  if (!(await replaceable(bundle))) {
    throw new Error(
      `Aries cannot replace itself in ${dirname(bundle)}: install Aries ${version} again to keep updating`,
    )
  }
  const dir = await mkdtemp(join(tmpdir(), 'aries-new-id-'))
  try {
    const file = join(dir, 'Aries.zip')
    const res = await net.fetch(new URL(zip.url, base()).href)
    if (!res.ok || !res.body) throw new Error(`${zip.url}: ${res.status}`)
    const total = Number(res.headers.get('content-length')) || 0
    const hash = createHash('sha512')
    const out = createWriteStream(file)
    let got = 0
    const reader = res.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      hash.update(value)
      got += value.length
      if (!out.write(value)) await new Promise((resolve) => out.once('drain', resolve))
      if (total) onPercent(Math.min(99, Math.round((got / total) * 100)))
    }
    await new Promise<void>((resolve, reject) => out.end((error?: Error | null) => (error ? reject(error) : resolve())))
    if (hash.digest('base64') !== zip.sha512) throw new Error(`${zip.url} is not the file the feed names`)

    await run('/usr/bin/ditto', ['-x', '-k', file, dir])
    await rm(file)
    const fresh = join(dir, 'Aries.app')
    await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', fresh])
    const [mine, theirs] = await Promise.all([signer(bundle), signer(fresh)])
    if (theirs.id !== NEW_ID) throw new Error(`The new Aries is signed as ${theirs.id}, not ${NEW_ID}`)
    // Signed by the same team as this app (an ad hoc pair only when trying it out locally).
    const sameTeam = mine.team ? theirs.team === mine.team : !!process.env.ARIES_UPDATE_URL && !theirs.team
    if (!sameTeam) throw new Error(`The new Aries is not signed by this app's team (${theirs.team ?? 'none'})`)
    onPercent(100)
    return fresh
  } catch (error) {
    // (An unpacked app is not always removed by fs.rm in one go.)
    await run('/bin/rm', ['-rf', dir]).catch(() => {})
    throw error
  }
}

/**
 * Once this process has exited, `fresh` takes the place of this app (the
 * old one goes into `fresh`'s folder, removed with it) and, when `reopen`,
 * opens. Put back as it was when the move fails.
 */
export function replaceOnExit(fresh: string, reopen: boolean): void {
  const script = `
pid="$1"; bundle="$2"; fresh="$3"; reopen="$4"
i=0
while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 600 ]; do sleep 0.1; i=$((i + 1)); done
dir=$(dirname "$fresh")
if mv "$bundle" "$dir/previous.app"; then
  if mv "$fresh" "$bundle"; then
    rm -rf "$dir"
  else
    mv "$dir/previous.app" "$bundle"
  fi
fi
[ "$reopen" = 1 ] && open "$bundle"
exit 0
`
  const child = spawn(
    '/bin/sh',
    ['-c', script, 'aries-new-id', String(process.pid), ownBundle(), fresh, reopen ? '1' : '0'],
    { detached: true, stdio: 'ignore' },
  )
  child.unref()
}
