import fs, { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'

import type { ApiClient } from '../src/api/client'
import { resolveConfig, type ConfigOverrides } from '../src/config'
import { loadCache, saveCache, setPdfCbzEntry, upsertFlatIndexEntry } from '../src/download/cache'
import {
  auditLibrary,
  downloadLibrary,
  downloadQueue,
  selectRoutedDownloadCandidates,
} from '../src/download/downloader'
import { loadMetadata } from '../src/download/metadata'
import { buildProductFolder, buildTroveFolder } from '../src/utils/fs'

describe('synchronization', () => {
  const originalFetch = globalThis.fetch
  let root: string
  let libraryPath: string
  let client: ApiClient
  let contents: string
  let modified: string
  let requests: string[]
  function config(options: ConfigOverrides = {}) {
    return resolveConfig({ libraryPath, purchaseKeys: ['a'], offlineAudit: true, ...options })
  }
  function sync(options: ConfigOverrides = {}) {
    return downloadLibrary({ config: config(options), client })
  }
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'hbd-sync-'))
    libraryPath = path.join(root, 'Books')
    contents = 'abc'
    modified = 'Mon, 01 Jan 2024 00:00:00 GMT'
    requests = []
    globalThis.fetch = async (input) => {
      requests.push(String(input))
      return new Response(contents, {
        headers: { 'Last-Modified': modified, 'Content-Length': String(contents.length) },
      })
    }
    client = {
      session: {},
      getLibraryPage: async () => '',
      fetchJson: async () => {
        throw new Error('Unexpected API request')
      },
      fetchText: async () => {
        throw new Error('Unexpected API request')
      },
      getOrderDetails: async () => ({
        product: { human_name: 'Bundle' },
        subproducts: [
          {
            human_name: 'Book',
            downloads: [
              {
                platform: 'ebook',
                download_struct: ['cbz', 'pdf'].map((extension) => ({
                  url: { web: 'https://example.invalid/book.' + extension },
                  file_size: contents.length,
                })),
              },
            ],
          },
        ],
      }),
      getTroveProducts: async () => [],
      signTroveDownload: async () => ({ signed_url: 'https://example.invalid/signed' }),
    }
  })
  afterEach(async () => {
    globalThis.fetch = originalFetch
    await rm(root, { recursive: true, force: true })
  })

  for (const updateOnly of [false, true]) {
    it(
      'restores missing primary and archive files with unchanged validators, update=' + updateOnly,
      async () => {
        const archiveRoot = path.join(root, 'Archive')
        const options = {
          archiveRoot,
          archiveFormats: ['pdf'],
          defaultLibrary: 'books',
          libraries: {
            books: { path: libraryPath, archiveFormats: ['pdf'], formatPriority: ['cbz', 'pdf'] },
          },
        }
        const primary = path.join(buildProductFolder(libraryPath, 'Bundle', 'Book'), 'book.cbz')
        const archive = path.join(
          buildProductFolder(path.join(archiveRoot, 'Books'), 'Bundle', 'Book'),
          'book.pdf'
        )
        expect(await sync(options)).toMatchObject({ downloaded: 2 })
        await rm(primary)
        await rm(archive)
        expect(await sync({ ...options, updateOnly })).toMatchObject({ downloaded: 2 })
        expect(await readFile(primary, 'utf8')).toBe('abc')
        expect(await readFile(archive, 'utf8')).toBe('abc')
        expect(requests).toHaveLength(4)
      }
    )
  }

  it('checks exact files on update, including a size change without a new timestamp', async () => {
    const options = {
      archiveRoot: path.join(root, 'Archive'),
      defaultLibrary: 'books',
      libraries: {
        books: { path: libraryPath, archiveFormats: ['pdf'], formatPriority: ['cbz', 'pdf'] },
      },
    }
    await sync(options)
    expect(await sync(options)).toMatchObject({ queued: 0 })
    expect(requests).toHaveLength(2)
    expect(await sync({ ...options, updateOnly: true })).toMatchObject({ skipped: 2 })
    contents = 'longer'
    expect(await sync({ ...options, updateOnly: true })).toMatchObject({ downloaded: 2 })
    modified = 'Tue, 02 Jan 2024 00:00:00 GMT'
    contents = 'second'
    expect(await sync({ ...options, updateOnly: true })).toMatchObject({ downloaded: 2 })
    expect(await readFile(path.join(libraryPath, 'Bundle', 'Book', 'book.cbz'), 'utf8')).toBe(
      contents
    )
    expect(
      await readFile(path.join(root, 'Archive', 'Books', 'Bundle', 'Book', 'book.pdf'), 'utf8')
    ).toBe(contents)
  })

  it('keeps equivalent formats and generated CBZs during updates', async () => {
    const folder = buildProductFolder(libraryPath, 'Bundle', 'Book')
    await mkdir(folder, { recursive: true })
    const cbzPath = path.join(folder, 'book.cbz')
    await writeFile(cbzPath, 'generated')
    await sync({ updateOnly: true, extInclude: ['pdf'] })
    const cache = await loadCache(libraryPath)
    setPdfCbzEntry(cache, 'book.pdf', {
      cbzPath,
      pdfSize: 3,
      pdfMtimeMs: 1,
      lastGeneratedMs: 1,
      transformStatus: 'generated',
    })
    await saveCache(libraryPath, cache)
    await sync({ updateOnly: true })
    expect(requests).toHaveLength(0)
    expect(await readFile(cbzPath, 'utf8')).toBe('generated')
  })

  it('isolates stale partial files and rejects oversized transfers without publishing or advancing cache', async () => {
    await sync()
    const file = path.join(libraryPath, 'Bundle', 'Book', 'book.cbz')
    await writeFile(file + '.part', 'stale')
    const before = await loadCache(libraryPath)
    globalThis.fetch = async () => new Response('12345')
    expect(await sync({ updateOnly: true })).toMatchObject({ failed: 1, downloaded: 0 })
    expect(await readFile(file, 'utf8')).toBe('abc')
    expect(await loadCache(libraryPath)).toEqual(before)
    globalThis.fetch = async () => new Response('xyz')
    expect(await sync({ updateOnly: true })).toMatchObject({ downloaded: 1 })
    expect(await readFile(file, 'utf8')).toBe('xyz')
    expect(await readFile(file + '.part', 'utf8')).toBe('stale')
    expect(await readdir(path.dirname(file))).toHaveLength(2)
  }, 12_000)

  it('discards interrupted writes and continues with the next file', async () => {
    const destination = path.join(root, 'bad')
    await writeFile(destination, 'old')
    globalThis.fetch = async (url) =>
      String(url).endsWith('good')
        ? new Response('good')
        : new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array([65]))
              },
              pull(controller) {
                controller.error(new Error('interrupted'))
              },
            })
          )
    const results = await downloadQueue(
      [
        { url: 'https://example.invalid/bad', destination },
        { url: 'https://example.invalid/good', destination: path.join(root, 'good') },
      ],
      false
    )
    expect(results[0].error).toContain('interrupted')
    expect(await readFile(destination, 'utf8')).toBe('old')
    expect(await readFile(path.join(root, 'good'), 'utf8')).toBe('good')
    expect(await readdir(root)).toHaveLength(2)
  }, 12_000)

  for (const routes of [[], [{ library: 'books', extensions: ['cbz', 'pdf'] }]]) {
    it(
      'applies invocation constraints before ' +
        (routes.length > 0 ? 'routed' : 'fallback') +
        ' selection',
      async () => {
        const old = path.join(root, 'old')
        const base = {
          routes,
          defaultLibrary: 'books',
          libraries: {
            books: { path: old, extInclude: ['cbz', 'pdf'], formatPriority: ['cbz', 'pdf'] },
          },
        }
        function choose(overrides: ConfigOverrides) {
          return selectRoutedDownloadCandidates(
            ['cbz', 'pdf'].map((extension) => ({
              filename: 'book.' + extension,
              platform: 'ebook',
              url: 'https://example.invalid',
            })),
            config({ ...base, ...overrides }),
            { bundleTitle: 'Bundle', productTitle: 'Book' }
          ).map((match) => match.candidate.filename)
        }
        expect(choose({})).toEqual(['book.cbz'])
        expect(choose({ extInclude: ['pdf'] })).toEqual(['book.pdf'])
        expect(choose({ extExclude: ['cbz'] })).toEqual(['book.pdf'])
        expect(choose({ platformInclude: ['video'] })).toEqual([])
        expect(choose({ formatPriority: ['pdf', 'cbz'] })).toEqual(['book.pdf'])
        await sync({ ...base, extInclude: ['pdf'] })
        expect(await readFile(path.join(libraryPath, 'Bundle', 'Book', 'book.pdf'), 'utf8')).toBe(
          contents
        )
        expect(await readdir(root)).toEqual(['Books'])
      }
    )
  }
  it('fails closed on the first disk write even if a stale partial file exists', async () => {
    await sync()
    const file = path.join(libraryPath, 'Bundle', 'Book', 'book.cbz')
    await writeFile(file + '.part', 'stale')
    const before = await loadCache(libraryPath)
    modified = 'Tue, 02 Jan 2024 00:00:00 GMT'
    contents = 'new'
    const open = fs.open
    let failures = 0
    const hook = spyOn(fs, 'open').mockImplementation(async (name, flags, mode) => {
      const handle = await open(name, flags, mode)
      if (String(name).endsWith('.part')) {
        failures++
        spyOn(handle, 'write').mockRejectedValue(new Error('Simulated disk write failure'))
      }
      return handle
    })
    try {
      expect(await sync({ updateOnly: true })).toMatchObject({ downloaded: 0, failed: 1 })
      expect(failures).toBe(3)
    } finally {
      hook.mockRestore()
    }
    expect(await readFile(file, 'utf8')).toBe('abc')
    expect(await readFile(file + '.part', 'utf8')).toBe('stale')
    expect(await loadCache(libraryPath)).toEqual(before)
    expect(await readdir(path.dirname(file))).toHaveLength(2)
  }, 12_000)

  it('leaves a concurrent replacement intact across download retries', async () => {
    const destination = path.join(root, 'file')
    await writeFile(destination, 'old')
    let calls = 0
    globalThis.fetch = async () => {
      calls++
      await writeFile(destination, 'new local version')
      return new Response('remote')
    }
    const [result] = await downloadQueue(
      [{ destination, url: 'https://example.invalid/file' }],
      false
    )
    expect(result.error).toContain('File changed')
    expect(calls).toBe(1)
    expect(await readFile(destination, 'utf8')).toBe('new local version')
    expect(await readdir(root)).toEqual(['file'])
  })

  it('preserves other purchases, Trove, transforms and shared flat references during a scoped audit', async () => {
    const cache = await loadCache(libraryPath)
    for (const key of [
      'a:book.cbz',
      'b:book.cbz',
      'trove:game.zip',
      'flat:shared',
      'archive:b:book.pdf',
    ])
      cache[key] = { urlLastModified: 'old' }
    setPdfCbzEntry(cache, 'book.pdf', {
      cbzPath: path.join(root, 'book.cbz'),
      pdfSize: 2,
      pdfMtimeMs: 3,
      lastGeneratedMs: 4,
    })
    for (const orderId of ['a', 'b'])
      upsertFlatIndexEntry(cache, {
        flatCacheKey: 'flat:shared',
        canonicalPath: path.join(root, 'book.cbz'),
        libraryPath,
        publisher: 'Pub',
        series: 'Book',
        productKey: 'book',
        productTitle: 'Book',
        filename: 'book.cbz',
        bundleLocation: {
          cacheKey: orderId + ':book.cbz',
          orderId,
          bundleTitle: 'Bundle',
          productTitle: 'Book',
          bundlePath: libraryPath,
        },
      })
    await saveCache(libraryPath, cache)
    await auditLibrary({ client, config: config() })
    const next = await loadCache(libraryPath)
    expect(next['a:book.cbz']).toBeUndefined()
    for (const key of [
      'b:book.cbz',
      'archive:b:book.pdf',
      'trove:game.zip',
      'flat:shared',
      'transforms',
    ])
      expect(next[key]).toEqual(cache[key])
    expect(
      next.flatIndex?.entries['flat:shared'].bundleLocations.map((link) => link.orderId)
    ).toEqual(['b'])
  })

  it('retains excluded formats and purchases on filtered and Trove audits', async () => {
    const cache = { 'a:book.cbz': {}, 'a:book.pdf': {}, 'trove:game.zip': {} }
    await saveCache(libraryPath, cache)
    await auditLibrary({ client, config: config({ extInclude: ['pdf'] }) })
    expect(await loadCache(libraryPath)).toEqual({ 'a:book.cbz': {}, 'trove:game.zip': {} })
    client.getTroveProducts = async () => [
      {
        'human-name': 'Game',
        downloads: {
          windows: { machine_name: 'game', url: { web: 'https://example.invalid/game.zip' } },
        },
      },
    ]
    await auditLibrary({ client, config: config({ troveOnly: true }) })
    expect(await loadCache(libraryPath)).toEqual({ 'a:book.cbz': {} })
  })

  it('rejects damaged, unsupported and unreadable state before saving anything', async () => {
    await mkdir(libraryPath)
    for (const [filename, load, invalid] of [
      [
        '.cache.json',
        loadCache,
        [
          '{',
          '[]',
          '{"flatIndex":{"version":2,"entries":{}}}',
          '{"transforms":{"pdf":{"cbz":{"version":1,"entries":[]}}}}',
          '{"a:book.pdf":false}',
        ],
      ],
      [
        '.metadata.json',
        loadMetadata,
        ['{', 'null', '{"version":2,"orders":{}}', '{"version":1,"orders":{"a":{}}}'],
      ],
    ] as const) {
      const file = path.join(libraryPath, filename)
      for (const bytes of invalid) {
        await writeFile(file, bytes)
        await expect(sync()).rejects.toThrow(file)
        await expect(auditLibrary({ client, config: config() })).rejects.toThrow(file)
        expect(await readFile(file, 'utf8')).toBe(bytes)
      }
      await rm(file)
      await mkdir(file)
      await expect(load(libraryPath)).rejects.toThrow(file)
      await rm(file, { recursive: true })
    }
    expect(requests).toHaveLength(0)
  })

  it('downloads Trove items without fake checksums, restores missing files and distinguishes unknown validators', async () => {
    const game = { machine_name: 'game', url: { web: 'https://example.invalid/game.zip' } }
    client.getTroveProducts = async () => [{ 'human-name': 'Game', downloads: { windows: game } }]
    const file = path.join(buildTroveFolder(libraryPath, 'Game'), 'game.zip')
    const options = { troveOnly: true }
    expect(await sync(options)).toMatchObject({ downloaded: 1 })
    const cache = await loadCache(libraryPath)
    expect(cache['trove:game.zip'].md5).toBeUndefined()
    expect(await sync({ ...options, updateOnly: true })).toMatchObject({ downloaded: 1 })
    Object.assign(game, { uploaded_at: '123', file_size: 3 })
    expect(await sync({ ...options, updateOnly: true })).toMatchObject({ downloaded: 1 })
    expect(await sync({ ...options, updateOnly: true })).toMatchObject({ queued: 0 })
    await rm(file)
    expect(await sync({ ...options, updateOnly: true })).toMatchObject({ downloaded: 1 })
    Object.assign(game, { md5: '900150983cd24fb0d6963f7d28e17f72' })
    expect(await sync({ ...options, updateOnly: true })).toMatchObject({ downloaded: 1 })
    expect(await readFile(file, 'utf8')).toBe('abc')
  })
})
