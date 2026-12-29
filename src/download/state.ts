import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export async function readState<T>(
  file: string,
  parse: (data: unknown) => T,
  empty: () => T
): Promise<T> {
  try {
    const raw = await readFile(file, 'utf8')
    return parse(JSON.parse(raw.replace(/^\uFEFF/, '')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return empty()
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(
      `Cannot load "${file}". Check permissions or restore a valid backup. ${message}`,
      { cause: error }
    )
  }
}

export async function writeState(file: string, payload: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, payload, { flag: 'wx' })
    await rename(temporary, file)
  } finally {
    await rm(temporary, { force: true })
  }
}
