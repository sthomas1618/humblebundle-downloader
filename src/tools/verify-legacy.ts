import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import fs, { lstat, readFile, writeFile, rm, mkdir, link } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { PdfCbzCacheEntry } from '../download/cache'
import type { MetadataData } from '../download/metadata'
import { guardFile, stableRead } from '../utils/safe-files'
import { getPdfPageCount, inspectCbzImageSet, validatePdfImageSet } from './pdf2cbz-helpers'

export type Candidate = { cacheKey: string; entry: PdfCbzCacheEntry; pdf?: string }
type Classification = 'native' | 'verified' | 'legacy' | 'modified' | 'unverifiable'
type Evidence = {
  stamp?: number[]
  path: string
  size: number
  sha256: string
  md5: string
  humbleMatches: string[]
  pages?: number
  images?: number
  formats?: string[]
  error?: string
}
type Row = {
  cacheKey: string
  pdfPath?: string
  cbzPath: string
  classification: Classification
  mode?: string
  pdf?: Evidence
  cbz?: Evidence
  issues: string[]
  checkpoint?: string
}
type Report = {
  kind: 'hbd-legacy-verification-v1'
  library: string
  total: number
  remaining: number
  counts: Record<Classification, number>
  rows: Row[]
}

export function downloadIndex(metadata: MetadataData) {
  const index = new Map<string, Set<string>>()
  for (const order of Object.values(metadata.orders)) {
    for (const product of order.products) {
      for (const item of product.downloads) {
        if (!item.md5 || !['pdf', 'cbz'].includes(item.extension?.toLowerCase())) continue
        const key = [
          item.extension.toLowerCase(),
          item.md5.toLowerCase(),
          item.fileSize || '*',
        ].join(':')
        const names = index.get(key) ?? new Set<string>()
        names.add(item.filename)
        index.set(key, names)
      }
    }
  }
  return index
}

async function inspect(file: string, type: 'pdf' | 'cbz', index: ReturnType<typeof downloadIndex>) {
  if (path.extname(file).toLowerCase() !== '.' + type) throw new Error('Unexpected file extension')
  return stableRead(file, async () => {
    const sha = createHash('sha256')
    const checksum = createHash('md5')
    let size = 0
    for await (const chunk of createReadStream(file)) {
      sha.update(chunk)
      checksum.update(chunk)
      size += chunk.length
    }
    const md5 = checksum.digest('hex')
    const humbleMatches = matchingDownloads(index, type, md5, size)
    const evidence: Evidence = {
      path: file,
      size,
      sha256: sha.digest('hex'),
      md5,
      humbleMatches,
      stamp: await stamp(file),
    }
    try {
      if (type === 'pdf') {
        evidence.pages = await getPdfPageCount(file)
        if (!evidence.pages) throw new Error('No PDF pages')
      } else {
        const result = await inspectCbzImageSet(file, true)
        evidence.images = result.imageCount
        evidence.formats = result.imageExtensions
        if (!result.imageCount) throw new Error('No CBZ images')
        if (new Set(result.entries).size !== result.entries.length)
          throw new Error('Duplicate page filenames')
        const validation = validatePdfImageSet(result.entries, result.imageCount, {
          requireReaderSafeFormats: true,
        })
        if (!validation.valid) evidence.error = validation.reasons.join('; ')
      }
    } catch (error) {
      evidence.error = error instanceof Error ? error.message : String(error)
    }
    return evidence
  })
}

async function verify(candidate: Candidate, index: ReturnType<typeof downloadIndex>): Promise<Row> {
  const { cacheKey, entry, pdf } = candidate
  const row: Row = {
    cacheKey,
    pdfPath: pdf,
    cbzPath: entry.cbzPath,
    mode: entry.conversionMode,
    classification: 'unverifiable',
    issues: [],
  }
  let modified = false
  for (const type of ['cbz', 'pdf'] as const) {
    const file = type === 'pdf' ? pdf : entry.cbzPath
    if (!file) {
      row.issues.push(`No usable ${type} path`)
      continue
    }
    try {
      const evidence = await inspect(file, type, index)
      row[type] = evidence
      if (evidence.error) row.issues.push(`${type}: ${evidence.error}`)
      const hash = type === 'pdf' ? entry.pdfSha256 : entry.cbzSha256
      const size = type === 'pdf' ? entry.pdfSize : entry.cbzSize
      if ((hash && hash !== evidence.sha256) || (size !== undefined && size !== evidence.size)) {
        modified = true
        row.issues.push(`${type} differs from cached hash or size`)
      }
    } catch (error) {
      row.issues.push(`${type}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const native = Boolean(row.cbz?.humbleMatches.length)
  if (entry.archiveStatus === 'conflict') row.issues.push('Conflicting archive mirror excluded')
  if (entry.transformStatus !== 'generated') row.issues.push('No successful generation record')
  if (row.pdf?.pages && row.cbz?.images !== undefined && row.pdf.pages !== row.cbz.images)
    row.issues.push(`PDF pages: ${row.pdf.pages}, CBZ images: ${row.cbz.images}`)
  // A native download remains protected even if the PDF differs or is missing.
  if (native) row.classification = 'native'
  else if (modified) row.classification = 'modified'
  else if (row.pdf && row.cbz && row.issues.length === 0) {
    row.classification =
      entry.conversionMode === 'rendered' && entry.pdfSha256 && entry.cbzSha256
        ? 'verified'
        : 'legacy'
  }
  return row
}

async function stamp(file?: string) {
  if (!file) return
  try {
    const { dev, ino, size, mtimeMs, ctimeMs } = await lstat(file)
    return [dev, ino, size, mtimeMs, ctimeMs]
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
}

export function matchingDownloads(
  index: ReturnType<typeof downloadIndex>,
  type: string,
  md5: string,
  size: number
) {
  return [
    ...new Set(
      [size, '*'].flatMap((length) => [...(index.get([type, md5, length].join(':')) ?? [])])
    ),
  ]
}

async function stamps(candidate: Candidate) {
  return Promise.all([stamp(candidate.pdf), stamp(candidate.entry.cbzPath)])
}

function checkpoint(
  candidate: Candidate,
  metadataKey: string,
  files: Awaited<ReturnType<typeof stamps>>
) {
  // An observation does not invalidate the evidence it was derived from.
  const entry = { ...candidate.entry }
  delete entry.reconciliation
  return createHash('sha256')
    .update(JSON.stringify([metadataKey, { ...candidate, entry }, files]))
    .digest('hex')
}

export async function currentCheckpoint(candidate: Candidate, metadataKey: string) {
  return checkpoint(candidate, metadataKey, await stamps(candidate))
}

export function metadataFingerprint(metadata: MetadataData) {
  return createHash('sha256').update(JSON.stringify(metadata.orders)).digest('hex')
}

export async function previousReport(file: string, library: string): Promise<Report | undefined> {
  try {
    const stats = await lstat(file)
    if (!stats.isFile()) throw new Error('Report must be a regular file')
    const report = JSON.parse(await readFile(file, 'utf8'))
    if (
      report?.kind !== 'hbd-legacy-verification-v1' ||
      report.library !== library ||
      !Array.isArray(report.rows)
    ) {
      throw new Error(
        `Choose a different --report-path. Existing file is not a verification report for ${library}.`
      )
    }
    return report
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function replaceReport(temporary: string, file: string): Promise<void> {
  if (process.platform !== 'win32') return fs.rename(temporary, file)

  // Windows readers can briefly block replacement. Never unlink the last checkpoint.
  const checkUnchanged = await guardFile(file)
  const waits = [50, 150, 400, 800, 1600]
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(temporary, file)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (attempt >= waits.length || !['EPERM', 'EBUSY', 'EACCES'].includes(code ?? '')) {
        throw error
      }
      await delay(waits[attempt])
      await checkUnchanged()
    }
  }
}

export async function verifyLegacy(
  candidates: Candidate[],
  metadata: MetadataData,
  library: string,
  file: string,
  limit = Infinity
) {
  if (path.extname(file).toLowerCase() !== '.json')
    throw new Error('--report-path must end in .json')
  const previous = await previousReport(file, library)
  const prior = new Map(previous?.rows.map((row) => [row.cacheKey, row]))
  const index = downloadIndex(metadata)
  const metadataKey = metadataFingerprint(metadata)
  const report: Report = {
    kind: 'hbd-legacy-verification-v1',
    library,
    total: candidates.length,
    remaining: candidates.length,
    counts: { native: 0, verified: 0, legacy: 0, modified: 0, unverifiable: 0 },
    rows: [],
  }
  let exists = Boolean(previous)
  async function save() {
    const temporary = file + '.' + randomUUID() + '.tmp'
    await mkdir(path.dirname(file), { recursive: true })
    try {
      await writeFile(temporary, JSON.stringify(report, undefined, 2) + '\n', { flag: 'wx' })
      await (exists ? replaceReport(temporary, file) : link(temporary, file))
      exists = true
    } finally {
      await rm(temporary, { force: true })
    }
  }
  function add(row: Row) {
    report.rows.push(row)
    report.counts[row.classification]++
    report.remaining--
  }
  const pending: Candidate[] = []
  const retries = new Map<string, Candidate>()
  for (const candidate of candidates) {
    const row = prior.get(candidate.cacheKey)
    const files = row?.checkpoint ? await stamps(candidate).catch(() => {}) : undefined
    if (files && row?.checkpoint === checkpoint(candidate, metadataKey, files)) add(row)
    else if (row && !row.checkpoint) retries.set(candidate.cacheKey, candidate)
    else pending.push(candidate)
  }
  for (const key of prior.keys()) {
    const candidate = retries.get(key)
    if (candidate) pending.push(candidate)
  }
  const reused = report.rows.length
  let scanned = 0
  for (const candidate of pending.slice(0, limit)) {
    const before = await stamps(candidate).catch(() => {})
    const row = await verify(candidate, index)
    // A successful retry supersedes the timestamp from before cloud hydration.
    if (before && row.pdf) before[0] = row.pdf.stamp
    if (before && row.cbz) before[1] = row.cbz.stamp
    const after = await stamps(candidate).catch(() => {})
    if (!before || !after || JSON.stringify(before) !== JSON.stringify(after)) {
      row.classification = 'unverifiable'
      row.issues.push('File state changed during verification. Retry this pair.')
    } else if ((row.pdf || !before[0]) && (row.cbz || !before[1])) {
      row.checkpoint = checkpoint(candidate, metadataKey, after)
    }
    add(row)
    scanned++
    if (scanned % 10 === 0) {
      await save()
      console.info(`Verified ${report.rows.length}/${report.total} records`)
    }
  }
  await save()
  return { report, reused, scanned }
}
