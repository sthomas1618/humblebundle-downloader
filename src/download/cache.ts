import path from 'node:path'
import { selectionPath } from '../utils/safe-files'
import { isRecord, readState, writeState } from './state'

export type CacheEntry = {
  urlLastModified?: string
  uploadedAt?: string
  md5?: string
}

export type PdfCbzCacheEntry = {
  reconciliation?: {
    kind: 'native' | 'legacy-rendered' | 'legacy-extracted' | 'staged-render'
    observedPdfSha256?: string
    observedCbzSha256: string
  }
  version?: 1
  transformStatus?: 'generated' | 'failed'
  source?: 'humble' | 'local'
  libraryName?: string
  libraryPath?: string
  localProductKey?: string
  productTitle?: string
  series?: string
  publisher?: string
  metadataSources?: {
    title?: string
    series?: string
    publisher?: string
  }
  pdfKey?: string
  pdfOriginalPath?: string
  pdfSha256?: string
  cbzSha256?: string
  pdfMtimeMs: number
  pdfSize: number
  cbzPath: string
  cbzMtimeMs?: number
  cbzSize?: number
  archivePdfPath?: string
  archiveStatus?: 'not-configured' | 'moved' | 'duplicate-removed' | 'conflict' | 'kept'
  archiveConflictReason?: string
  lastGeneratedMs: number
  lastFailedMs?: number
  lastError?: string
  imageCount?: number
  pageCount?: number
  conversionMode?: 'extracted' | 'rendered'
  renderImageFormat?: 'jpg' | 'png'
  validationWarnings?: string[]
  renderFallbackUsed?: boolean
  renderFallbackRequested?: boolean
  comicInfoPreserved?: boolean
  comicInfoGenerated?: boolean
  comicInfoMerged?: boolean
  comicInfoFields?: string[]
}

export type PdfFileStats = {
  mtimeMs: number
  size: number
}

export type PdfCbzCache = {
  version: number
  entries: Record<string, PdfCbzCacheEntry>
}

export type CacheTransforms = {
  pdf?: {
    cbz?: PdfCbzCache
  }
}

export type FlatBundleLocation = {
  cacheKey: string
  orderId?: string
  bundleTitle: string
  productTitle: string
  bundlePath: string
}

export type FlatIndexEntry = {
  flatCacheKey: string
  canonicalPath: string
  libraryName?: string
  libraryPath: string
  publisher: string
  series: string
  productKey: string
  productTitle: string
  filename: string
  bundleLocations: FlatBundleLocation[]
}

export type FlatIndex = {
  version: 1
  entries: Record<string, FlatIndexEntry>
}

export type CacheData = Record<string, CacheEntry> & {
  transforms?: CacheTransforms
  flatIndex?: FlatIndex
}

const CACHE_FILE = '.cache.json'

export function resolveCachePath(libraryPath: string, cachePath?: string): string {
  return cachePath ? path.resolve(cachePath) : path.join(libraryPath, CACHE_FILE)
}

function defaultPdfCbzCache(): PdfCbzCache {
  return {
    version: 1,
    entries: {},
  }
}

function indexEntries(value: unknown, name: string) {
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.entries))
    throw new Error(`Invalid or unsupported ${name} index`)
  return Object.entries(value.entries)
}

function normalizeCache(data: unknown): CacheData {
  if (!isRecord(data)) throw new Error('Expected a cache object')
  for (const [key, value] of Object.entries(data)) {
    if (!isRecord(value)) throw new Error(`Invalid cache entry ${key}`)
    if (key === 'flatIndex') {
      for (const [id, entry] of indexEntries(value, key)) {
        if (
          !isRecord(entry) ||
          typeof entry.canonicalPath !== 'string' ||
          !Array.isArray(entry.bundleLocations) ||
          !entry.bundleLocations.every(
            (location) => isRecord(location) && typeof location.cacheKey === 'string'
          )
        )
          throw new Error(`Invalid flat entry ${id}`)
      }
    } else if (key === 'transforms') {
      if (value.pdf === undefined) continue
      if (!isRecord(value.pdf)) throw new Error('Invalid PDF transforms')
      if (value.pdf.cbz === undefined) continue
      for (const [id, entry] of indexEntries(value.pdf.cbz, 'PDF transform')) {
        if (
          !isRecord(entry) ||
          (entry.version !== undefined && entry.version !== 1) ||
          typeof entry.cbzPath !== 'string' ||
          typeof entry.pdfSize !== 'number' ||
          typeof entry.pdfMtimeMs !== 'number' ||
          typeof entry.lastGeneratedMs !== 'number'
        )
          throw new Error(`Invalid PDF transform ${id}`)
      }
    } else if (
      ['urlLastModified', 'uploadedAt', 'md5'].some(
        (field) => value[field] !== undefined && typeof value[field] !== 'string'
      )
    ) {
      throw new Error(`Invalid download metadata for ${key}`)
    }
  }
  return data as CacheData
}

function ensureFlatIndex(cache: CacheData): FlatIndex {
  if (!cache.flatIndex) {
    cache.flatIndex = {
      version: 1,
      entries: {},
    }
  }
  return cache.flatIndex
}

export type FlatIndexUpdate = Omit<FlatIndexEntry, 'bundleLocations'> & {
  bundleLocation: FlatBundleLocation
}

export function upsertFlatIndexEntry(cache: CacheData, entry: FlatIndexUpdate): void {
  const flatIndex = ensureFlatIndex(cache)
  const existing = flatIndex.entries[entry.flatCacheKey]
  const bundleLocations = existing?.bundleLocations ?? []
  const existingLocationIndex = bundleLocations.findIndex(
    (location) => location.cacheKey === entry.bundleLocation.cacheKey
  )
  if (existingLocationIndex === -1) {
    bundleLocations.push(entry.bundleLocation)
  } else {
    bundleLocations[existingLocationIndex] = entry.bundleLocation
  }

  flatIndex.entries[entry.flatCacheKey] = {
    flatCacheKey: entry.flatCacheKey,
    canonicalPath: entry.canonicalPath,
    libraryName: entry.libraryName,
    libraryPath: entry.libraryPath,
    publisher: entry.publisher,
    series: entry.series,
    productKey: entry.productKey,
    productTitle: entry.productTitle,
    filename: entry.filename,
    bundleLocations,
  }
}

// A single file can satisfy several purchases. Publish their links only after a match or success.
export function recordCacheAssociations(
  cache: CacheData,
  cacheKey: string,
  entry: CacheEntry,
  flatIndexEntries: FlatIndexUpdate[] = [],
  additionalCacheKeys: string[] = []
): void {
  cache[cacheKey] = entry
  for (const key of additionalCacheKeys) cache[key] = entry
  for (const update of flatIndexEntries) {
    cache[update.flatCacheKey] = entry
    cache[update.bundleLocation.cacheKey] = entry
    upsertFlatIndexEntry(cache, update)
  }
}

export function getPdfCbzEntry(cache: CacheData, pdfKey: string): PdfCbzCacheEntry | undefined {
  return cache.transforms?.pdf?.cbz?.entries[pdfKey]
}

export function setPdfCbzEntry(cache: CacheData, pdfKey: string, entry: PdfCbzCacheEntry): void {
  if (!cache.transforms) {
    cache.transforms = {}
  }
  if (!cache.transforms.pdf) {
    cache.transforms.pdf = {}
  }
  if (!cache.transforms.pdf.cbz) {
    cache.transforms.pdf.cbz = defaultPdfCbzCache()
  }
  cache.transforms.pdf.cbz.entries[pdfKey] = entry
}

export function getPdfCbzEntries(cache: CacheData): Array<[string, PdfCbzCacheEntry]> {
  return Object.entries(cache.transforms?.pdf?.cbz?.entries ?? {})
}

function sameResolvedPath(left: string | undefined, right: string): boolean {
  return left ? selectionPath(left) === selectionPath(right) : false
}

export function isReconciledNative(entry: PdfCbzCacheEntry): boolean {
  return entry.reconciliation?.kind === 'native'
}

// Writers must protect every native target, even if an older record shares its path.
export function nativeCbzTargets(cache: CacheData): Set<string> {
  return new Set(
    getPdfCbzEntries(cache)
      .filter(([, entry]) => isReconciledNative(entry))
      .map(([, entry]) => selectionPath(entry.cbzPath))
  )
}

// Observed reconciliation hashes are not generation hashes. Callers still verify the bytes.
export function hasRenderGenerationEvidence(entry: PdfCbzCacheEntry): boolean {
  return Boolean(
    entry.transformStatus === 'generated' &&
    entry.conversionMode === 'rendered' &&
    entry.pdfSha256 &&
    entry.cbzSha256
  )
}

export function archivedPdfSource(entry: PdfCbzCacheEntry): string | undefined {
  return entry.archiveStatus === 'moved' || entry.archiveStatus === 'duplicate-removed'
    ? entry.archivePdfPath
    : undefined
}

export function findPdfCbzEntryByCbzPath(
  cache: CacheData,
  cbzPath: string | undefined
): PdfCbzCacheEntry | undefined {
  if (!cbzPath) return
  const entry = getPdfCbzEntries(cache).find(([, item]) =>
    sameResolvedPath(item.cbzPath, cbzPath)
  )?.[1]
  return entry && !isReconciledNative(entry) ? entry : undefined
}

export function isPdfCbzTransformForSource(
  entry: PdfCbzCacheEntry | undefined,
  sourcePdfPath: string
): boolean {
  return Boolean(
    entry &&
    (sameResolvedPath(entry.pdfOriginalPath, sourcePdfPath) ||
      sameResolvedPath(entry.archivePdfPath, sourcePdfPath) ||
      entry.pdfKey === sourcePdfPath)
  )
}

export function shouldRegeneratePdfCbz(
  entry: PdfCbzCacheEntry | undefined,
  stats: PdfFileStats,
  force: boolean,
  cbzStats?: PdfFileStats
): boolean {
  if (force || !entry) {
    return true
  }
  if (entry.pdfMtimeMs !== stats.mtimeMs || entry.pdfSize !== stats.size) {
    return true
  }
  if (entry.transformStatus === 'generated' && entry.pageCount === undefined) {
    return true
  }
  if (
    entry.transformStatus === 'generated' &&
    entry.pageCount !== undefined &&
    entry.imageCount !== undefined &&
    entry.pageCount !== entry.imageCount
  ) {
    return true
  }
  if (!cbzStats) {
    return true
  }
  if (entry.cbzSize !== undefined || entry.cbzMtimeMs !== undefined) {
    return entry.cbzSize !== cbzStats.size || entry.cbzMtimeMs !== cbzStats.mtimeMs
  }
  return false
}

export function shouldSkipFailedPdfCbz(
  entry: PdfCbzCacheEntry | undefined,
  pdfStats: PdfFileStats,
  force: boolean,
  renderFallbackRequested = false
): boolean {
  return Boolean(
    entry?.transformStatus === 'failed' &&
    !force &&
    entry.pdfMtimeMs === pdfStats.mtimeMs &&
    entry.pdfSize === pdfStats.size &&
    Boolean(entry.renderFallbackRequested) === renderFallbackRequested
  )
}

export async function loadCache(libraryPath: string, cachePath?: string): Promise<CacheData> {
  return readState(resolveCachePath(libraryPath, cachePath), normalizeCache, () => ({}))
}

export async function saveCache(
  libraryPath: string,
  cache: CacheData,
  cachePathOverride?: string
): Promise<void> {
  const payload = JSON.stringify(cache, undefined, 2)
  const cachePath = resolveCachePath(libraryPath, cachePathOverride)
  await writeState(cachePath, payload)
}
