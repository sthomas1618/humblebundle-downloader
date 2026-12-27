import { createHash, randomUUID } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { copyFile, link, lstat, mkdir, rename, rm, unlink } from 'node:fs/promises'
import path from 'node:path'

export async function guardFile(file: string): Promise<() => Promise<void>> {
  const before = await lstat(file)
  if (!before.isFile()) throw new Error(`Expected a regular file: ${file}`)
  return async function checkUnchanged() {
    const after = await lstat(file)
    if (
      !after.isFile() ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs
    ) {
      throw new Error(`File changed during operation: ${file}`)
    }
  }
}

export async function fileDigest(
  file: string,
  algorithm: 'sha256' | 'md5' = 'sha256'
): Promise<string> {
  const check = await guardFile(file)
  const hash = createHash(algorithm)
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  await check()
  return hash.digest('hex')
}

export async function sameFileContent(left: string, right: string): Promise<boolean> {
  const [a, b] = await Promise.all([lstat(left), lstat(right)])
  if (!a.isFile() || !b.isFile() || a.size !== b.size) return false
  const [first, second] = await Promise.all([fileDigest(left), fileDigest(right)])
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
    await copyVerified(source, destination)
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
