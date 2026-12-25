import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

export function dataDir(): string {
  if (process.env.ARIES_DATA_DIR) return process.env.ARIES_DATA_DIR
  const service = process.env.ARIES_SERVICE_HOME
  if (service && basename(service) === 'service') return dirname(service)
  return join(homedir(), '.aries')
}

export function dataPath(name: string): string {
  return join(dataDir(), name)
}

export function firstSpaceHome(): string {
  return process.env.ARIES_SERVICE_HOME || join(homedir(), '.aries', 'service')
}

export function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

export async function readJsonAsync(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return undefined
  }
}

export function writePrivate(path: string, value: unknown): boolean {
  try {
    mkdirSync(dirname(path), { recursive: true })
    const temp = `${path}.${process.pid}.tmp`
    writeFileSync(temp, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 })
    chmodSync(temp, 0o600)
    renameSync(temp, path)
    return true
  } catch {
    return false
  }
}

let tempSeq = 0

export async function writePrivateAsync(path: string, value: unknown): Promise<boolean> {
  try {
    await mkdir(dirname(path), { recursive: true })
    const temp = `${path}.${process.pid}.${++tempSeq}.tmp`
    await writeFile(temp, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 })
    await chmod(temp, 0o600)
    await rename(temp, path)
    return true
  } catch {
    return false
  }
}

export function removeFile(path: string): boolean {
  try {
    unlinkSync(path)
    return true
  } catch {
    return false
  }
}

export async function removeFileAsync(path: string): Promise<boolean> {
  try {
    await unlink(path)
    return true
  } catch {
    return false
  }
}

export const sameJson = (a: unknown, b: unknown): boolean => isDeepStrictEqual(a, b)

export const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

export const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)

export const simpleUuid = (): string => crypto.randomUUID().replaceAll('-', '')
