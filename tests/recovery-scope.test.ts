import { createHash } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { describe, expect, it } from 'bun:test'
import { ZipFile } from 'yazl'
import { getPdfCbzEntries, type PdfCbzCacheEntry } from '../src/download/cache'
import { withLibraryScenario } from './helpers/library-scenario'
import { comic, runPdf2Cbz } from './helpers/pdf'

const comics = { path: 'Comics', formatPriority: ['cbz', 'pdf'] }
const story = { title: 'Story', files: [{ name: 'story.cbz', body: 'native' }] }
const order = { bundle: 'Bundle', products: [story] }

function output(kind: string) {
  return `Comics/Bundle/${kind}/${kind}.cbz`
}

function archive(kind: string) {
  return `Archive/Comics/Bundle/${kind}/${kind}.pdf`
}

describe('recovery and selection scope', () => {
  it('restores a shared flat file after auditing only one purchase', async () => {
    const file = 'Comics/humble/Story/story.cbz'
    await withLibraryScenario(
      {
        orders: { first: order, second: { ...order, bundle: 'Other Bundle' } },
        libraries: { comics: { ...comics, layout: 'flat' } },
      },
      async (library) => {
        const initial = await library.download()
        expect(initial.after.files[file]).toBeDefined()
        await rm(library.resolve(file))
        const filters = { purchaseKeys: ['first'] }
        const audit = await library.audit({ ...filters, offlineAudit: true })
        expect(audit.result.matchedFiles).toBe(0)
        expect(audit.after.cache['first:story.cbz']).toBeUndefined()
        expect(audit.after.cache['second:story.cbz']).toEqual(
          initial.after.cache['second:story.cbz']
        )
        const links = Object.values(audit.after.cache.flatIndex?.entries ?? {})
        expect(links).toHaveLength(1)
        expect(links[0].bundleLocations.map((link) => link.orderId)).toEqual(['second'])
        const restored = await library.download(filters)
        expect(restored.result).toMatchObject({ downloaded: 1, failed: 0 })
        expect(restored.after.files[file]).toBe(initial.after.files[file])
        const entries = Object.values(restored.after.cache.flatIndex?.entries ?? {})
        expect(entries).toHaveLength(1)
        expect(entries[0].bundleLocations.map((link) => link.orderId).sort()).toEqual([
          'first',
          'second',
        ])
        const check = await library.audit({ offlineAudit: true })
        expect(check.result.matchedFiles).toBe(2)
      }
    )
  })

  it('a PDF-filtered audit and update accept the preferred EPUB without creating a PDF', async () => {
    const files = [
      { name: 'story.epub', body: 'preferred' },
      { name: 'story.pdf', body: 'alternate' },
    ]
    const filters = { extInclude: ['pdf'] }
    const epub = 'Books/Bundle/Story/story.epub'
    const pdfPath = 'Books/Bundle/Story/story.pdf'
    await withLibraryScenario(
      {
        orders: { first: { bundle: 'Bundle', products: [{ title: 'Story', files }] } },
        libraries: { books: { path: 'Books', formatPriority: ['epub', 'pdf'] } },
      },
      async (library) => {
        const initial = await library.download()
        expect(initial.after.cache['first:story.epub']).toBeDefined()
        const audit = await library.audit({ ...filters, offlineAudit: true })
        expect(audit.result).toMatchObject({ selectedCandidates: 1, matchedFiles: 1 })
        expect(audit.after.cache['first:story.epub']).toEqual(
          initial.after.cache['first:story.epub']
        )
        expect(audit.after.files[pdfPath]).toBeUndefined()
        expect(audit.after.files[epub]).toBe(initial.after.files[epub])
        const update = await library.download({ ...filters, updateOnly: true })
        expect(update.result).toMatchObject({ locallySatisfied: 1, downloaded: 0, failed: 0 })
        expect(update.after.files[epub]).toBe(initial.after.files[epub])
        expect(update.after.files[pdfPath]).toBeUndefined()
      }
    )
  })

  it('updates leave an out-of-library PDF in place until organize moves it', async () => {
    const source = 'Comics/Bundle/Story/story.pdf'
    const target = 'Books/Bundle/Story/story.pdf'
    await withLibraryScenario(
      {
        orders: {
          first: {
            bundle: 'Bundle',
            products: [{ title: 'Story', files: [{ name: 'story.pdf', body: 'remote' }] }],
          },
        },
        libraries: { books: { path: 'Books' }, comics },
        routes: [{ library: 'books', extensions: ['pdf'] }],
        files: { [source]: 'local edition' },
      },
      async (library) => {
        const audit = await library.audit({ offlineAudit: true })
        expect(audit.result.matchedFiles).toBe(1)
        const doctor = await library.doctor({ deep: true })
        expect(doctor.result.deepCache?.wrongLibrary).toMatchObject([
          { localPath: library.resolve(source), expectedLibrary: 'books' },
        ])
        const update = await library.download({ updateOnly: true })
        expect(update.requests.filter((request) => request.startsWith('GET '))).toEqual([])
        expect(update.after.files[source]).toBe(audit.before.files[source])
        expect(update.after.files[target]).toBeUndefined()
        const preview = await library.organize()
        expect(preview.result.actions.map((action) => action.status)).toEqual(['would-move'])
        expect(preview.after.files[source]).toBe(audit.before.files[source])
        const moved = await library.organize({ apply: true })
        expect(moved.after.files[target]).toBe(audit.before.files[source])
        expect(moved.after.files[source]).toBeUndefined()
        const repeat = await library.doctor({ deep: true })
        expect(repeat.result.deepCache?.wrongLibrary).toEqual([])
      }
    )
  })

  it.skipIf(!Bun.which('pdfinfo') || !Bun.which('pdftoppm'))(
    'only repairs a trusted render among identical one-page CBZs with two-page archived sources',
    async () => {
      const pdf = comic(true)
      const zip = new ZipFile()
      zip.addBuffer(Buffer.from('page'), '001.jpg')
      zip.end()
      const chunks: Buffer[] = []
      for await (const chunk of zip.outputStream) chunks.push(Buffer.from(chunk))
      const cbz = Buffer.concat(chunks)
      const pdfSha256 = createHash('sha256').update(pdf).digest('hex')
      const cbzSha256 = createHash('sha256').update(cbz).digest('hex')
      const kinds = ['native', 'legacy-extracted', 'staged-render', 'trusted'] as const
      const products = kinds.map((kind) => ({
        title: kind,
        files: [{ name: kind + '.cbz', body: cbz }],
      }))
      await withLibraryScenario(
        {
          orders: { first: { bundle: 'Bundle', products } },
          libraries: { comics },
          archiveRoot: 'Archive',
          files: Object.fromEntries(
            kinds.flatMap((kind) => [
              [output(kind), cbz],
              [archive(kind), pdf],
            ])
          ),
          seedCache: (resolve) => {
            const entries: Record<string, PdfCbzCacheEntry> = {}
            for (const kind of kinds) {
              entries[kind] = {
                transformStatus: 'generated',
                conversionMode: kind === 'legacy-extracted' ? 'extracted' : 'rendered',
                pdfOriginalPath: resolve(`Comics/Bundle/${kind}/${kind}.pdf`),
                archivePdfPath: resolve(archive(kind)),
                archiveStatus: 'moved',
                pdfMtimeMs: 1,
                pdfSize: Buffer.byteLength(pdf),
                lastGeneratedMs: 1,
                cbzPath: resolve(output(kind)),
                ...(kind === 'trusted'
                  ? { pdfSha256, cbzSha256 }
                  : {
                      reconciliation: {
                        kind,
                        observedPdfSha256: pdfSha256,
                        observedCbzSha256: cbzSha256,
                      },
                    }),
              }
            }
            // An older record with valid hashes must not override native protection at the same path.
            entries.stale = { ...entries.native, reconciliation: undefined, pdfSha256, cbzSha256 }
            return { transforms: { pdf: { cbz: { version: 1, entries } } } }
          },
        },
        async (library) => {
          const audit = await library.audit({ offlineAudit: true })
          expect(audit.result.matchedFiles).toBe(4)
          expect(audit.after.cache['first:native.cbz']).toBeDefined()
          function repair(...flags: string[]) {
            return library.step(() =>
              runPdf2Cbz('--config', library.resolve('.hbd/config.json'), '--repair', ...flags)
            )
          }
          const preview = await repair('--dry-run')
          expect(preview.after.cache).toEqual(audit.after.cache)
          const applied = await repair()
          const before = Object.fromEntries(getPdfCbzEntries(audit.after.cache))
          const after = Object.fromEntries(getPdfCbzEntries(applied.after.cache))
          const repairedHash = applied.after.files[output('trusted')]
          expect(repairedHash).toBeDefined()
          expect(after.trusted).toMatchObject({
            pageCount: 2,
            imageCount: 2,
            cbzSha256: repairedHash,
          })
          expect(repairedHash).not.toBe(cbzSha256)
          expect(after.stale).toEqual(before.stale)
          const repeat = await repair()
          expect(repeat.after.cache.transforms).toEqual(applied.after.cache.transforms)
          const update = await library.download({ updateOnly: true })
          expect(update.result.failed).toBe(0)
          for (const kind of kinds) {
            expect(preview.after.files[output(kind)]).toBe(cbzSha256)
            expect(update.after.files[archive(kind)]).toBe(pdfSha256)
            expect(update.after.files[output(kind)]).toBe(
              kind === 'trusted' ? repairedHash : cbzSha256
            )
            if (kind !== 'trusted') expect(after[kind]).toEqual(before[kind])
            if (kind !== 'native')
              expect(update.after.cache['first:' + kind + '.cbz']).toBeUndefined()
          }
        }
      )
    },
    15_000
  )
})
