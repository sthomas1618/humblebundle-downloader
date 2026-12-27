import { describe, expect, it, spyOn } from 'bun:test'
import fs, { mkdirSync, writeFileSync, unlinkSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { fileDigest, FileChangedError, withReadRetries } from '../src/utils/safe-files'
import { organizeLibrary } from '../src/organize/organize'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { cleanupEmptyDirectories } from '../src/cleanup/cleanup'
import { resolveConfig } from '../src/config'
import { buildProductFolder } from '../src/utils/fs'
import { createSession } from '../src/auth/session'
import { createClient } from '../src/api/client'
import { auditLibrary } from '../src/download/downloader'

async function fixture(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), 'hbd-safety-'))
  try {
    await run(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

// Change a file after the stream has read its last byte but before the final stat.
function changeOnRead(file: string, change: (attempt: number) => void) {
  const original = fs.createReadStream
  let attempt = 0
  return spyOn(fs, 'createReadStream').mockImplementation((name, options) => {
    const stream = original(name, options)
    if (name === file) stream.once('end', () => change(++attempt))
    return stream
  })
}

describe('unstable reads', () => {
  it('restarts the hash on a fresh stream and records the changed fields', () =>
    fixture(async (root) => {
      const file = path.join(root, 'book.pdf')
      await writeFile(file, 'first')
      const spy = changeOnRead(file, (n) => {
        if (n === 1) writeFileSync(file, 'second')
      })
      try {
        await withReadRetries(async (summary) => {
          expect(await fileDigest(file, 'md5')).toBe(
            createHash('md5').update('second').digest('hex')
          )
          expect(summary.recoveredReads).toBe(1)
          expect(summary.unstableReads).toBe(0)
          expect(summary.changes[0].fields).toContain('size')
          expect(spy).toHaveBeenCalledTimes(2)
        })
      } finally {
        spy.mockRestore()
      }
    }))

  it('does not retry outside a scan or on unrelated read failures', () =>
    fixture(async (root) => {
      const file = path.join(root, 'book.pdf')
      await writeFile(file, 'first')
      const spy = changeOnRead(file, () => writeFileSync(file, 'second'))
      try {
        await expect(fileDigest(file)).rejects.toBeInstanceOf(FileChangedError)
        expect(spy).toHaveBeenCalledTimes(1)
        await withReadRetries(async (summary) => {
          await expect(fileDigest(path.join(root, 'absent'))).rejects.toMatchObject({
            code: 'ENOENT',
          })
          expect(summary.changes).toHaveLength(0)
        })
      } finally {
        spy.mockRestore()
      }
    }))

  it('isolates a file that disappears during a retry', () =>
    fixture(async (root) => {
      const file = path.join(root, 'book.pdf')
      await writeFile(file, 'first')
      const spy = changeOnRead(file, () => unlinkSync(file))
      try {
        await withReadRetries(async (summary) => {
          await expect(fileDigest(file)).rejects.toBeInstanceOf(FileChangedError)
          expect(summary.unstableReads).toBe(1)
          expect(summary.changes.map((change) => change.fields)).toEqual([
            ['missing'],
            ['missing'],
            ['missing'],
          ])
        })
      } finally {
        spy.mockRestore()
      }
    }))

  for (const phase of ['planning', 'deletion']) {
    it(`isolates changes during ${phase} and processes other products`, () =>
      fixture(async (root) => {
        const library = path.join(root, 'Comics')
        const bundleTitle = 'Humble Comics Bundle: Favorites by Image Comics'
        const products = ['Saga', 'Paper Girls'].map((productTitle) => ({
          productTitle,
          downloads: [
            {
              cacheKey: 'one:' + productTitle,
              filename: productTitle + '.cbz',
              extension: 'cbz',
              platform: 'comic',
            },
          ],
        }))
        const metadataPath = path.join(root, 'metadata.json')
        await writeFile(
          metadataPath,
          JSON.stringify({
            version: 1,
            updatedAt: new Date().toISOString(),
            orders: {
              one: { orderId: 'one', bundleTitle, products, updatedAt: new Date().toISOString() },
            },
          })
        )
        for (const { productTitle } of products) {
          const directory = buildProductFolder(library, bundleTitle, productTitle)
          await mkdir(directory, { recursive: true })
          await writeFile(path.join(directory, productTitle + '.cbz'), 'same')
        }
        const target = path.join(library, 'Image Comics', 'Saga', 'Saga.cbz')
        await mkdir(path.dirname(target), { recursive: true })
        await writeFile(target, 'same')
        const configPath = path.join(root, 'config.json')
        const libraries = {
          comics: { path: library, layout: 'flat' as const, extInclude: ['cbz'] },
        }
        await writeFile(
          configPath,
          JSON.stringify({ version: 1, defaultLibrary: 'comics', libraries })
        )
        let deleting = false
        let changes = 0
        const spy = changeOnRead(target, () => {
          if (phase === 'planning' || deleting)
            writeFileSync(target, 'same' + 'x'.repeat(++changes))
        })
        try {
          const report = await organizeLibrary({
            apply: phase === 'deletion',
            onProgress: (message) => {
              if (message.startsWith('Removing duplicate')) deleting = true
            },
            flat: true,
            resolveConflicts: 'prefer-largest',
            config: resolveConfig({
              metadataPath,
              defaultLibrary: 'comics',
              configPath,
              mediaRoot: root,
              libraries,
            }),
          })
          expect(
            await readFile(
              path.join(buildProductFolder(library, bundleTitle, 'Saga'), 'Saga.cbz'),
              'utf8'
            )
          ).toBe('same')
          if (phase === 'deletion') {
            expect(changes).toBe(1)
            expect(await readFile(target, 'utf8')).toBe('samex')
            expect(report.removedDuplicate).toBe(0)
            expect(report.conflicts).toBe(1)
            expect(report.moved).toBe(1)
            return
          }
          expect(report.reads.unstableReads).toBe(1)
          expect(report.reads.changes.map((x) => x.attempt)).toEqual([1, 2, 3])
          expect(report.actions).toContainEqual(
            expect.objectContaining({ filename: 'Saga.cbz', status: 'unverifiable' })
          )
          expect(report.actions).toContainEqual(
            expect.objectContaining({ filename: 'Paper Girls.cbz', status: 'would-move' })
          )
          expect(report.wouldResolveConflict).toBe(0)
          expect(report.wouldRemoveDuplicate).toBe(0)
        } finally {
          spy.mockRestore()
        }
      }))
  }
})

describe('cleanup safeguards', () => {
  for (const scenario of ['different content', 'missing keeper', 'added file', 'changed keeper']) {
    it(`preserves a directory with ${scenario}`, () =>
      fixture(async (root) => {
        const candidate = path.join(root, 'Short', 'issue.pdf')
        const keeper = path.join(root, 'Longer Folder', 'issue.pdf')
        const added = path.join(root, 'Short', 'notes.txt')
        for (const file of [candidate, keeper]) {
          await mkdir(path.dirname(file))
          await writeFile(file, 'AAAA')
        }
        if (scenario === 'different content') await writeFile(keeper, 'BBBB')
        const report = await cleanupEmptyDirectories({
          config: resolveConfig({ libraryPath: root }),
          dedupe: true,
          apply: true,
          onProgress(message) {
            if (!message.startsWith('Removing ')) return
            if (scenario === 'missing keeper') unlinkSync(keeper)
            if (scenario === 'added file') writeFileSync(added, 'notes')
            if (scenario === 'changed keeper') writeFileSync(keeper, 'BBBB')
          },
        })
        expect(report.conflicts).toBe(1)
        expect(await readFile(candidate, 'utf8')).toBe('AAAA')
        if (scenario === 'added file') expect(await readFile(added, 'utf8')).toBe('notes')
      }))
  }
  for (const scenario of ['equal sizes', 'collision', 'late arrival', 'missing canonical']) {
    it(`protects legacy files on ${scenario}`, () =>
      fixture(async (root) => {
        const bundleTitle = 'Humble Manga Bundle: Fantasy by Kodansha Comics'
        const productTitle = 'Fairy Tail Vol. 1'
        const filename = 'fairytail_vol1.cbz'
        const target = path.join(buildProductFolder(root, bundleTitle, productTitle), filename)
        const first = path.join(root, 'FANTASY', 'first', filename)
        const second = path.join(root, 'FANTASY', 'second', filename)
        await mkdir(path.dirname(first), { recursive: true })
        await writeFile(first, 'AAAA')
        if (scenario === 'collision') {
          await mkdir(path.dirname(second), { recursive: true })
          await writeFile(second, 'other')
        }
        if (scenario === 'equal sizes' || scenario === 'missing canonical') {
          await mkdir(path.dirname(target), { recursive: true })
          await writeFile(target, scenario === 'equal sizes' ? 'BBBB' : 'AAAA')
        }
        const metadataPath = path.join(root, '.metadata.json')
        await writeFile(
          metadataPath,
          JSON.stringify({
            version: 1,
            orders: {
              fantasy: {
                orderId: 'fantasy',
                bundleTitle,
                products: [
                  {
                    productTitle,
                    downloads: [
                      {
                        filename,
                        cacheKey: 'fantasy:' + filename,
                        extension: 'cbz',
                        platform: 'ebook',
                      },
                    ],
                  },
                ],
              },
            },
          })
        )
        const report = await cleanupEmptyDirectories({
          config: resolveConfig({ libraryPath: root, metadataPath }),
          legacyFolders: true,
          apply: true,
          onProgress(message) {
            if (scenario === 'late arrival' && message.startsWith('Moving ')) {
              mkdirSync(path.dirname(target), { recursive: true })
              writeFileSync(target, 'BBBB')
            }
            if (
              scenario === 'missing canonical' &&
              message.startsWith('Removing ') &&
              message.endsWith('FANTASY')
            )
              unlinkSync(target)
          },
        })
        expect(report.conflicts).toBe(scenario === 'collision' ? 2 : 1)
        expect(await readFile(first, 'utf8')).toBe('AAAA')
        if (scenario === 'collision') expect(await readFile(second, 'utf8')).toBe('other')
        if (scenario === 'equal sizes' || scenario === 'late arrival')
          expect(await readFile(target, 'utf8')).toBe('BBBB')
      }))
  }
})

describe('session boundaries', () => {
  it('accepts HttpOnly exports and rejects unrelated domains', () =>
    fixture(async (root) => {
      const cookieFile = path.join(root, 'cookies.txt')
      const config = resolveConfig({ libraryPath: root, cookieFile })
      const unrelated = 'otherhumblebundle.com\tTRUE\t/\tTRUE\t0\tother\tvalue'
      await writeFile(
        cookieFile,
        unrelated + '\n#HttpOnly_.humblebundle.com\tTRUE\t/\tTRUE\t0\t_simpleauth_sess\tfixture'
      )
      const session = await createSession(config)
      expect(session.cookieHeader).toBe('_simpleauth_sess=fixture')
      await writeFile(cookieFile, unrelated)
      await expect(createSession(config)).rejects.toThrow('No usable Humble cookies')
    }))
  it('sends the session only to the HTTPS website, including across audit redirects', () =>
    fixture(async (root) => {
      const original = globalThis.fetch
      const seen: Array<[string, string | undefined, RequestRedirect | undefined]> = []
      globalThis.fetch = (async (url: string, init: RequestInit) => {
        seen.push([url, new Headers(init.headers).get('cookie') ?? undefined, init.redirect])
        if (url.endsWith('first.pdf'))
          return new Response(undefined, {
            status: 302,
            headers: { location: 'https://files.example.invalid/redirect.pdf' },
          })
        return new Response('ok')
      }) as unknown as typeof fetch
      try {
        const client = createClient({ cookieHeader: 'session=mock' })
        await client.getLibraryPage()
        await client.fetchText('http://www.humblebundle.com/')
        await client.fetchText('https://www.humblebundle.com.example.invalid/')
        const urls = [
          'https://www.humblebundle.com/first.pdf',
          'https://files.example.invalid/second.pdf',
        ]
        for (const filename of ['first.pdf', 'second.pdf'])
          await writeFile(path.join(root, filename), 'content')
        client.getOrderDetails = async () => ({
          product: { human_name: 'Bundle' },
          subproducts: [
            {
              human_name: 'Product',
              downloads: [
                { platform: 'ebook', download_struct: urls.map((web) => ({ url: { web } })) },
              ],
            },
          ],
        })
        await auditLibrary({
          client,
          config: resolveConfig({ libraryPath: root, purchaseKeys: ['one'] }),
        })
        expect(seen).toEqual([
          ['https://www.humblebundle.com/home/library', 'session=mock', 'error'],
          ['http://www.humblebundle.com/', undefined, 'error'],
          ['https://www.humblebundle.com.example.invalid/', undefined, 'error'],
          [urls[0], 'session=mock', 'manual'],
          ['https://files.example.invalid/redirect.pdf', undefined, 'manual'],
          [urls[1], undefined, 'manual'],
        ])
      } finally {
        globalThis.fetch = original
      }
    }))
})
