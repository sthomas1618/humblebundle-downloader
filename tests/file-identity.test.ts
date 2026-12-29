import { createHash } from 'node:crypto'
import { describe, expect, it } from 'bun:test'
import { withLibraryScenario } from './helpers/library-scenario'

const pdf = { name: 'story.pdf', body: 'publisher PDF' }
const native = { name: 'story.cbz', body: 'native CBZ' }
const output = 'Comics/Bundle/Story/story.cbz'
const ebook = 'Books/Bundle/Story/story.epub'
const pdfKey = 'first:story.pdf'
const nativeKey = 'first:story.cbz'

function orders(...files: (typeof pdf)[]) {
  return { first: { bundle: 'Bundle', products: [{ title: 'Story', files }] } }
}

const books = {
  libraries: { books: { path: 'Books', formatPriority: ['epub', 'pdf'] } },
  orders: orders(pdf),
  files: { [ebook]: 'different EPUB edition' },
  seedMetadata: true,
}

function comics(
  selected: typeof pdf,
  pdfSource = pdfKey,
  status: 'failed' | 'generated' = 'generated',
  cbzSha256?: string
) {
  return {
    orders: orders(selected),
    libraries: { comics: { path: 'Comics', formatPriority: ['cbz', 'pdf'] } },
    files: { [output]: 'local CBZ bytes' },
    seedMetadata: true,
    seedCache: (resolve: (relative: string) => string) => ({
      transforms: {
        pdf: {
          cbz: {
            version: 1,
            entries: {
              story: {
                cbzPath: resolve(output),
                cbzSha256,
                pdfKey: pdfSource,
                pdfSize: pdf.body.length,
                pdfMtimeMs: 1,
                lastGeneratedMs: 1,
                transformStatus: status,
              },
            },
          },
        },
      },
    }),
  }
}

describe('file identity across commands', () => {
  for (const [label, body, sizeErrors, hashErrors] of [
    ['unchanged', native.body, 0, 0],
    ['same size, changed bytes', 'NATIVE CBZ', 0, 1],
    ['truncated', 'native', 1, 1],
  ] as const) {
    it('checks native bytes after audit: ' + label, async () => {
      const { orders, libraries } = comics(native)
      await withLibraryScenario({ orders, libraries }, async (library) => {
        const download = await library.download()
        expect(download.after.cache[nativeKey]).toBeDefined()
        await library.write(output, body)
        const audit = await library.audit({ offlineAudit: true })
        expect(audit.result.matchedFiles).toBe(1)
        const doctor = await library.doctor({ hash: true })
        expect(doctor.result.deepCache?.selectedCandidates).toBe(1)
        expect(doctor.result.deepCache?.sizeMismatches).toHaveLength(sizeErrors)
        expect(doctor.result.deepCache?.hashMismatches).toHaveLength(hashErrors)
        expect(doctor.after.files[output]).toBe(audit.before.files[output])
      })
    })
  }

  it('accepts a preferred EPUB for PDF without renaming or replacing it', async () => {
    await withLibraryScenario(books, async (library) => {
      const audit = await library.audit({ offlineAudit: true })
      expect(audit.result.matchedFiles).toBe(1)
      const update = await library.download({ updateOnly: true })
      expect(update.result).toMatchObject({ locallySatisfied: 1, downloaded: 0, failed: 0 })
      const organize = await library.organize({ canonical: true, apply: true })
      expect(organize.result.actions.map((action) => action.status)).toEqual(['already-correct'])
      expect(organize.after.files[ebook]).toBe(audit.before.files[ebook])
      expect(organize.after.files['Books/Bundle/Story/story.pdf']).toBeUndefined()
    })
  })

  it('does not compare EPUB bytes against PDF validators', async () => {
    await withLibraryScenario(books, async (library) => {
      await library.audit({ offlineAudit: true })
      const doctor = await library.doctor({ hash: true })
      expect(doctor.result.deepCache).toMatchObject({
        selectedCandidates: 1,
        sizeMismatches: [],
        hashMismatches: [],
      })
    })
  })

  for (const selected of [native, pdf]) {
    it('protects generated CBZ bytes when selecting ' + selected.name, async () => {
      await withLibraryScenario(comics(selected), async (library) => {
        const download = await library.download()
        expect(download.result).toMatchObject({ locallySatisfied: 1, downloaded: 0, failed: 0 })
        expect(download.after.cache['first:' + selected.name]).toBeUndefined()
        const doctor = await library.doctor({ hash: true })
        expect(doctor.result.deepCache).toMatchObject({
          selectedCandidates: 1,
          sizeMismatches: [],
          hashMismatches: [],
          notDownloadedYet: [],
          localButUncached: [],
        })
        const organize = await library.organize({ canonical: true, apply: true })
        expect(organize.result.actions.map((action) => action.status)).toEqual(['already-correct'])
        expect(organize.after.files[output]).toBe(download.before.files[output])
        expect(organize.after.cache.transforms).toEqual(download.before.cache.transforms)
      })
    })
  }

  it('does not add a native CBZ cache association during audit of generated bytes', async () => {
    await withLibraryScenario(comics(native), async (library) => {
      const audit = await library.audit({ offlineAudit: true })
      expect(audit.result.matchedFiles).toBe(1)
      expect(audit.before.cache[nativeKey]).toBeUndefined()
      expect(audit.after.cache[nativeKey]).toBeUndefined()
    })
  })

  it('does not index converted bytes as a flat native edition on repeated audits', async () => {
    const fixture = comics(native)
    await withLibraryScenario(
      {
        ...fixture,
        libraries: { comics: { ...fixture.libraries.comics, layout: 'flat' } },
      },
      async (library) => {
        const initial = await library.audit()
        const repeat = await library.audit({ offlineAudit: true })
        for (const audit of [initial, repeat]) {
          expect(audit.result).toMatchObject({ matchedFiles: 1, cacheEntries: 0 })
          expect(Object.keys(audit.after.cache.flatIndex?.entries ?? {})).toEqual([])
          expect(audit.after.cache.transforms).toEqual(initial.before.cache.transforms)
        }
      }
    )
  })

  it('preserves the original source association for an unrelated same-stem conversion', async () => {
    await withLibraryScenario(comics(pdf, 'other:story.pdf'), async (library) => {
      const download = await library.download()
      expect(download.result).toMatchObject({ locallySatisfied: 1, downloaded: 0 })
      const organize = await library.organize({ canonical: true, apply: true })
      expect(organize.result.moved).toBe(0)
      expect(organize.after.files[output]).toBe(download.before.files[output])
      expect(organize.after.cache.transforms).toEqual(download.before.cache.transforms)
      expect(organize.after.files['Comics/Bundle/Story/story.pdf']).toBeUndefined()
    })
  })

  it('recognizes the previous output after a failed retry only while its digest matches', async () => {
    const digest = createHash('sha256').update('local CBZ bytes').digest('hex')
    await withLibraryScenario(comics(native, pdfKey, 'failed', digest), async (library) => {
      const previous = await library.doctor({ hash: true })
      expect(previous.result.deepCache).toMatchObject({
        selectedCandidates: 1,
        sizeMismatches: [],
        hashMismatches: [],
      })
      await library.write(output, 'replacement')
      const replaced = await library.doctor({ hash: true })
      expect(replaced.result.deepCache?.sizeMismatches).toHaveLength(1)
      expect(replaced.result.deepCache?.hashMismatches).toHaveLength(1)
    })
  })

  it('checks a later native file despite a failed conversion record at its path', async () => {
    await withLibraryScenario(
      { ...comics(native, pdfKey, 'failed'), files: {} },
      async (library) => {
        await library.write(output, 'NATIVE CBZ')
        const doctor = await library.doctor({ hash: true })
        expect(doctor.result.deepCache?.selectedCandidates).toBe(1)
        expect(doctor.result.deepCache?.hashMismatches).toHaveLength(1)
      }
    )
  })
})
