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

describe('legacy cleanup routing', () => {
  for (const [publisher, expected, folderOnly] of [
    ['Fictional Press', 'comics', false],
    ['Unrelated Press', 'books', false],
    ['Fictional Press', 'comics', true],
  ] as const) {
    it(`routes an ambiguous EPUB to ${expected} with comics history from ${publisher} (${folderOnly ? 'folder' : 'explicit'})`, async () => {
      const source = 'Books/REFERENCE/ambiguous.epub'
      const bundle = folderOnly
        ? 'Reference Bundle Fictional Press Origins'
        : 'Reference Bundle by Fictional Press'
      const destination = `${libraries[expected].path}/${bundle}/Ambiguous/ambiguous.epub`
      await withLibraryScenario(
        {
          libraries: {
            books: libraries.books,
            comics: libraries.comics,
            ...(folderOnly ? { extra: { path: 'Extra', layout: 'flat' as const } } : {}),
          },
          routes: ['books', 'comics'].map((library) => ({ library, extensions: ['epub'] })),
          orders: {
            history: {
              bundle: 'Humble Comics Bundle: Long Run by ' + publisher,
              products: [
                { title: 'Space Adventure Issue 1', files: [{ name: 'issue1.pdf', body: 'pdf' }] },
              ],
            },
            target: {
              bundle,
              products: [{ title: 'Ambiguous', files: [{ name: 'ambiguous.epub', body: 'epub' }] }],
            },
          },
          seedMetadata: true,
          files: {
            [source]: 'epub',
            ...(folderOnly ? { 'Extra/Fictional Press/Series/other.cbz': 'other' } : {}),
          },
        },
        async (library) => {
          const doctor = await library.doctor({ deep: true }, { purchaseKeys: ['target'] })
          expect(doctor.result.deepCache?.routing.libraryCounts).toEqual({ [expected]: 1 })
          const organize = await library.organize({ canonical: true })
          const preview = await library.cleanup({ legacyFolders: true })
          for (const plan of [organize, preview]) {
            expect(plan.result.actions).toContainEqual(
              expect.objectContaining({
                status: 'would-move',
                sourcePath: library.resolve(source),
                destinationPath: library.resolve(destination),
              })
            )
            expect(plan.after.files[source]).toBe(doctor.before.files[source])
            expect(plan.after.files[destination]).toBeUndefined()
          }
          const applied = await library.cleanup({ legacyFolders: true, apply: true })
          expect(applied.after.files[destination]).toBe(doctor.before.files[source])
          expect(applied.after.files[source]).toBeUndefined()
        }
      )
    })
  }
})

describe('local format satisfaction', () => {
  for (const alternate of ['epub', 'mobi']) {
    it('checks alias ambiguity after filtering an additional ' + alternate, async () => {
      await withLibraryScenario(
        {
          orders: orders('Bundle', 'pdf'),
          libraries: { books: libraries.books },
          files: {
            'Books/Bundle/Story/story.epub': 'first edition',
            ['Books/Bundle/Story/story_ebook.' + alternate]: 'second edition',
          },
        },
        async (library) => {
          const ambiguous = alternate === 'epub'
          const audit = await library.audit({ offlineAudit: true })
          expect(audit.result.matchedFiles).toBe(ambiguous ? 0 : 1)
          const doctor = await library.doctor({ deep: true })
          expect(doctor.result.deepCache?.notDownloadedYet).toHaveLength(ambiguous ? 1 : 0)
          const download = await library.download()
          expect(download.result.downloaded).toBe(ambiguous ? 1 : 0)
        }
      )
    })
  }

  it('prefers an exact PDF over an acceptable EPUB in the same directory', async () => {
    const pdf = 'Books/Bundle/Story/story.pdf'
    const epub = 'Books/Bundle/Story/story.epub'
    await withLibraryScenario(
      {
        orders: orders('Bundle', 'pdf'),
        libraries: { books: libraries.books },
        files: { [epub]: 'preferred local edition', [pdf]: 'bad' },
      },
      async (library) => {
        const audit = await library.audit({ offlineAudit: true })
        expect(audit.result.matchedFiles).toBe(1)
        const doctor = await library.doctor({ hash: true })
        expect(doctor.result.deepCache?.hashMismatches).toMatchObject([
          { localPath: library.resolve(pdf) },
        ])
        const organize = await library.organize({ canonical: true })
        expect(organize.result.actions.map((action) => action.sourcePath)).toEqual([
          library.resolve(pdf),
        ])
        const update = await library.download({ updateOnly: true })
        expect(update.result.downloaded).toBe(1)
        expect(update.after.files[pdf]).not.toBe(audit.before.files[pdf])
        expect(update.after.files[epub]).toBe(audit.before.files[epub])
      }
    )
  })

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
  for (const layout of ['flat', 'bundle'] as const) {
    it(`plans the same ${layout} primary and archive paths in doctor and download`, async () => {
      const bundle = 'Comics Bundle by IDW Publishing'
      const primary =
        layout === 'flat' ? 'Comics/IDW/Story/story.cbz' : `Comics/${bundle}/Story/story.cbz`
      const archive =
        layout === 'flat'
          ? 'Archive/Comics/IDW Publishing/Story/story.pdf'
          : `Archive/Comics/${bundle}/Story/story.pdf`
      await withLibraryScenario(
        {
          orders: orders(bundle, 'epub', 'pdf', 'cbz'),
          libraries: {
            ...libraries,
            comics: { ...libraries.comics, layout, archiveFormats: ['pdf', 'epub'] },
          },
          routes,
          archiveRoot: 'Archive',
          files: {
            'Comics/IDW/Other/other.cbz': 'unrelated',
            'Archive/Comics/IDW Publishing/Other/other.pdf': 'unrelated',
          },
        },
        async (library) => {
          const before = await library.doctor({ deep: true })
          expect(before.result.deepCache?.notDownloadedYet).toMatchObject([
            { cacheKey: 'first:story.cbz', expectedPath: library.resolve(primary) },
            { cacheKey: 'archive:first:story.pdf', expectedPath: library.resolve(archive) },
          ])
          const download = await library.download()
          expect(download.result).toMatchObject({ downloaded: 2, failed: 0 })
          expect(download.after.files[primary]).toBeDefined()
          expect(download.after.files[archive]).toBeDefined()
          const audit = await library.audit({ offlineAudit: true })
          expect(audit.result).toMatchObject({ selectedCandidates: 2, matchedFiles: 2 })
          expect(audit.after.cache['first:story.cbz']).toBeDefined()
          expect(audit.after.cache['archive:first:story.pdf']).toBeDefined()
          const after = await library.doctor({ hash: true })
          expect(after.result.deepCache).toMatchObject({
            selectedCandidates: 2,
            notDownloadedYet: [],
            cachedButMissing: [],
            wrongLibrary: [],
            hashMismatches: [],
          })
        }
      )
    })
  }

  it('does not count an archived EPUB as a missing PDF alternate', async () => {
    const epub = 'Archive/Books/Bundle/Story/story.epub'
    const pdf = 'Archive/Books/Bundle/Story/story.pdf'
    const key = 'archive:first:story.pdf'
    await withLibraryScenario(
      {
        orders: orders('Bundle', 'epub', 'pdf'),
        libraries: { books: { ...libraries.books, archiveFormats: ['pdf'] } },
        archiveRoot: 'Archive',
        files: { 'Books/Bundle/Story/story.epub': 'edition epub', [epub]: 'second EPUB' },
      },
      async (library) => {
        const audit = await library.audit({ offlineAudit: true })
        expect(audit.result).toMatchObject({ selectedCandidates: 2, matchedFiles: 1 })
        expect(audit.after.cache[key]).toBeUndefined()
        const doctor = await library.doctor({ deep: true })
        expect(doctor.result.deepCache?.notDownloadedYet).toMatchObject([{ cacheKey: key }])
        const download = await library.download()
        expect(download.result.downloaded).toBe(1)
        expect(download.after.files[pdf]).toBeDefined()
        expect(download.after.files[epub]).toBe(audit.before.files[epub])
        const repeat = await library.audit({ offlineAudit: true })
        expect(repeat.result.matchedFiles).toBe(2)
        expect(repeat.after.cache[key]).toBeDefined()
      }
    )
  })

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
