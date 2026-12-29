import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, link, lstat, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { CacheData, PdfCbzCacheEntry } from '../download/cache'
import type { MetadataData } from '../download/metadata'
import { fileDigest, FileChangedError, guardFile, selectionPath } from '../utils/safe-files'
import { inspectCbzImageSet, getPdfPageCount } from './pdf2cbz-helpers'
import {
  currentCheckpoint,
  downloadIndex,
  matchingDownloads,
  metadataFingerprint,
  previousReport,
  type Candidate,
} from './verify-legacy'

type Staged = {
  ok: boolean
  sourceSha256: string
  cbzSha256: string
  cbzPath: string
  pages: number
  images: number
  bytes: number
}
type Options = {
  library: string
  cachePath: string
  cache: CacheData
  checkCache: () => Promise<void>
  candidates: Candidate[]
  metadata: MetadataData
  audit: string
  recoveries?: string
  apply: boolean
}

function validHash(value?: string): value is string {
  return Boolean(value && /^[\da-f]{64}$/.test(value))
}

async function loadStaging(file?: string) {
  const records = new Map<string, Staged>()
  if (!file) return records
  const results: Staged[] = JSON.parse(await readFile(file, 'utf8'))
  if (!Array.isArray(results)) throw new Error('Expected an array of staged results')
  for (const item of results) {
    if (item.ok !== true) continue
    if (
      !validHash(item.sourceSha256) ||
      !validHash(item.cbzSha256) ||
      records.has(item.sourceSha256) ||
      !path.isAbsolute(item.cbzPath) ||
      path.dirname(item.cbzPath) !== path.dirname(path.resolve(file)) ||
      path.extname(item.cbzPath).toLowerCase() !== '.cbz'
    )
      throw new Error('Invalid or ambiguous staged result')
    records.set(item.sourceSha256, item)
  }
  return records
}

async function saveWithBackup(options: Options) {
  const backup = options.cachePath + '.' + randomUUID() + '.bak'
  const temporary = backup + '.tmp'
  await options.checkCache()
  await copyFile(options.cachePath, backup, constants.COPYFILE_EXCL)
  console.info('Cache backup: ' + backup)
  try {
    await writeFile(temporary, JSON.stringify(options.cache, undefined, 2) + '\n', { flag: 'wx' })
    await options.checkCache()
    await rename(temporary, options.cachePath)
  } finally {
    await rm(temporary, { force: true })
  }
}

type Publication = { temporary: string; target: string; check: () => Promise<void> }

export async function checkRecoveryCopy(
  file: string,
  expected: string,
  guard: () => Promise<void>
) {
  try {
    await guard()
  } catch (error) {
    // Sync providers can update ctime while the rest of a batch is prepared.
    // Accept only a fresh, stable digest of this private copy, never a changed source.
    if (
      !(error instanceof FileChangedError) ||
      error.fields.length !== 1 ||
      error.fields[0] !== 'ctimeMs'
    )
      throw error
    if ((await fileDigest(file)) !== expected) throw new Error('Staged copy changed')
  }
}

async function recover(
  options: Options,
  candidate: Candidate,
  staged: Staged,
  pages: number,
  sourceMd5: string,
  publications: Publication[]
) {
  const { entry, pdf } = candidate
  const target = entry.cbzPath
  if (
    !pdf ||
    pdf !== entry.pdfOriginalPath ||
    entry.archiveStatus === 'conflict' ||
    path.extname(pdf).toLowerCase() !== '.pdf' ||
    target !== path.join(path.dirname(pdf), path.parse(pdf).name + '.cbz') ||
    staged.pages !== pages ||
    staged.images !== pages ||
    pages < 1
  )
    throw new Error('Unexpected source, destination or page count')
  const relative = path.relative(
    await realpath(options.library),
    await realpath(path.dirname(target))
  )
  if (relative.startsWith('..') || path.isAbsolute(relative))
    throw new Error('Destination outside library')
  const checkSource = await guardFile(pdf)
  const checkStaged = await guardFile(staged.cbzPath)
  const stagedStats = await lstat(staged.cbzPath)
  const pdfStats = await lstat(pdf)
  if (
    (await fileDigest(pdf)) !== staged.sourceSha256 ||
    (await fileDigest(pdf, 'md5')) !== sourceMd5 ||
    (await getPdfPageCount(pdf)) !== pages ||
    stagedStats.size !== staged.bytes ||
    (await fileDigest(staged.cbzPath)) !== staged.cbzSha256
  )
    throw new Error('Source or staged file changed')
  const zip = await inspectCbzImageSet(staged.cbzPath, true)
  if (
    zip.imageCount !== pages ||
    new Set(zip.entries).size !== pages ||
    zip.imageExtensions.length !== 1 ||
    !['.jpg', '.png'].includes(zip.imageExtensions[0])
  )
    throw new Error('Invalid staged image set')
  await checkSource()
  await checkStaged()
  if (!options.apply) return
  // Publish exclusively from a private copy. The staging file remains independent.
  const temporary = path.join(path.dirname(target), '.hbd-' + randomUUID() + '.tmp')
  let stats
  try {
    await copyFile(staged.cbzPath, temporary, constants.COPYFILE_EXCL)
    stats = await lstat(temporary)
    const guard = await guardFile(temporary)
    if ((await fileDigest(temporary)) !== staged.cbzSha256) throw new Error('Staged copy changed')
    publications.push({
      temporary,
      target,
      check: async () => {
        await checkRecoveryCopy(temporary, staged.cbzSha256, guard)
        await checkSource()
      },
    })
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
  delete entry.lastError
  delete entry.lastFailedMs
  // A staged manifest is not a trusted in-process generation record.
  delete entry.pdfSha256
  delete entry.cbzSha256
  Object.assign(entry, {
    transformStatus: 'generated',
    conversionMode: 'rendered',
    renderImageFormat: zip.imageExtensions[0] === '.jpg' ? 'jpg' : 'png',
    pdfSize: pdfStats.size,
    pdfMtimeMs: pdfStats.mtimeMs,
    cbzSize: stats.size,
    cbzMtimeMs: stats.mtimeMs,
    pageCount: pages,
    imageCount: pages,
    lastGeneratedMs: stats.mtimeMs,
    reconciliation: {
      kind: 'staged-render',
      observedPdfSha256: staged.sourceSha256,
      observedCbzSha256: staged.cbzSha256,
    },
  } satisfies Partial<PdfCbzCacheEntry>)
}

export async function reconcileLegacy(options: Options) {
  const { metadata, candidates, library } = options
  const report = await previousReport(options.audit, library)
  if (
    !report ||
    report.remaining !== 0 ||
    report.total !== candidates.length ||
    report.rows.length !== report.total
  )
    throw new Error('A complete verification report is required. Run --verify-legacy first.')
  if (Object.keys(metadata.orders).length === 0)
    throw new Error('Humble metadata required for reconciliation')
  const rows = new Map(report.rows.map((row) => [row.cacheKey, row]))
  const sourceCounts = new Map<string, number>()
  const targets = new Set<string>()
  for (const { cacheKey, entry } of candidates) {
    const row = rows.get(cacheKey)
    const target = selectionPath(entry.cbzPath)
    if (!row || row.cbzPath !== entry.cbzPath || targets.has(target))
      throw new Error('Ambiguous or mismatched audit records')
    targets.add(target)
    const hash = row.pdf?.sha256
    if (hash) sourceCounts.set(hash, (sourceCounts.get(hash) ?? 0) + 1)
  }
  const staged = await loadStaging(options.recoveries)
  const index = downloadIndex(metadata)
  const fingerprint = metadataFingerprint(metadata)
  const alternatives = new Set<string>()
  for (const order of Object.values(metadata.orders)) {
    for (const product of order.products) {
      if (product.downloads.some((d) => d.extension?.toLowerCase() === 'cbz')) {
        for (const d of product.downloads)
          if (d.extension?.toLowerCase() === 'pdf' && d.md5) alternatives.add(d.md5.toLowerCase())
      }
    }
  }
  const counts = { native: 0, legacy: 0, recoveries: 0, unchanged: 0, held: 0 }
  const recoveries = []
  function hold(cacheKey: string, reason: string) {
    counts.held++
    console.warn('Held: ' + cacheKey + '; ' + reason)
  }
  for (const candidate of candidates) {
    const { cacheKey, entry, pdf } = candidate
    const row = rows.get(cacheKey)!
    const source = row.pdf
    const cbz = row.cbz
    if (
      !row.checkpoint ||
      row.pdfPath !== pdf ||
      row.mode !== entry.conversionMode ||
      row.checkpoint !== (await currentCheckpoint(candidate, fingerprint))
    ) {
      hold(cacheKey, 'stale verification; run --verify-legacy')
      continue
    }
    if (
      entry.reconciliation &&
      (entry.reconciliation.kind === 'native' || row.classification !== 'native')
    ) {
      if (
        entry.reconciliation.observedCbzSha256 !== cbz?.sha256 ||
        entry.reconciliation.observedPdfSha256 !== source?.sha256
      )
        hold(cacheKey, 'previously observed files changed')
      else counts.unchanged++
      continue
    }
    if (!cbz && entry.transformStatus === 'failed' && row.classification === 'unverifiable') {
      const result = source && staged.get(source.sha256)
      if (
        !result ||
        !source?.pages ||
        source.error ||
        sourceCounts.get(source.sha256) !== 1 ||
        matchingDownloads(index, 'pdf', source.md5, source.size).length === 0 ||
        alternatives.has(source.md5) ||
        !row.issues.some((issue) => issue.startsWith('cbz: ENOENT'))
      ) {
        hold(cacheKey, 'no unique verified recovery or possible native alternative')
        continue
      }
      recoveries.push({ candidate, result, pages: source.pages, sourceMd5: source.md5 })
      continue
    }
    if (!cbz || !validHash(cbz.sha256) || cbz.path !== entry.cbzPath) {
      hold(cacheKey, 'missing CBZ evidence')
      continue
    }
    const native = matchingDownloads(index, 'cbz', cbz.md5, cbz.size).length > 0
    if (native && row.classification === 'native') {
      counts.native++
    } else if (row.classification === 'verified' && !native) {
      counts.unchanged++
      continue
    } else if (
      !native &&
      row.classification === 'legacy' &&
      row.issues.length === 0 &&
      entry.transformStatus === 'generated' &&
      validHash(source?.sha256) &&
      source?.pages &&
      source.pages === cbz.images &&
      (row.mode === 'rendered' || row.mode === 'extracted')
    ) {
      counts.legacy++
    } else {
      hold(cacheKey, 'insufficient or conflicting evidence')
      continue
    }
    if (options.apply)
      entry.reconciliation = {
        kind: native ? 'native' : row.mode === 'rendered' ? 'legacy-rendered' : 'legacy-extracted',
        observedPdfSha256: source?.sha256,
        observedCbzSha256: cbz.sha256,
      }
  }
  const publications: Publication[] = []
  const published: Publication[] = []
  try {
    for (const { candidate, result, pages, sourceMd5 } of recoveries) {
      try {
        await recover(options, candidate, result, pages, sourceMd5, publications)
        counts.recoveries++
        console.info((options.apply ? 'Prepared: ' : 'Would recover: ') + candidate.entry.cbzPath)
      } catch (error) {
        hold(candidate.cacheKey, String(error))
      }
    }
    if (options.apply && (counts.native || counts.legacy || counts.recoveries)) {
      await options.checkCache()
      for (const item of publications) {
        await item.check()
        await link(item.temporary, item.target)
        published.push(item)
      }
      await saveWithBackup(options)
    }
  } catch (error) {
    // Roll back only links still pointing to our own staged copies.
    for (const { target, temporary } of published) {
      try {
        const a = await lstat(target, { bigint: true })
        const b = await lstat(temporary, { bigint: true })
        if (a.ino !== 0n && a.ino === b.ino && a.dev === b.dev) await rm(target)
        else console.warn('Check uncommitted recovery: ' + target)
      } catch (rollbackError) {
        console.warn('Check uncommitted recovery: ' + target + '; ' + String(rollbackError))
      }
    }
    throw error
  } finally {
    for (const item of publications) await rm(item.temporary, { force: true })
  }
  return counts
}
