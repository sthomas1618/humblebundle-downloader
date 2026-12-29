import { AsyncLocalStorage } from 'node:async_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import { createHash, randomUUID } from 'node:crypto'
import fs, { constants } from 'node:fs'
import { copyFile, link, lstat, mkdir, rename, rm, unlink } from 'node:fs/promises'
import path from 'node:path'

export function selectionPath(file: string): string {
  const resolved = path.resolve(file)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export class FileChangedError extends Error {
  constructor(
    readonly file: string,
    readonly fields: string[]
  ) {
    super(`File changed during operation: ${file} (${fields.join(', ')})`)
  }
}

export type ReadSummary = {
  recoveredReads: number
  unstableReads: number
  changes: { file: string; fields: string[]; attempt: number }[]
}

// Scope retries to planning or previews. Writes and their verification run outside this context.
const scans = new AsyncLocalStorage<ReadSummary>()

export function withReadRetries<T>(scan: (summary: ReadSummary) => Promise<T>): Promise<T> {
  const summary: ReadSummary = { recoveredReads: 0, unstableReads: 0, changes: [] }
  return scans.run(summary, scan, summary)
}

export function withoutReadRetries<T>(operation: () => Promise<T>): Promise<T> {
  return scans.exit(operation)
}

export async function guardFile(file: string): Promise<() => Promise<void>> {
  const before = await lstat(file)
  if (!before.isFile()) throw new Error(`Expected a regular file: ${file}`)
  return async function checkUnchanged() {
    const after = await lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') throw new FileChangedError(file, ['missing'])
      throw error
    })
    const fields: string[] = (['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'] as const).filter(
      (key) => before[key] !== after[key]
    )
    if (!after.isFile()) fields.push('type')
    if (fields.length > 0) throw new FileChangedError(file, fields)
  }
}

export async function fileDigest(
  file: string,
  algorithm: 'sha256' | 'md5' = 'sha256'
): Promise<string> {
  return stableRead(file, async () => {
    const hash = createHash(algorithm)
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk)
    return hash.digest('hex')
  })
}

// Retry the entire observation so hashes and inspection results describe the same file.
export async function stableRead<T>(file: string, read: () => Promise<T>): Promise<T> {
  const scan = scans.getStore()
  if (!scan) return readOnce(file, read)
  const waits = [250, 1000]
  for (let attempt = 1; ; attempt++) {
    try {
      const digest = await readOnce(file, read)
      if (attempt > 1) scan.recoveredReads++
      return digest
    } catch (error) {
      const change =
        attempt > 1 && (error as NodeJS.ErrnoException)?.code === 'ENOENT'
          ? new FileChangedError(file, ['missing'])
          : error
      if (!(change instanceof FileChangedError)) throw error
      scan.changes.push({ file, fields: change.fields, attempt })
      if (attempt > waits.length) {
        scan.unstableReads++
        throw change
      }
      await delay(waits[attempt - 1])
    }
  }
}

async function readOnce<T>(file: string, read: () => Promise<T>): Promise<T> {
  const check = await guardFile(file)
  let result: T
  try {
    result = await read()
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT')
      throw new FileChangedError(file, ['missing'])
    throw error
  }
  await check()
  return result
}

export async function sameFileContent(left: string, right: string): Promise<boolean> {
  const [a, b] = await Promise.all([lstat(left), lstat(right)])
  if (!a.isFile() || !b.isFile() || a.size !== b.size) return false
  const first = await fileDigest(left)
  const second = await fileDigest(right)
  return first === second
}

async function copyVerified(source: string, destination: string): Promise<void> {
  await copyFile(source, destination, constants.COPYFILE_EXCL)
  if (!(await sameFileContent(source, destination))) {
    throw new Error(`Copy verification failed: ${destination}`)
  }
}

export async function moveExclusive(source: string, destination: string): Promise<void> {
  await mkdir(path.dirname(destination), { recursive: true })
  const sourceStats = await lstat(source)
  if (!sourceStats.isFile()) throw new Error(`Expected a regular file: ${source}`)
  // rename can silently overwrite a target created after planning.
  try {
    await link(source, destination)
  } catch (error) {
    if (
      !['EXDEV', 'EPERM', 'EACCES', 'ENOTSUP', 'ENOSYS'].includes(
        (error as NodeJS.ErrnoException).code ?? ''
      )
    )
      throw error
    const checkSource = await guardFile(source)
    await copyVerified(source, destination)
    await checkSource()
  }
  await unlink(source)
}

export async function replaceVerified(
  source: string,
  destination: string,
  quarantine?: string
): Promise<void> {
  const checkSource = await guardFile(source)
  const checkDestination = await guardFile(destination)
  const staged = path.join(path.dirname(destination), `.hbd-${randomUUID()}.tmp`)
  try {
    await copyVerified(source, staged)
    if (quarantine) {
      await mkdir(path.dirname(quarantine), { recursive: true })
      await copyVerified(destination, quarantine)
    }
    await checkSource()
    await checkDestination()
    await rename(staged, destination)
    await checkSource()
    await unlink(source)
  } finally {
    await rm(staged, { force: true })
  }
}
