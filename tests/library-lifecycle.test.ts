import { mkdir, rm } from 'node:fs/promises'
import { describe, expect, it } from 'bun:test'
import { ZipFile } from 'yazl'
import { getPdfCbzEntries, findPdfCbzEntryByCbzPath } from '../src/download/cache'
import { withLibraryScenario } from './helpers/library-scenario'
import { comic, runPdf2Cbz } from './helpers/pdf'

const primary = { name: 'story.cbz', body: 'publisher edition' }
const source = { name: 'story.pdf', body: comic() }
const comics = { path: 'Comics', formatPriority: ['cbz', 'pdf'] }
const primaryPath = 'Comics/Bundle/Story/story.cbz'
const archivePath = 'Archive/Comics/Bundle/Story/story.pdf'
const primaryKey = 'first:story.cbz'
const archiveKey = 'archive:first:story.pdf'

function orders(...files: { name: string; body: string | Uint8Array }[]) {
  return { first: { bundle: 'Bundle', products: [{ title: 'Story', files }] } }
}

function transfers(requests: string[]) {
  return requests.filter((request) => request.startsWith('GET '))
}

async function nativeArchive() {
  const zip = new ZipFile()
  zip.addBuffer(Buffer.from('page'), '001.jpg')
  zip.end()
  const chunks: Buffer[] = []
  for await (const chunk of zip.outputStream) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks)
}

describe('cross-command library lifecycles', () => {
  it('does not redownload or change media after a full cache rebuild', async () => {
    await withLibraryScenario({ orders: orders(primary, source) }, async (library) => {
      const file = 'Library/Bundle/Story/story.cbz'
      const first = await library.download()
      expect(first.result.downloaded).toBe(1)
      const digest = first.after.files[file]
      expect(digest).toBeDefined()
      await rm(library.resolve('Library/.cache.json'))
      const audit = await library.audit()
      expect(audit.before.cache).toEqual({})
      expect(audit.after.cache[primaryKey]).toBeDefined()
      expect(audit.after.cache['first:story.pdf']).toBeUndefined()
      const repeat = await library.download()
      expect(repeat.result).toMatchObject({ downloaded: 0, failed: 0, locallySatisfied: 1 })
      expect(transfers(repeat.requests)).toEqual([])
      expect(repeat.after.files[file]).toBe(digest)
    })
  })

  it('retains both purchase links without duplication across repeated flat audits', async () => {
    const { first } = orders(primary)
    await withLibraryScenario(
      {
        orders: { first, second: { ...first, bundle: 'Other Bundle' } },
        libraries: { comics: { ...comics, layout: 'flat' } },
      },
      async (library) => {
        const download = await library.download()
        expect(transfers(download.requests)).toHaveLength(1)
        const local = await library.download()
        expect(transfers(local.requests)).toEqual([])
        const audit = await library.audit()
        const organized = await library.organize({ flat: true, apply: true })
        const repeat = await library.audit()
        expect(audit.result.matchedFiles).toBe(2)
        expect(repeat.result).toEqual(audit.result)
        expect(repeat.after.cache).toEqual(audit.after.cache)
        const entries = Object.values(repeat.after.cache.flatIndex?.entries ?? {})
        expect(entries).toHaveLength(1)
        const flatKey = entries[0].flatCacheKey
        for (const step of [download, local, audit, organized, repeat]) {
          const cache = step.after.cache
          expect(cache[flatKey]).toBeDefined()
          expect(cache[primaryKey]).toEqual(cache[flatKey])
          expect(cache['second:story.cbz']).toEqual(cache[flatKey])
          expect(cache.flatIndex?.entries[flatKey]).toEqual(entries[0])
        }
        expect(entries[0].bundleLocations.map((link) => link.cacheKey).sort()).toEqual([
          primaryKey,
          'second:story.cbz',
        ])
        for (const key of ['first', 'second']) {
          expect(repeat.after.metadata?.orders[key].products).toHaveLength(1)
          expect(repeat.after.metadata?.orders[key].products).toEqual(
            audit.after.metadata?.orders[key].products
          )
        }
        const file = 'Comics/humble/Story/story.cbz'
        expect(entries[0].canonicalPath).toBe(library.resolve(file))
        expect(repeat.after.files[file]).toBeDefined()
        expect(repeat.after.files[file]).toBe(download.after.files[file])
      }
    )
  })

  it('does not publish shared flat associations when a transfer fails', async () => {
    const { first } = orders(primary)
    await withLibraryScenario(
      {
        orders: { first, second: { ...first, bundle: 'Other Bundle' } },
        libraries: { comics: { ...comics, layout: 'flat' } },
      },
      async (library) => {
        const transfer = globalThis.fetch
        globalThis.fetch = Object.assign(async () => new Response('bad', { status: 404 }), {
          preconnect: transfer.preconnect,
        })
        try {
          const failed = await library.download()
          expect(failed.result).toMatchObject({ failed: 1, downloaded: 0 })
          expect(failed.after.cache).toEqual(failed.before.cache)
        } finally {
          globalThis.fetch = transfer
        }
        const retry = await library.download()
        expect(retry.result.downloaded).toBe(1)
        expect(retry.after.cache[primaryKey]).toBeDefined()
        expect(retry.after.cache['second:story.cbz']).toEqual(retry.after.cache[primaryKey])
      }
    )
  }, 15_000)

  it('finds a download after rerouting it and does not plan another move', async () => {
    await withLibraryScenario(
      {
        orders: orders(primary),
        libraries: { books: { path: 'Books' }, comics },
        routes: [{ library: 'comics', extensions: ['cbz'] }],
      },
      async (library) => {
        const download = await library.download()
        const digest = download.after.files[primaryPath]
        expect(digest).toBeDefined()
        await library.write(
          '.hbd/config.json',
          JSON.stringify({
            version: 1,
            defaultLibrary: 'books',
            libraries: { books: { path: 'Books' }, comics },
            routes: [{ library: 'books', extensions: ['cbz'] }],
          })
        )
        const moved = await library.organize({ apply: true })
        expect(moved.result.moved).toBe(1)
        expect(moved.after.files[primaryPath]).toBeUndefined()
        const destination = 'Books/Bundle/Story/story.cbz'
        expect(moved.after.files[destination]).toBe(digest)
        const audit = await library.audit()
        expect(audit.result.matchedFiles).toBe(1)
        expect(audit.after.cache[primaryKey]).toBeDefined()
        const repeated = await library.organize({ apply: true })
        expect(repeated.result.moved).toBe(0)
        expect(repeated.after.files[destination]).toBe(digest)
      }
    )
  })

  it('cleans up empty directories after organization without losing the routed file or cache link', async () => {
    const old = 'Books/Bundle/Story/story.cbz'
    await withLibraryScenario(
      {
        orders: orders(primary),
        libraries: { books: { path: 'Books' }, comics },
        routes: [{ library: 'comics', extensions: ['cbz'] }],
        files: { [old]: primary.body },
        seedMetadata: true,
        seedCache: () => ({ [primaryKey]: { urlLastModified: 'Mon, 01 Jan 2024 00:00:00 GMT' } }),
      },
      async (library) => {
        await mkdir(library.resolve('Books/Empty'))
        const moved = await library.organize({ apply: true })
        expect(moved.result.moved).toBe(1)
        expect(moved.after.files[old]).toBeUndefined()
        const cleanup = await library.cleanup({ apply: true })
        expect(cleanup.after.directories).not.toContain('Books/Empty')
        expect(cleanup.after.directories).toContain('Books')
        const doctor = await library.doctor({ hash: true })
        expect(doctor.result.deepCache).toMatchObject({
          selectedCandidates: 1,
          cachedButMissing: [],
          wrongLibrary: [],
          hashMismatches: [],
          sizeMismatches: [],
          localButUncached: [],
        })
        expect(doctor.after.files[primaryPath]).toBe(moved.before.files[old])
        expect(doctor.after.cache[primaryKey]).toBeDefined()
      }
    )
  })

  it('keeps archive identity separate and only restores the missing alternate', async () => {
    await withLibraryScenario(
      {
        orders: orders(primary, source),
        libraries: { comics: { ...comics, archiveFormats: ['pdf'] } },
        archiveRoot: 'Archive',
      },
      async (library) => {
        const first = await library.download()
        expect(first.result.downloaded).toBe(2)
        const audit = await library.audit()
        expect(audit.result.matchedFiles).toBe(2)
        expect(audit.after.cache[archiveKey]).toBeDefined()
        expect(audit.after.cache['first:story.pdf']).toBeUndefined()
        const repeat = await library.download()
        expect(transfers(repeat.requests)).toEqual([])
        await rm(library.resolve(archivePath))
        const missing = await library.audit()
        expect(missing.after.cache[archiveKey]).toBeUndefined()
        expect(missing.after.cache[primaryKey]).toBeDefined()
        const restored = await library.download()
        expect(transfers(restored.requests)).toEqual([
          'GET https://catalog.invalid/first/0/1/story.pdf',
        ])
        expect(restored.after.files[primaryPath]).toBe(first.after.files[primaryPath])
        expect(restored.after.files[archivePath]).toBe(first.after.files[archivePath])
        expect(restored.after.cache[archiveKey]).toBeDefined()
      }
    )
  })

  it('preserves a tracked conversion when a native download shares its filename', async () => {
    await withLibraryScenario(
      {
        orders: orders(primary, source),
        libraries: { comics },
        files: { [primaryPath]: 'existing conversion' },
        seedCache: (resolve) => ({
          transforms: {
            pdf: {
              cbz: {
                version: 1,
                entries: {
                  story: {
                    cbzPath: resolve(primaryPath),
                    pdfKey: 'first:story.pdf',
                    pdfSize: Buffer.byteLength(source.body),
                    pdfMtimeMs: 1,
                    lastGeneratedMs: 1,
                    transformStatus: 'generated',
                    conversionMode: 'extracted',
                  },
                },
              },
            },
          },
        }),
      },
      async (library) => {
        const audit = await library.audit()
        expect(audit.result.selectedCandidates).toBe(1)
        expect(audit.after.cache[primaryKey]).toBeUndefined()
        expect(audit.requests.some((request) => request.startsWith('HEAD '))).toBe(false)
        const update = await library.download({ updateOnly: true })
        expect(update.result).toMatchObject({ locallySatisfied: 1, failed: 0 })
        expect(transfers(update.requests)).toEqual([])
        expect(update.after.cache.transforms).toEqual(audit.before.cache.transforms)
        expect(update.after.files[primaryPath]).toBe(audit.before.files[primaryPath])
      }
    )
  })

  it.skipIf(!Bun.which('pdfinfo') || !Bun.which('pdftoppm'))(
    'preserves a rendered CBZ and archived PDF through audit and update',
    async () => {
      await withLibraryScenario(
        { orders: orders(source), libraries: { comics }, archiveRoot: 'Archive' },
        async (library) => {
          const download = await library.download()
          const conversion = await library.step(() =>
            runPdf2Cbz('--config', library.resolve('.hbd/config.json'))
          )
          const entries = getPdfCbzEntries(conversion.after.cache)
          expect(entries).toHaveLength(1)
          const entry = entries[0][1]
          expect(entry).toMatchObject({
            transformStatus: 'generated',
            conversionMode: 'rendered',
            archiveStatus: 'moved',
          })
          const pdfHash = download.after.files['Comics/Bundle/Story/story.pdf']
          const cbzHash = conversion.after.files[primaryPath]
          expect(pdfHash).toBeDefined()
          expect(cbzHash).toBeDefined()
          expect(entry.pdfSha256).toBe(pdfHash)
          expect(entry.cbzSha256).toBe(cbzHash)
          const audit = await library.audit()
          expect(audit.result.matchedFiles).toBe(1)
          expect(getPdfCbzEntries(audit.after.cache)).toEqual(entries)
          const update = await library.download({ updateOnly: true })
          expect(transfers(update.requests)).toEqual([])
          expect(update.result).toMatchObject({ locallySatisfied: 1, failed: 0 })
          expect(update.after.files[primaryPath]).toBe(cbzHash)
          expect(update.after.files[archivePath]).toBe(pdfHash)
          expect(update.after.files['Comics/Bundle/Story/story.pdf']).toBeUndefined()
          expect(getPdfCbzEntries(update.after.cache)).toEqual(entries)
        }
      )
    },
    15_000
  )

  it.skipIf(!Bun.which('pdfinfo'))(
    'keeps a reconciled native CBZ subject to doctor hash checks after audit',
    async () => {
      const body = await nativeArchive()
      const pdf = 'Comics/Bundle/Story/story.pdf'
      await withLibraryScenario(
        {
          orders: orders({ ...primary, body }, source),
          libraries: { comics },
          files: { [primaryPath]: body, [pdf]: source.body },
          seedMetadata: true,
          seedCache: (resolve) => ({
            transforms: {
              pdf: {
                cbz: {
                  version: 1,
                  entries: {
                    legacy: {
                      transformStatus: 'generated',
                      conversionMode: 'extracted',
                      lastGeneratedMs: 1,
                      pdfMtimeMs: 1,
                      pdfSize: Buffer.byteLength(source.body),
                      pdfOriginalPath: resolve(pdf),
                      cbzPath: resolve(primaryPath),
                    },
                  },
                },
              },
            },
          }),
        },
        async (library) => {
          const config = library.resolve('.hbd/config.json')
          const report = library.resolve('verification.json')
          await library.step(() =>
            runPdf2Cbz('--config', config, '--verify-legacy', '--report-path', report)
          )
          const applied = await library.step(() =>
            runPdf2Cbz('--config', config, '--reconcile-legacy', report, '--apply')
          )
          const entries = getPdfCbzEntries(applied.after.cache)
          expect(entries[0][1].reconciliation?.kind).toBe('native')
          const audit = await library.audit()
          expect(getPdfCbzEntries(audit.after.cache)).toEqual(entries)
          expect(
            findPdfCbzEntryByCbzPath(audit.after.cache, library.resolve(primaryPath))
          ).toBeUndefined()
          const clean = await library.doctor({ hash: true })
          expect(clean.result.deepCache).toMatchObject({
            selectedCandidates: 1,
            hashMismatches: [],
            sizeMismatches: [],
          })
          const altered = Buffer.from(body)
          altered[0] ^= 1
          await library.write(primaryPath, altered)
          const changed = await library.doctor({ hash: true })
          expect(changed.result.deepCache).toMatchObject({
            sizeMismatches: [],
            hashMismatches: [{ cacheKey: primaryKey }],
          })
        }
      )
    },
    15_000
  )
})
