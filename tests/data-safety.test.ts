import { describe, expect, it } from 'bun:test'
import { mkdirSync, writeFileSync, unlinkSync } from 'node:fs'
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
