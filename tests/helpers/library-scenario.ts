import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { cleanupEmptyDirectories, type CleanupOptions } from '../../src/cleanup/cleanup'
import { loadConfigFile, resolveConfig, type ConfigOverrides } from '../../src/config'
import { runDoctor } from '../../src/doctor/doctor'
import { loadCache, saveCache, type CacheData } from '../../src/download/cache'
import { auditLibrary, downloadLibrary } from '../../src/download/downloader'
import { enrichMetadata } from '../../src/download/enriched-metadata'
import {
  loadMetadata,
  resolveMetadataPath,
  saveMetadata,
  upsertOrderMetadata,
  type MetadataData,
} from '../../src/download/metadata'
import { organizeLibrary, type OrganizeOptions } from '../../src/organize/organize'
import { mockCatalog, type CatalogOrder } from './catalog'

type Filters = Pick<
  ConfigOverrides,
  | 'purchaseKeys'
  | 'libraryName'
  | 'formatPriority'
  | 'extInclude'
  | 'extExclude'
  | 'platformInclude'
  | 'offlineAudit'
  | 'updateOnly'
>
type Fixture = {
  orders: Record<string, CatalogOrder>
  libraries?: ConfigOverrides['libraries']
  defaultLibrary?: string
  routes?: ConfigOverrides['routes']
  archiveRoot?: string
  files?: Record<string, string | Uint8Array>
  seedMetadata?: boolean
  seedCache?: (resolve: (relative: string) => string) => CacheData
}

async function inventory(root: string) {
  const files: Record<string, string> = {}
  const directories: string[] = []
  async function walk(directory: string) {
    for (const item of await readdir(directory, { withFileTypes: true })) {
      const full = path.join(directory, item.name)
      const relative = path.relative(root, full).split(path.sep).join('/')
      if (item.isDirectory()) {
        directories.push(relative)
        await walk(full)
      } else if (item.isFile()) {
        files[relative] = createHash('sha256')
          .update(await readFile(full))
          .digest('hex')
      }
    }
  }
  await walk(root)
  return { files, directories: directories.sort() }
}

async function setup(root: string, fixture: Fixture) {
  function resolve(relative: string) {
    const file = path.resolve(root, relative)
    const fromRoot = path.relative(root, file)
    if (
      path.isAbsolute(relative) ||
      path.isAbsolute(fromRoot) ||
      fromRoot === '..' ||
      fromRoot.startsWith('..' + path.sep)
    )
      throw new Error('Path outside fixture: ' + relative)
    return file
  }
  async function write(relative: string, content: string | Uint8Array) {
    const file = resolve(relative)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, content)
  }
  const catalog = mockCatalog(fixture.orders)
  const { libraries, defaultLibrary, routes, archiveRoot } = fixture
  if (archiveRoot) resolve(archiveRoot)
  if (libraries) {
    for (const library of Object.values(libraries)) resolve(library.path)
    await write(
      '.hbd/config.json',
      JSON.stringify({
        version: 1,
        defaultLibrary: defaultLibrary ?? Object.keys(libraries)[0],
        libraries,
        routes,
        archiveRoot,
      })
    )
  }
  async function config(filters: Filters = {}) {
    const loaded = libraries ? await loadConfigFile(resolve('.hbd/config.json')) : undefined
    const base = loaded?.overrides ?? {
      libraryPath: resolve('Library'),
      archiveRoot: archiveRoot ? resolve(archiveRoot) : undefined,
    }
    return resolveConfig({ ...base, ...filters })
  }
  const initial = await config()
  for (const directory of initial.scanPaths) await mkdir(directory, { recursive: true })
  for (const [relative, content] of Object.entries(fixture.files ?? {}))
    await write(relative, content)
  if (fixture.seedCache)
    await saveCache(initial.libraryPath, fixture.seedCache(resolve), initial.cachePath)
  if (fixture.seedMetadata) {
    const metadata: MetadataData = { version: 1, updatedAt: '', orders: {} }
    for (const key of Object.keys(fixture.orders)) {
      upsertOrderMetadata(metadata, key, await catalog.client.getOrderDetails(key))
    }
    await saveMetadata(initial.libraryPath, metadata, initial.metadataPath)
    catalog.requests.length = 0
  }
  async function snapshot() {
    const metadataPath = resolveMetadataPath(initial.libraryPath, initial.metadataPath)
    return {
      ...(await inventory(root)),
      cache: await loadCache(initial.libraryPath, initial.cachePath),
      metadata: existsSync(metadataPath)
        ? await loadMetadata(initial.libraryPath, metadataPath)
        : undefined,
    }
  }
  async function step<T>(execute: () => Promise<T>) {
    const before = await snapshot()
    const start = catalog.requests.length
    const result = await execute()
    return { before, result, after: await snapshot(), requests: catalog.requests.slice(start) }
  }
  const client = catalog.client
  return {
    transfer: catalog.transfer,
    scenario: {
      root,
      resolve,
      write,
      config,
      snapshot,
      step,
      download: (filters?: Filters) =>
        step(async () => downloadLibrary({ config: await config(filters), client })),
      audit: (filters?: Filters) =>
        step(async () => auditLibrary({ config: await config(filters), client })),
      doctor: (options: { deep?: boolean; hash?: boolean } = {}, filters?: Filters) =>
        step(async () =>
          runDoctor({
            config: await config(filters),
            client,
            deep: options.deep || options.hash,
            hash: options.hash,
            writeReport: false,
          })
        ),
      organize: (
        options: Pick<OrganizeOptions, 'apply' | 'canonical' | 'flat' | 'resolveConflicts'> = {},
        filters?: Filters
      ) => step(async () => organizeLibrary({ ...options, config: await config(filters) })),
      cleanup: (
        options: Pick<
          CleanupOptions,
          'apply' | 'dedupe' | 'legacyFolders' | 'resolveConflicts'
        > = {}
      ) => step(async () => cleanupEmptyDirectories({ ...options, config: await config() })),
      enrich: () => step(async () => enrichMetadata({ config: await config() })),
    },
  }
}

export type LibraryScenario = Awaited<ReturnType<typeof setup>>['scenario']

// The downloader uses global fetch. Never overlap fixtures or fall through to a real request.
let active = false
export async function withLibraryScenario(
  fixture: Fixture,
  run: (scenario: LibraryScenario) => Promise<void>
) {
  if (active) throw new Error('Library scenarios must run serially')
  active = true
  const original = globalThis.fetch
  let root: string | undefined
  try {
    root = await mkdtemp(path.join(tmpdir(), 'hbd-scenario-'))
    const { transfer, scenario } = await setup(root, fixture)
    globalThis.fetch = transfer as typeof fetch
    await run(scenario)
  } finally {
    globalThis.fetch = original
    active = false
    if (root) await rm(root, { recursive: true, force: true })
  }
}
