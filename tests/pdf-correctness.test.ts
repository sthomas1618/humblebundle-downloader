import fs, { mkdtemp, readFile, rm, writeFile, mkdir, readdir, rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'

import { pdf2cbzCommandTestUtils as utils } from '../src/cli/commands/pdf2cbz'
import { comic, runPdf2Cbz as run } from './helpers/pdf'
import {
  getPdfCbzEntries,
  loadCache,
  saveCache,
  findPdfCbzEntryByCbzPath,
} from '../src/download/cache'
import { createCbz, inspectCbzImageSet } from '../src/tools/pdf2cbz-helpers'
import { fileDigest, FileChangedError, guardFile } from '../src/utils/safe-files'
import { verifyLegacy } from '../src/tools/verify-legacy'
import { checkRecoveryCopy, reconcileLegacy } from '../src/tools/reconcile-legacy'
import { loadMetadata } from '../src/download/metadata'

describe('PDF conversion safety', () => {
  let root: string, pdf: string, cbz: string
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'hbd-pdf-safety-'))
    pdf = path.join(root, 'issue.pdf')
    cbz = path.join(root, 'issue.cbz')
    await writeFile(pdf, comic())
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('rejects missing hashes and same-length substitutions of either file', async () => {
    await writeFile(cbz, 'comic')
    const hashes = { pdfSha256: await fileDigest(pdf), cbzSha256: await fileDigest(cbz) }
    expect(await utils.verifiedPair(pdf, cbz, {})).toBe(false)
    expect(await utils.verifiedPair(pdf, cbz, hashes)).toBe(true)
    await writeFile(cbz, 'other')
    expect(await utils.verifiedPair(pdf, cbz, hashes)).toBe(false)
    await writeFile(cbz, 'comic')
    await writeFile(pdf, comic().replace('Hello', 'World'))
    expect(await utils.verifiedPair(pdf, cbz, hashes)).toBe(false)
  })

  it('does not publish over a target that appeared during conversion', async () => {
    await writeFile(cbz, 'native')
    await expect(createCbz(cbz, [pdf])).rejects.toThrow()
    expect(await readFile(cbz, 'utf8')).toBe('native')
  })

  it('ignores a conflicting mirror even when the original disappears', async () => {
    const archivePdfPath = path.join(root, 'mirror.pdf')
    await writeFile(archivePdfPath, comic(true))
    const entry = {
      pdfOriginalPath: pdf,
      archivePdfPath,
      cbzPath: cbz,
      pdfMtimeMs: 1,
      pdfSize: 1,
      lastGeneratedMs: 1,
      archiveStatus: 'conflict' as const,
    }
    expect(utils.resolveRepairSourcePdf(entry)).toBe(pdf)
    await rm(pdf)
    expect(utils.resolveRepairSourcePdf(entry)).toBeUndefined()
    for (const archiveStatus of ['duplicate-removed', 'moved'] as const)
      expect(utils.resolveRepairSourcePdf({ ...entry, archiveStatus })).toBe(archivePdfPath)
  })

  it('rejects contradictory metadata, ambiguous purchases and filename-only claims', async () => {
    const download = {
      filename: 'issue.pdf',
      cacheKey: 'key',
      platform: 'ebook',
      extension: 'pdf',
      fileSize: 1,
      md5: '',
    }
    const order = {
      orderId: 'a',
      updatedAt: 'now',
      bundleTitle: 'bundle',
      products: [{ productTitle: 'book', downloads: [download] }],
    }
    const humbleMetadata = { version: 1 as const, updatedAt: 'now', orders: { a: order } }
    function identify() {
      return utils.identifyPdf(pdf, { humbleMetadata })
    }
    expect(await identify()).toEqual({ uncertain: true, fields: undefined })
    download.fileSize = 0
    expect(await identify()).toEqual({ uncertain: true, fields: undefined })
    download.fileSize = comic().length
    download.md5 = '0'.repeat(32)
    expect(await identify()).toEqual({ uncertain: true, fields: undefined })
    download.md5 = await fileDigest(pdf, 'md5')
    expect(await identify()).toMatchObject({ uncertain: false, fields: { Title: 'book' } })
    Object.assign(humbleMetadata.orders, { b: { ...order, orderId: 'b' } })
    expect(await identify()).toEqual({ uncertain: true, fields: undefined })
  })

  it('uses the directory root for a single file, a growing directory and globs', async () => {
    for (const input of [pdf, root, path.join(root, '*.pdf')]) {
      await run(input, '--archive-mode', 'only')
      expect(await readFile(path.join(root, '.cache.json'), 'utf8')).toBe('{}')
      if (input === root) await writeFile(path.join(root, 'other.pdf'), comic())
    }
  })

  it('requires a fresh matching digest after a ctime-only change to a recovery copy', async () => {
    const hash = await fileDigest(pdf)
    async function synced() {
      throw new FileChangedError(pdf, ['ctimeMs'])
    }
    await checkRecoveryCopy(pdf, hash, synced)
    await expect(
      checkRecoveryCopy(pdf, hash, async () => {
        throw new FileChangedError(pdf, ['ctimeMs', 'ino'])
      })
    ).rejects.toThrow('ino')
    await writeFile(pdf, comic().replace('Hello', 'World'))
    await expect(checkRecoveryCopy(pdf, hash, synced)).rejects.toThrow('Staged copy changed')
  })

  it('uses platform path casing for reconciliation and transform lookups', async () => {
    const lower = { cbzPath: cbz, pdfSize: 0, pdfMtimeMs: 0, lastGeneratedMs: 0 }
    const upper = { ...lower, cbzPath: path.join(root, 'Issue.cbz') }
    const cache = { transforms: { pdf: { cbz: { version: 1, entries: { lower, upper } } } } }
    const metadata = {
      version: 1 as const,
      updatedAt: 'now',
      orders: { one: { orderId: 'one', bundleTitle: 'Issue', updatedAt: 'now', products: [] } },
    }
    async function preview(report = 'case.json') {
      const audit = path.join(root, report)
      const candidates = getPdfCbzEntries(cache).map(([cacheKey, entry]) => ({ cacheKey, entry }))
      await verifyLegacy(candidates, metadata, root, audit)
      return reconcileLegacy({
        library: root,
        cachePath: audit,
        checkCache: await guardFile(audit),
        candidates,
        metadata,
        cache,
        audit,
        apply: false,
      })
    }
    const duplicate = 'Ambiguous or mismatched audit records'
    if (process.platform === 'win32') {
      expect(findPdfCbzEntryByCbzPath(cache, upper.cbzPath)).toBe(lower)
      await expect(preview()).rejects.toThrow(duplicate)
    } else {
      expect(findPdfCbzEntryByCbzPath(cache, upper.cbzPath)).toBe(upper)
      expect(await preview()).toMatchObject({ held: 2 })
    }
    upper.cbzPath = root + '/nested/../issue.cbz'
    await expect(preview('normalized.json')).rejects.toThrow(duplicate)
  })

  describe('verification report replacement', () => {
    const metadata = { version: 1 as const, updatedAt: 'now', orders: {} }
    const locked = Object.assign(new Error('Report locked'), { code: 'EPERM' })
    let file: string

    beforeEach(async () => {
      file = path.join(root, 'report.json')
      await verifyLegacy([], metadata, root, file)
    })

    it.skipIf(process.platform !== 'win32')(
      'retries a temporary lock on the same checkpoint',
      async () => {
        const hook = spyOn(fs, 'rename').mockImplementationOnce(async () => {
          throw locked
        })
        try {
          await verifyLegacy([], metadata, root, file)
          expect(hook.mock.calls.length).toBeGreaterThan(1)
          expect(hook.mock.calls[1]).toEqual(hook.mock.calls[0])
        } finally {
          hook.mockRestore()
        }
      }
    )

    it.skipIf(process.platform !== 'win32')(
      'preserves a report changed during a retry',
      async () => {
        const hook = spyOn(fs, 'rename').mockImplementationOnce(async () => {
          await writeFile(file, 'another writer')
          throw locked
        })
        try {
          await expect(verifyLegacy([], metadata, root, file)).rejects.toBeInstanceOf(
            FileChangedError
          )
          expect(hook).toHaveBeenCalledTimes(1)
          expect(await readFile(file, 'utf8')).toBe('another writer')
        } finally {
          hook.mockRestore()
        }
      }
    )

    for (const code of ['EPERM', 'ENOSPC']) {
      it('keeps the previous report and cleans staging on persistent ' + code, async () => {
        const before = await readFile(file, 'utf8')
        const failure = Object.assign(new Error(code), { code })
        // Older Bun versions can reject eagerly with mockRejectedValue.
        const hook = spyOn(fs, 'rename').mockImplementation(async () => {
          throw failure
        })
        try {
          await expect(verifyLegacy([], metadata, root, file)).rejects.toBe(failure)
          expect(hook).toHaveBeenCalledTimes(
            process.platform === 'win32' && code === 'EPERM' ? 6 : 1
          )
          expect(await readFile(file, 'utf8')).toBe(before)
          const files = await readdir(root)
          expect(files.filter((name) => name.endsWith('.tmp'))).toEqual([])
        } finally {
          hook.mockRestore()
        }
      })
    }
  })

  it('resumes past missing files and recognizes native downloads by content, not name', async () => {
    const image = path.join(root, 'page.jpg')
    await writeFile(image, 'page')
    await createCbz(cbz, [image])
    const entry = { pdfMtimeMs: 0, pdfSize: 0, cbzPath: cbz, lastGeneratedMs: 0 }
    const candidates = [
      { cacheKey: 'missing', entry: { ...entry, cbzPath: path.join(root, 'missing.cbz') } },
      { cacheKey: 'native', entry },
    ]
    const download = {
      cacheKey: 'original',
      extension: 'cbz',
      platform: 'ebook',
      filename: 'original.cbz',
      md5: await fileDigest(cbz, 'md5'),
    }
    const metadata = {
      version: 1 as const,
      updatedAt: 'now',
      orders: {
        one: {
          orderId: 'one',
          bundleTitle: 'Bundle',
          updatedAt: 'now',
          products: [{ productTitle: 'Issue', downloads: [download] }],
        },
      },
    }
    const file = path.join(root, 'report.json')
    function scan() {
      return verifyLegacy(candidates, metadata, root, file, 1)
    }
    const first = await scan()
    expect(first.report.remaining).toBe(1)
    const result = await scan()
    expect(result.reused).toBe(1)
    expect(result.report.counts.native).toBe(1)
    expect(result.report.rows[1].cbz?.images).toBe(1)
    expect(await scan()).toMatchObject({ scanned: 0 })
    const cache = {
      transforms: {
        pdf: { cbz: { version: 1, entries: { missing: candidates[0].entry, native: entry } } },
      },
    }
    const cachePath = path.join(root, 'test-cache.json')
    await saveCache(root, cache, cachePath)
    const counts = await reconcileLegacy({
      library: root,
      cachePath,
      cache,
      checkCache: await guardFile(cachePath),
      candidates,
      metadata,
      audit: file,
      apply: true,
    })
    expect(counts).toMatchObject({ held: 1, native: 1 })
    expect(findPdfCbzEntryByCbzPath(await loadCache(root, cachePath), cbz)).toBeUndefined()
    const bytes = await readFile(cbz)
    const central = bytes.indexOf(Buffer.from('504b0102', 'hex'))
    expect(central).toBeGreaterThan(0)
    bytes[central + 16] ^= 1
    await writeFile(cbz, bytes)
    await expect(inspectCbzImageSet(cbz, true)).rejects.toThrow('integrity')
    const changed = await scan()
    expect(changed.report.counts.native).toBe(0)
    await writeFile(file, '{}')
    await expect(scan()).rejects.toThrow('different --report-path')
    expect(await readFile(file, 'utf8')).toBe('{}')
  })

  const poppler = it.skipIf(!Bun.which('pdfinfo') || !Bun.which('pdftoppm'))
  async function metadataFor(source: string) {
    const download = {
      cacheKey: 'one:' + path.basename(source),
      platform: 'ebook',
      filename: path.basename(source),
      extension: path.extname(source).slice(1),
      md5: await fileDigest(source, 'md5'),
    }
    await writeFile(
      path.join(root, '.metadata.json'),
      JSON.stringify({
        version: 1,
        orders: {
          one: {
            orderId: 'one',
            bundleTitle: 'Bundle',
            products: [{ productTitle: 'Issue', downloads: [download] }],
          },
        },
      })
    )
  }

  poppler(
    'reconciles legacy evidence without trusting hashes and protects native outputs even with overwrite',
    async () => {
      await run(pdf)
      const cache = await loadCache(root)
      const [[, entry]] = getPdfCbzEntries(cache)
      delete entry.pdfSha256
      delete entry.cbzSha256
      entry.conversionMode = 'extracted'
      await saveCache(root, cache)
      await metadataFor(pdf)
      const audit = path.join(root, 'audit.json')
      const verify = ['--library-path', root, '--verify-legacy', '--report-path', audit]
      const reconcile = ['--library-path', root, '--reconcile-legacy', audit]
      await run(...verify)
      await run(...reconcile)
      expect(await loadCache(root)).toEqual(cache)
      await run(...reconcile, '--apply')
      const legacy = findPdfCbzEntryByCbzPath(await loadCache(root), cbz)
      expect(legacy?.reconciliation?.kind).toBe('legacy-extracted')
      expect(legacy?.cbzSha256).toBeUndefined()
      await run(...reconcile, '--apply')
      const files = await readdir(root)
      expect(files.filter((f) => f.endsWith('.bak'))).toHaveLength(1)
      await metadataFor(cbz)
      await run(...reconcile, '--apply')
      expect(findPdfCbzEntryByCbzPath(await loadCache(root), cbz)?.reconciliation?.kind).toBe(
        'legacy-extracted'
      )
      await run(...verify)
      await run(...reconcile, '--apply')
      const updated = await loadCache(root)
      expect(getPdfCbzEntries(updated)[0][1].reconciliation?.kind).toBe('native')
      expect(findPdfCbzEntryByCbzPath(updated, cbz)).toBeUndefined()
      const original = await readFile(cbz)
      await writeFile(pdf, comic(true))
      await run(pdf, '--overwrite', '--force')
      expect(await readFile(cbz)).toEqual(original)
      expect(await loadCache(root)).toEqual(updated)
    },
    20_000
  )

  poppler(
    'imports only a matching staged render into a missing destination and leaves the PDF in place',
    async () => {
      await run(pdf)
      const cache = await loadCache(root)
      const [[, entry]] = getPdfCbzEntries(cache)
      const staged = path.join(root, 'staged.cbz')
      await rename(cbz, staged)
      const original = await readFile(staged)
      const manifest = path.join(root, 'results.json')
      const result = {
        ok: true,
        cbzPath: staged,
        sourceSha256: entry.pdfSha256,
        cbzSha256: entry.cbzSha256,
        pages: 1,
        images: 1,
        bytes: original.length,
      }
      await writeFile(manifest, JSON.stringify([result]))
      delete entry.pdfSha256
      delete entry.cbzSha256
      entry.transformStatus = 'failed'
      entry.lastError = 'old failure'
      await saveCache(root, cache)
      await metadataFor(pdf)
      const audit = path.join(root, 'audit.json')
      const verify = ['--library-path', root, '--verify-legacy', '--report-path', audit]
      const reconcile = [
        '--library-path',
        root,
        '--reconcile-legacy',
        audit,
        '--staged-results',
        manifest,
      ]
      await run(...verify)
      await run(...reconcile)
      expect(await Bun.file(cbz).exists()).toBe(false)
      await writeFile(staged, 'changed')
      await run(...reconcile, '--apply')
      expect(await Bun.file(cbz).exists()).toBe(false)
      await writeFile(staged, original)
      await writeFile(cbz, 'appeared')
      await run(...reconcile, '--apply')
      expect(await readFile(cbz, 'utf8')).toBe('appeared')
      expect(await loadCache(root)).toEqual(cache)
      await rm(cbz)
      const simulated = await loadCache(root)
      const candidates = getPdfCbzEntries(simulated).map(([cacheKey, entry]) => ({
        cacheKey,
        entry,
        pdf,
      }))
      await expect(
        reconcileLegacy({
          library: root,
          cachePath: path.join(root, '.cache.json'),
          cache: simulated,
          checkCache: async () => {
            if (await Bun.file(cbz).exists()) throw new Error('Concurrent cache write')
          },
          candidates,
          metadata: await loadMetadata(root),
          audit,
          recoveries: manifest,
          apply: true,
        })
      ).rejects.toThrow('Concurrent cache write')
      expect(await Bun.file(cbz).exists()).toBe(false)
      expect(await loadCache(root)).toEqual(cache)
      await run(...reconcile, '--apply')
      expect(await readFile(cbz)).toEqual(original)
      expect(await readFile(staged)).toEqual(original)
      expect(await readFile(pdf, 'utf8')).toBe(comic())
      const recovered = findPdfCbzEntryByCbzPath(await loadCache(root), cbz)
      expect(recovered?.reconciliation?.kind).toBe('staged-render')
      expect(recovered?.transformStatus).toBe('generated')
      expect(recovered?.cbzSha256).toBeUndefined()
      expect(recovered?.lastError).toBeUndefined()
    },
    20_000
  )
  poppler(
    'reports trusted, modified and legacy pairs without changing files or promoting hashes',
    async () => {
      await run(pdf)
      const file = path.join(root, 'report.json')
      async function scan() {
        await run('--library-path', root, '--verify-legacy', '--report-path', file)
        return JSON.parse(await readFile(file, 'utf8')).rows[0]
      }
      const cache = await loadCache(root)
      const [[, entry]] = getPdfCbzEntries(cache)
      expect(await scan()).toMatchObject({ classification: 'verified' })
      await writeFile(pdf, comic().replace('Hello', 'World'))
      expect(await scan()).toMatchObject({ classification: 'modified' })
      delete entry.pdfSha256
      delete entry.cbzSha256
      await saveCache(root, cache)
      const original = await readFile(cbz)
      expect(await scan()).toMatchObject({ classification: 'legacy' })
      expect(await loadCache(root)).toEqual(cache)
      expect(await readFile(cbz)).toEqual(original)
      expect(await readFile(pdf, 'utf8')).toBe(comic().replace('Hello', 'World'))
    },
    20_000
  )
  poppler(
    'renders full pages for a logo over text and uneven image distribution',
    async () => {
      for (const twoPages of [false, true]) {
        await writeFile(pdf, comic(twoPages))
        await run(pdf, '--overwrite')
        const [[key, entry]] = getPdfCbzEntries(await loadCache(root))
        expect(key).toBe('issue.pdf')
        expect(entry.conversionMode).toBe('rendered')
        expect(await utils.verifiedPair(pdf, cbz, entry)).toBe(true)
        const inspection = await inspectCbzImageSet(cbz)
        expect(inspection.imageCount).toBe(twoPages ? 2 : 1)
        // JPEG SOF0 contains the height and width of the rendered one-inch page.
        const bytes = await readFile(cbz)
        const frame = bytes.indexOf(Buffer.from([255, 192]))
        expect(frame).toBeGreaterThan(0)
        expect(bytes.readUInt16BE(frame + 5)).toBe(150)
        expect(bytes.readUInt16BE(frame + 7)).toBe(150)
      }
    },
    15_000
  )

  poppler(
    'never adopts native or corrupt CBZs in a selected output directory',
    async () => {
      const out = path.join(root, 'out')
      await mkdir(out)
      const target = path.join(out, 'issue.cbz')
      const image = path.join(root, 'page.png')
      await writeFile(image, 'native image')
      await createCbz(target, [image, image])
      for (const original of [await readFile(target), Buffer.from('broken')]) {
        await writeFile(target, original)
        await run(pdf, '--out', out)
        await run(pdf, '--out', out, '--repair', '--force')
        expect(getPdfCbzEntries(await loadCache(root))).toHaveLength(0)
        expect(await readFile(target)).toEqual(original)
        expect(await readFile(pdf, 'utf8')).toBe(comic())
      }
    },
    15_000
  )

  poppler(
    'keeps changed sources, unverified legacy entries and conflicting mirrors out of forced repair',
    async () => {
      await run(pdf)
      const original = await readFile(cbz)
      const cache = await loadCache(root)
      const [[, entry]] = getPdfCbzEntries(cache)
      entry.renderImageFormat = 'png'
      entry.archiveStatus = 'conflict'
      entry.archivePdfPath = path.join(root, 'mirror.pdf')
      await writeFile(entry.archivePdfPath, comic(true))
      await saveCache(root, cache)
      await run(pdf, '--repair', '--force')
      const repaired = await inspectCbzImageSet(cbz)
      expect(repaired.imageCount).toBe(1)
      const updated = getPdfCbzEntries(await loadCache(root))
      expect(updated[0][1].renderImageFormat).toBe('jpg')
      await writeFile(pdf, comic(true))
      await run(pdf)
      await run(pdf, '--repair', '--force')
      expect(getPdfCbzEntries(await loadCache(root))).toEqual(updated)
      const unchanged = await inspectCbzImageSet(cbz)
      expect(unchanged.imageCount).toBe(1)
      await writeFile(cbz, original)
      await writeFile(pdf, comic())
      delete entry.pdfSha256
      delete entry.cbzSha256
      await saveCache(root, cache)
      await run(pdf, '--repair', '--force')
      expect(getPdfCbzEntries(await loadCache(root))[0][1]).toEqual(entry)
      expect(await readFile(cbz)).toEqual(original)
    },
    20_000
  )

  poppler(
    'preserves colliding relative keys in a shared transform cache',
    async () => {
      const other = path.join(root, 'other')
      await mkdir(other)
      await writeFile(path.join(other, 'issue.pdf'), comic(true))
      const cache = path.join(root, 'shared.json')
      for (const input of [pdf, other, other]) await run(input, '--cache-path', cache)
      const entries = getPdfCbzEntries(await loadCache(root, cache))
      expect(entries).toHaveLength(2)
      expect(entries.map(([, entry]) => entry.pageCount).sort()).toEqual([1, 2])
    },
    15_000
  )
  poppler(
    'keeps uncertain local PDFs in place and never adopts an archive-only mirror',
    async () => {
      const library = path.join(root, 'Comics')
      const archiveRoot = path.join(root, 'Archive')
      const mirror = path.join(archiveRoot, 'Comics')
      const config = path.join(root, '.hbd', 'config.json')
      const metadataPath = path.join(root, 'metadata.json')
      const cachePath = path.join(root, 'cache.json')
      await mkdir(library)
      await mkdir(mirror, { recursive: true })
      await mkdir(path.dirname(config))
      await writeFile(
        config,
        JSON.stringify({
          version: 1,
          defaultLibrary: 'comics',
          cachePath,
          metadataPath,
          archiveRoot,
          libraries: { comics: { path: 'Comics', archiveFormats: ['pdf'] } },
        })
      )
      await writeFile(
        metadataPath,
        JSON.stringify({
          version: 1,
          updatedAt: 'now',
          orders: {
            a: {
              orderId: 'a',
              bundleTitle: 'bundle',
              products: [
                {
                  productTitle: 'Unrelated',
                  downloads: [{ filename: 'issue.pdf', cacheKey: 'key', fileSize: 5 }],
                },
              ],
            },
          },
        })
      )
      const local = path.join(library, 'issue.pdf')
      await writeFile(local, comic())
      await writeFile(path.join(mirror, 'independent.pdf'), comic())
      await writeFile(path.join(library, 'independent.cbz'), 'native')
      await run('--config', config, '--no-archive-local-products')
      const entries = getPdfCbzEntries(await loadCache(root, cachePath))
      expect(entries).toHaveLength(1)
      expect(entries[0][1]).toMatchObject({
        source: 'local',
        archiveStatus: 'kept',
        productTitle: 'issue',
      })
      await run('--config', config, '--archive-mode', 'only')
      expect(await readFile(local, 'utf8')).toBe(comic())
      expect(await readFile(path.join(library, 'independent.cbz'), 'utf8')).toBe('native')
      expect(getPdfCbzEntries(await loadCache(root, cachePath))).toHaveLength(1)
    },
    15_000
  )
})
