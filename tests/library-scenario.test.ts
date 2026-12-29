import { existsSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { describe, expect, it } from 'bun:test'
import { withLibraryScenario } from './helpers/library-scenario'

const orders = {
  first: {
    bundle: 'Bundle',
    products: [
      {
        title: 'Story',
        files: [
          { name: 'story.cbz', body: new Uint8Array([0, 128, 255]) },
          { name: 'story.pdf', body: 'Source' },
        ],
      },
    ],
  },
}

describe('library scenario harness', () => {
  it('keeps different payloads for same-named files in separate orders', async () => {
    const second = {
      bundle: 'Other Bundle',
      products: [{ title: 'Other Story', files: [{ name: 'story.cbz', body: 'Second edition' }] }],
    }
    await withLibraryScenario({ orders: { ...orders, second } }, async (library) => {
      const download = await library.download({ purchaseKeys: ['second'] })
      expect(download.requests).toEqual([
        'order second',
        'GET https://catalog.invalid/second/0/0/story.cbz',
      ])
      expect(
        await readFile(library.resolve('Library/Other Bundle/Other Story/story.cbz'), 'utf8')
      ).toBe('Second edition')
      const audit = await library.audit({ offlineAudit: true })
      const catalog = audit.after.metadata?.orders
      const firstFile = catalog?.first.products[0].downloads[0]
      const secondFile = catalog?.second.products[0].downloads[0]
      expect(firstFile?.filename).toBe('story.cbz')
      expect(secondFile?.filename).toBe('story.cbz')
      expect(firstFile?.md5).not.toBe(secondFile?.md5)
    })
  })

  it('captures separate requests and disk snapshots across actual commands', async () => {
    await withLibraryScenario({ orders }, async (library) => {
      const download = await library.download()
      expect(download.result).toMatchObject({ downloaded: 1, failed: 0 })
      expect(download.requests).toEqual([
        'library',
        'order first',
        'GET https://catalog.invalid/first/0/0/story.cbz',
      ])
      const file = 'Library/Bundle/Story/story.cbz'
      expect(await readFile(library.resolve(file))).toEqual(Buffer.from([0, 128, 255]))
      expect(download.before.files[file]).toBeUndefined()
      expect(download.after.cache['first:story.cbz']).toBeDefined()
      expect(download.before.metadata).toBeUndefined()
      expect(download.after.metadata?.orders.first.products[0].downloads).toHaveLength(2)
      const audit = await library.audit({ purchaseKeys: ['first'] })
      expect(audit.before).toEqual(download.after)
      expect(audit.requests).toEqual([
        'order first',
        'HEAD https://catalog.invalid/first/0/0/story.cbz',
      ])
      expect(audit.result.matchedFiles).toBe(1)
      const doctor = await library.doctor({ hash: true })
      expect(doctor.result.deepCache).toMatchObject({ selectedCandidates: 1, hashMismatches: [] })
      expect(doctor.after.files['Library/.doctor-report.json']).toBeDefined()
      expect(doctor.after.cache).toEqual(doctor.before.cache)
      expect(doctor.after.files[file]).toBe(doctor.before.files[file])
      await library.write(file, 'replacement')
      const changed = await library.snapshot()
      expect(changed.files[file]).not.toBe(download.after.files[file])
    })
  })

  it('uses configured archive paths and keeps overrides scoped to one step', async () => {
    await withLibraryScenario(
      {
        orders,
        archiveRoot: 'Archive',
        libraries: {
          comics: { path: 'Comics', formatPriority: ['cbz', 'pdf'], archiveFormats: ['pdf'] },
          books: { path: 'Books', formatPriority: ['epub', 'pdf'] },
        },
      },
      async (library) => {
        const download = await library.download()
        expect(download.result.downloaded).toBe(2)
        expect(download.after.files['Archive/Comics/Bundle/Story/story.pdf']).toBeDefined()
        const filtered = await library.audit({ extInclude: ['cbz'], offlineAudit: true })
        expect(filtered.requests).toEqual(['library', 'order first'])
        expect(filtered.result.selectedCandidates).toBe(1)
        const normal = await library.audit({ offlineAudit: true })
        expect(normal.result.selectedCandidates).toBe(2)
      }
    )
  })

  it('seeds local evidence and records preview versus applied filesystem effects', async () => {
    const file = 'Library/Bundle/Story/story.cbz'
    await withLibraryScenario(
      {
        orders,
        files: { [file]: 'local' },
        seedMetadata: true,
        seedCache: (resolve) => ({
          transforms: {
            pdf: {
              cbz: {
                version: 1,
                entries: {
                  story: {
                    cbzPath: resolve(file),
                    pdfMtimeMs: 0,
                    pdfSize: 6,
                    lastGeneratedMs: 1,
                    conversionMode: 'extracted',
                  },
                },
              },
            },
          },
        }),
      },
      async (library) => {
        const preview = await library.organize()
        expect(preview.requests).toEqual([])
        expect(preview.result).toMatchObject({ dryRun: true, ordersProcessed: 1 })
        expect(preview.before.cache.transforms?.pdf?.cbz?.entries.story.cbzPath).toBe(
          library.resolve(file)
        )
        expect(preview.before).toEqual(preview.after)
        const enriched = await library.enrich()
        expect(enriched.result.metadata.summary.scanned).toBe(1)
        await library.step(() => mkdir(library.resolve('Library/Empty')))
        const cleanup = await library.cleanup()
        expect(cleanup.after.directories).toContain('Library/Empty')
        const applied = await library.cleanup({ apply: true })
        expect(applied.after.directories).not.toContain('Library/Empty')
        expect(applied.after.files[file]).toBe(preview.before.files[file])
      }
    )
  })

  it('blocks unregistered requests and restores the environment after a failure', async () => {
    const original = globalThis.fetch
    let root = ''
    await expect(
      withLibraryScenario({ orders }, async (library) => {
        root = library.root
        expect(() => library.resolve('../escape')).toThrow('outside fixture')
        await fetch('https://unexpected.invalid/')
      })
    ).rejects.toThrow('Unexpected fixture request')
    expect(globalThis.fetch).toBe(original)
    expect(root).not.toBe('')
    expect(existsSync(root)).toBe(false)
  })
})
