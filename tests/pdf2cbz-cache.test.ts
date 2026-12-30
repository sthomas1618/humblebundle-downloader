import { describe, expect, it } from 'bun:test'

import {
  archivedPdfSource,
  findPdfCbzEntryByCbzPath,
  hasRenderGenerationEvidence,
  isPdfCbzTransformForSource,
  nativeCbzTargets,
  shouldRegeneratePdfCbz,
  shouldSkipFailedPdfCbz,
  type PdfCbzCacheEntry,
} from '../src/download/cache'
import { selectionPath } from '../src/utils/safe-files'

describe('PDF to CBZ identity and ownership', () => {
  const render: PdfCbzCacheEntry = {
    pdfKey: 'first:issue.pdf',
    pdfOriginalPath: 'Comics/issue.pdf',
    pdfMtimeMs: 1,
    pdfSize: 100,
    cbzPath: 'Comics/issue.cbz',
    lastGeneratedMs: 1,
    transformStatus: 'generated',
    conversionMode: 'rendered',
    pdfSha256: 'a'.repeat(64),
    cbzSha256: 'b'.repeat(64),
  }

  it('protects native targets from conversion regardless of cache order', () => {
    const native: PdfCbzCacheEntry = {
      ...render,
      reconciliation: { kind: 'native', observedCbzSha256: 'c'.repeat(64) },
    }
    for (const entries of [
      { render, native },
      { native, render },
    ]) {
      const cache = { transforms: { pdf: { cbz: { version: 1, entries } } } }
      expect(nativeCbzTargets(cache).has(selectionPath(render.cbzPath))).toBe(true)
    }
  })

  it('does not identify reconciled native bytes as a conversion', () => {
    const cache = { transforms: { pdf: { cbz: { version: 1, entries: { render } } } } }
    expect(findPdfCbzEntryByCbzPath(cache, 'Elsewhere/issue.cbz')).toBeUndefined()
    expect(findPdfCbzEntryByCbzPath(cache, render.cbzPath)).toBe(render)
    cache.transforms.pdf.cbz.entries.render = {
      ...render,
      reconciliation: { kind: 'native', observedCbzSha256: 'c'.repeat(64) },
    }
    expect(findPdfCbzEntryByCbzPath(cache, render.cbzPath)).toBeUndefined()
  })

  it('requires a successful render with both generation hashes', () => {
    expect(hasRenderGenerationEvidence(render)).toBe(true)
    expect(hasRenderGenerationEvidence({ ...render, transformStatus: 'failed' })).toBe(false)
    expect(hasRenderGenerationEvidence({ ...render, conversionMode: 'extracted' })).toBe(false)
    expect(hasRenderGenerationEvidence({ ...render, pdfSha256: undefined })).toBe(false)
    expect(hasRenderGenerationEvidence({ ...render, cbzSha256: undefined })).toBe(false)
    for (const kind of ['legacy-rendered', 'staged-render'] as const) {
      expect(
        hasRenderGenerationEvidence({
          ...render,
          pdfSha256: undefined,
          cbzSha256: undefined,
          reconciliation: {
            kind,
            observedPdfSha256: 'a'.repeat(64),
            observedCbzSha256: 'b'.repeat(64),
          },
        })
      ).toBe(false)
    }
  })

  it('distinguishes a source key or path from an unrelated same-stem PDF', () => {
    const entry = { ...render, archivePdfPath: 'Archive/issue.pdf' }
    expect(isPdfCbzTransformForSource(entry, 'first:issue.pdf')).toBe(true)
    expect(isPdfCbzTransformForSource(entry, 'Comics/issue.pdf')).toBe(true)
    expect(isPdfCbzTransformForSource(entry, 'Archive/issue.pdf')).toBe(true)
    expect(isPdfCbzTransformForSource(entry, 'second:issue.pdf')).toBe(false)
    expect(isPdfCbzTransformForSource(entry, 'Elsewhere/issue.pdf')).toBe(false)
  })

  it('only uses a completed archive operation as a repair source', () => {
    const entry = { ...render, archivePdfPath: 'Archive/issue.pdf' }
    for (const archiveStatus of ['moved', 'duplicate-removed'] as const) {
      expect(archivedPdfSource({ ...entry, archiveStatus })).toBe(entry.archivePdfPath)
    }
    for (const archiveStatus of ['conflict', 'kept', 'not-configured', undefined] as const) {
      expect(archivedPdfSource({ ...entry, archiveStatus })).toBeUndefined()
    }
  })
})

describe('pdf2cbz cache invalidation', () => {
  const baseEntry: PdfCbzCacheEntry = {
    pdfMtimeMs: 1234,
    pdfSize: 4567,
    cbzPath: '/tmp/test.cbz',
    lastGeneratedMs: 9999,
  }

  it('regenerates when cache entry is missing', () => {
    const shouldRegen = shouldRegeneratePdfCbz(undefined, { mtimeMs: 1, size: 2 }, false)
    expect(shouldRegen).toBe(true)
  })

  it('regenerates when PDF mtime changes', () => {
    const shouldRegen = shouldRegeneratePdfCbz(baseEntry, { mtimeMs: 9999, size: 4567 }, false)
    expect(shouldRegen).toBe(true)
  })

  it('regenerates when PDF size changes', () => {
    const shouldRegen = shouldRegeneratePdfCbz(baseEntry, { mtimeMs: 1234, size: 999 }, false)
    expect(shouldRegen).toBe(true)
  })

  it('skips legacy entries when PDF stats match and the CBZ exists', () => {
    const shouldRegen = shouldRegeneratePdfCbz(baseEntry, { mtimeMs: 1234, size: 4567 }, false, {
      mtimeMs: 99,
      size: 100,
    })
    expect(shouldRegen).toBe(false)
  })

  it('regenerates generated entries without page validation metadata', () => {
    const shouldRegen = shouldRegeneratePdfCbz(
      { ...baseEntry, transformStatus: 'generated' },
      { mtimeMs: 1234, size: 4567 },
      false,
      { mtimeMs: 99, size: 100 }
    )
    expect(shouldRegen).toBe(true)
  })

  it('regenerates generated entries with mismatched page and image counts', () => {
    const shouldRegen = shouldRegeneratePdfCbz(
      { ...baseEntry, transformStatus: 'generated', pageCount: 10, imageCount: 20 },
      { mtimeMs: 1234, size: 4567 },
      false,
      { mtimeMs: 99, size: 100 }
    )
    expect(shouldRegen).toBe(true)
  })

  it('regenerates when PDF stats match but the CBZ is missing', () => {
    const shouldRegen = shouldRegeneratePdfCbz(baseEntry, { mtimeMs: 1234, size: 4567 }, false)
    expect(shouldRegen).toBe(true)
  })

  it('regenerates when forced even if stats match', () => {
    const shouldRegen = shouldRegeneratePdfCbz(baseEntry, { mtimeMs: 1234, size: 4567 }, true)
    expect(shouldRegen).toBe(true)
  })

  it('regenerates when a manifest entry has missing or stale CBZ stats', () => {
    const entry: PdfCbzCacheEntry = {
      ...baseEntry,
      cbzMtimeMs: 111,
      cbzSize: 222,
    }

    expect(shouldRegeneratePdfCbz(entry, { mtimeMs: 1234, size: 4567 }, false)).toBe(true)
    expect(
      shouldRegeneratePdfCbz(entry, { mtimeMs: 1234, size: 4567 }, false, {
        mtimeMs: 111,
        size: 999,
      })
    ).toBe(true)
    expect(
      shouldRegeneratePdfCbz(entry, { mtimeMs: 1234, size: 4567 }, false, {
        mtimeMs: 111,
        size: 222,
      })
    ).toBe(false)
  })

  it('skips unchanged failed entries unless forced or retried with render fallback', () => {
    const entry: PdfCbzCacheEntry = {
      ...baseEntry,
      transformStatus: 'failed',
      lastFailedMs: 10,
      lastError: 'No embedded images found',
      renderFallbackRequested: false,
    }

    expect(shouldSkipFailedPdfCbz(entry, { mtimeMs: 1234, size: 4567 }, false)).toBe(true)
    expect(shouldSkipFailedPdfCbz(entry, { mtimeMs: 9999, size: 4567 }, false)).toBe(false)
    expect(shouldSkipFailedPdfCbz(entry, { mtimeMs: 1234, size: 4567 }, true)).toBe(false)
    expect(shouldSkipFailedPdfCbz(entry, { mtimeMs: 1234, size: 4567 }, false, true)).toBe(false)
  })
})
