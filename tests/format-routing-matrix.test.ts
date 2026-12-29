import { describe, expect, it } from 'bun:test'
import { withLibraryScenario, type LibraryScenario } from './helpers/library-scenario'

const libraries = {
  books: { path: 'Books', formatPriority: ['epub', 'pdf', 'mobi'] },
  comics: { path: 'Comics', formatPriority: ['cbz', 'pdf', 'epub'] },
  manga: { path: 'Manga', formatPriority: ['cbz', 'pdf', 'epub'] },
}
const routes = [
  { library: 'manga', bundleTitlePatterns: ['Manga Bundle'] },
  { library: 'comics', bundleTitlePatterns: ['Comics Bundle'] },
]

function orders(bundle: string, ...formats: string[]) {
  const files = formats.map((extension) => ({
    name: 'story.' + extension,
    body: 'edition ' + extension,
  }))
  return { first: { bundle, products: [{ title: 'Story', files }] } }
}

describe('format selection across routed commands', () => {
  for (const { bundle, destination, formats, filters, expected } of [
    { bundle: 'Book Bundle', destination: 'books', formats: ['pdf', 'epub'], expected: 'epub' },
    {
      bundle: 'Comics Bundle',
      destination: 'comics',
      formats: ['epub', 'pdf', 'cbz'],
      expected: 'cbz',
    },
    { bundle: 'Manga Bundle', destination: 'manga', formats: ['pdf', 'cbz'], expected: 'cbz' },
    { bundle: 'Manga Bundle', destination: 'manga', formats: ['epub', 'pdf'], expected: 'pdf' },
    {
      bundle: 'Comics Bundle',
      destination: 'comics',
      formats: ['cbz', 'epub', 'pdf'],
      filters: { extInclude: ['pdf'] },
      expected: 'pdf',
    },
    {
      bundle: 'Book Bundle',
      destination: 'books',
      formats: ['epub', 'pdf'],
      filters: { extExclude: ['epub'] },
      expected: 'pdf',
    },
    {
      bundle: 'Comics Bundle',
      destination: 'comics',
      formats: ['cbz', 'pdf'],
      filters: { formatPriority: ['pdf', 'cbz'] },
      expected: 'pdf',
    },
  ] satisfies Array<{
    bundle: string
    destination: keyof typeof libraries
    formats: string[]
    expected: string
    filters?: Parameters<LibraryScenario['download']>[0]
  }>) {
    it(`${bundle}: selects ${expected} from ${formats.join(', ')} with ${JSON.stringify(filters ?? {})}`, async () => {
      await withLibraryScenario(
        { libraries, routes, orders: orders(bundle, ...formats) },
        async (library) => {
          const download = await library.download(filters)
          const file = `${libraries[destination].path}/${bundle}/Story/story.${expected}`
          expect(download.result).toMatchObject({ downloaded: 1, failed: 0 })
          expect(download.after.files[file]).toBeDefined()
          expect(download.after.cache['first:story.' + expected]).toBeDefined()
          const audit = await library.audit({ ...filters, offlineAudit: true })
          expect(audit.result).toMatchObject({ selectedCandidates: 1, matchedFiles: 1 })
          const doctor = await library.doctor({ deep: true }, filters)
          expect(doctor.result.deepCache).toMatchObject({
            selectedCandidates: 1,
            routing: { libraryCounts: { [destination]: 1 } },
            wrongLibrary: [],
            notDownloadedYet: [],
            cachedButMissing: [],
          })
          const organize = await library.organize({ canonical: true, apply: true }, filters)
          expect(organize.result.moved).toBe(0)
          expect(organize.after.files[file]).toBe(download.after.files[file])
        }
      )
    })
  }
})

describe('local format satisfaction', () => {
  for (const [rank, extension, accepted] of [
    ['exact', 'pdf', true],
    ['higher', 'epub', true],
    ['lower', 'mobi', false],
    ['unranked', 'cbz', false],
  ] as const) {
    const fixture = {
      libraries: { books: libraries.books },
      orders: orders('Adventure Bundle', 'pdf'),
      seedMetadata: true,
    }
    const name = 'story.' + extension
    const canonical = 'Books/Adventure Bundle/Story/' + name
    it(`${rank} local ${extension} against PDF: audit and download`, async () => {
      await withLibraryScenario(
        { ...fixture, files: { [canonical]: 'edition ' + extension } },
        async (library) => {
          const audit = await library.audit({ offlineAudit: true })
          expect(audit.result.matchedFiles).toBe(Number(accepted))
          const download = await library.download()
          expect(download.result).toMatchObject({
            locallySatisfied: Number(accepted),
            downloaded: Number(!accepted),
            failed: 0,
          })
          expect(download.after.files[canonical]).toBe(audit.before.files[canonical])
        }
      )
    })
    it(`${rank} local ${extension} against PDF: legacy cleanup`, async () => {
      const legacy = 'Books/ADVENTURE/' + name
      await withLibraryScenario(
        { ...fixture, files: { [legacy]: 'edition ' + extension } },
        async (library) => {
          const cleanup = await library.cleanup({ legacyFolders: true, apply: true })
          if (!accepted)
            expect(cleanup.result.actions).toContainEqual(
              expect.objectContaining({ kind: 'legacy-directory', status: 'review' })
            )
          expect(cleanup.after.files[accepted ? canonical : legacy]).toBe(
            cleanup.before.files[legacy]
          )
          expect(cleanup.after.files[accepted ? legacy : canonical]).toBeUndefined()
        }
      )
    })
  }

  for (const named of [true, false]) {
    it(`applies the legacy EPUB-for-PDF exception only without named libraries (named: ${named})`, async () => {
      const file = (named ? 'Books' : 'Library') + '/Bundle/Story/story.epub'
      const filters = { formatPriority: ['pdf', 'epub'] }
      await withLibraryScenario(
        {
          libraries: named ? { books: libraries.books } : undefined,
          orders: orders('Bundle', 'pdf'),
          files: { [file]: 'a different edition' },
          seedMetadata: true,
        },
        async (library) => {
          const audit = await library.audit({ ...filters, offlineAudit: true })
          expect(audit.result.matchedFiles).toBe(named ? 0 : 1)
          const download = await library.download(filters)
          expect(download.result).toMatchObject({
            downloaded: named ? 1 : 0,
            locallySatisfied: named ? 0 : 1,
          })
          expect(download.after.files[file]).toBe(audit.before.files[file])
        }
      )
    })
  }
})

describe('archive selection', () => {
  it('skips the primary extension and archives the next available choice', async () => {
    await withLibraryScenario(
      {
        orders: orders('Bundle', 'pdf', 'epub', 'mobi'),
        libraries: { books: { ...libraries.books, archiveFormats: ['epub', 'mobi', 'pdf'] } },
        archiveRoot: 'Archive',
      },
      async (library) => {
        const download = await library.download()
        expect(download.after.files['Books/Bundle/Story/story.epub']).toBeDefined()
        expect(download.after.files['Archive/Books/Bundle/Story/story.mobi']).toBeDefined()
        expect(download.after.cache['archive:first:story.mobi']).toBeDefined()
        expect(download.requests.filter((r) => r.startsWith('GET '))).toHaveLength(2)
        await library.audit({ offlineAudit: true })
        const repeat = await library.download()
        expect(repeat.requests.filter((r) => r.startsWith('GET '))).toEqual([])
      }
    )
  })
})
