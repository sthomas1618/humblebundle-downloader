import { access, mkdir, readdir, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  guardFile,
  moveExclusive,
  replaceVerified,
  sameFileContent,
  fileDigest,
  FileChangedError,
  withReadRetries,
  withoutReadRetries,
  type ReadSummary,
} from '../utils/safe-files'

import type { AppConfig, ConflictResolutionMode, ScanLibraryConfig } from '../config'
import { FLAT_CONFLICT_RESOLUTION_DEFAULT, markConfigLibrariesFlat } from '../config'
import {
  buildAuditCandidatePaths,
  buildLocalDirectoryIndex,
  buildFlatCacheKey,
  buildPublisherMediaScores,
  findAuditFile,
  getScanPaths,
  inferBundleFolder,
  selectRoutedDownloadCandidates,
  shouldDownloadExtension,
  type LocalDirectoryIndex,
  type MediaKind,
  type MediaScore,
  type RoutedDownloadCandidate,
  type WebDownloadCandidate,
} from '../download/downloader'
import {
  findPdfCbzEntryByCbzPath,
  isPdfCbzTransformForSource,
  loadCache,
  saveCache,
  upsertFlatIndexEntry,
  type CacheData,
  type FlatIndexEntry,
} from '../download/cache'
import {
  getEnrichedPublisherForProduct,
  loadEnrichedMetadata,
  type EnrichedMetadataData,
} from '../download/enriched-metadata'
import { loadMetadata } from '../download/metadata'
import {
  buildProductFolder,
  buildLibraryProductFolder,
  canonicalPublisherFolderName,
  cleanName,
  collectPublisherFolderCandidates,
  findExistingPublisherFolders,
  hasSimilarTitle,
  inferPublisherFocusedFolder,
  inferPublisherFolder,
  inferSeriesFolder,
  normalizeFlatProductKey,
  normalizePublisherFamilyKey,
  normalizeFlatPublisherKey,
} from '../utils/fs'

export type OrganizeActionStatus =
  | 'already-correct'
  | 'would-move'
  | 'moved'
  | 'would-move-supplement'
  | 'moved-supplement'
  | 'would-remove-duplicate'
  | 'removed-duplicate'
  | 'would-remove-empty-folder'
  | 'removed-empty-folder'
  | 'would-resolve-conflict'
  | 'resolved-conflict'
  | 'would-quarantine-conflict'
  | 'quarantined-conflict'
  | 'missing'
  | 'untracked'
  | 'unverifiable'
  | 'ambiguous'
  | 'conflict'

type ConflictResolutionAction = 'remove-source' | 'replace-destination' | 'quarantine-source'

type PlannedDestinationRegistry = Map<string, OrganizeAction>

type FlatPublisherSelection = {
  folder: string
  source: 'enriched' | 'inferred'
  dominantEnriched: boolean
}

export type OrganizeAction = {
  cacheKey: string
  filename: string
  bundleTitle: string
  productTitle: string
  expectedLibraryName?: string
  expectedLibraryPath?: string
  selected: boolean
  sourcePath?: string
  destinationPath: string
  status: OrganizeActionStatus
  reason?: string
  expectedMd5?: string
  conflict?: {
    mode: ConflictResolutionMode
    action?: ConflictResolutionAction
    sourceSize?: number
    destinationSize?: number
    sourceMd5?: string
    destinationMd5?: string
    quarantinePath?: string
  }
}

export type OrganizeSummary = {
  reads: ReadSummary
  unverifiable: number
  dryRun: boolean
  ordersProcessed: number
  productsProcessed: number
  selectedCandidates: number
  alreadyCorrect: number
  wouldMove: number
  moved: number
  wouldMoveSupplement: number
  movedSupplement: number
  wouldRemoveDuplicate: number
  removedDuplicate: number
  wouldRemoveEmptyFolder: number
  removedEmptyFolder: number
  wouldResolveConflict: number
  resolvedConflict: number
  wouldQuarantineConflict: number
  quarantinedConflict: number
  missing: number
  untracked: number
  ambiguous: number
  conflicts: number
  reportPath?: string
}

export type OrganizeReport = OrganizeSummary & {
  actions: OrganizeAction[]
}

export type OrganizeOptions = {
  config: AppConfig
  apply?: boolean
  canonical?: boolean
  flat?: boolean
  resolveConflicts?: ConflictResolutionMode
  conflictDir?: string
  reportPath?: string
  useEnrichedMetadata?: boolean
  enrichedMetadataPath?: string
  onProgress?: (message: string) => void
}

function samePath(left: string, right: string): boolean {
  return path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase()
}

function samePathExact(left: string, right: string): boolean {
  return path.resolve(left) === path.resolve(right)
}

function getExtension(filename: string): string {
  return filename.split('.').pop()?.toLowerCase() ?? ''
}

function configWithFlatOverride(config: AppConfig, forceFlat: boolean): AppConfig {
  if (!forceFlat) {
    return config
  }
  return {
    ...config,
    scanLibraries: config.scanLibraries.map((library) => ({
      ...library,
      layout: 'flat',
    })),
  }
}

function isLibraryFlat(library: ScanLibraryConfig): boolean {
  return library.layout === 'flat'
}

function hasFlatLibraries(config: AppConfig): boolean {
  return config.scanLibraries.some((library) => isLibraryFlat(library))
}

const mediaKinds: MediaKind[] = ['books', 'comics', 'manga']

function emptyMediaScore(): MediaScore {
  return {
    books: 0,
    comics: 0,
    manga: 0,
  }
}

function normalizeDuplicateFilename(filename: string): string {
  const parsed = path.parse(filename)
  return `${normalizeFlatProductKey(parsed.name)}.${parsed.ext.replace(/^\./, '').toLowerCase()}`
}

function duplicateIdentity(filename: string, md5?: string): string | undefined {
  if (!md5) {
    return undefined
  }
  return `${normalizeDuplicateFilename(filename)}\0${md5.toLowerCase()}`
}

function isPathInside(parent: string, candidate: string): boolean {
  const relativePath = path.relative(parent, candidate)
  return relativePath === '' || (!relativePath.startsWith('..') && !path.isAbsolute(relativePath))
}

function topLevelDirectoryName(rootPath: string, candidatePath: string): string | undefined {
  const relativePath = path.relative(rootPath, candidatePath)
  if (relativePath === '' || relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
    return undefined
  }
  return relativePath.split(path.sep)[0]
}

function isHumbleBundleFolder(folderName: string | undefined): boolean {
  return folderName?.toLowerCase().startsWith('humble ') ?? false
}

function isGenericPublisherFolder(folderName: string | undefined): boolean {
  if (!folderName) {
    return true
  }
  const familyKey = normalizePublisherFamilyKey(folderName)
  return !familyKey || familyKey === 'humble' || folderName.toLowerCase() === 'humble'
}

function publisherFamilyKeyAppearsInTitle(publisherFolder: string, title: string): boolean {
  const publisherFamilyKey = normalizePublisherFamilyKey(publisherFolder)
  if (!publisherFamilyKey || publisherFamilyKey === 'humble') {
    return false
  }
  const titleKey = normalizeFlatProductKey(title)
  return publisherFamilyKey
    .split(' ')
    .filter((token) => token.length >= 3)
    .every((token) => titleKey.split(' ').includes(token))
}

function isWeakFlatPublisherSource({
  sourceFolder,
  bundleTitle,
  productTitle,
}: {
  sourceFolder?: string
  bundleTitle: string
  productTitle: string
}): boolean {
  if (isGenericPublisherFolder(sourceFolder) || isHumbleBundleFolder(sourceFolder)) {
    return true
  }
  if (sourceFolder && hasSimilarTitle(sourceFolder, bundleTitle)) {
    return true
  }
  if (sourceFolder && publisherFamilyKeyAppearsInTitle(sourceFolder, productTitle)) {
    return true
  }
  return /\b(?:anniversary|showcase|spotlight|party|mega\s*bundle|megabundle|collection)\b/i.test(
    bundleTitle
  )
}

function chooseFlatPublisherCandidate({
  selection,
  bundleTitle,
  productTitle,
  sourcePath,
  libraryPath,
  publisherFolderCandidates,
}: {
  selection?: FlatPublisherSelection
  bundleTitle: string
  productTitle: string
  sourcePath?: string
  libraryPath: string
  publisherFolderCandidates?: string[]
}): string | undefined {
  const inferredFolder = inferPublisherFolder(bundleTitle, publisherFolderCandidates)
  const sourceFolder = sourcePath ? topLevelDirectoryName(libraryPath, sourcePath) : undefined
  const selectedFolder = selection?.folder ?? inferredFolder
  const selectedFamily = normalizePublisherFamilyKey(selectedFolder)
  const inferredFamily = normalizePublisherFamilyKey(inferredFolder)
  const sourceFamily = normalizePublisherFamilyKey(sourceFolder ?? '')

  if (!selection || selection.source !== 'enriched' || selectedFamily === inferredFamily) {
    return selectedFolder
  }
  if (isGenericPublisherFolder(inferredFolder) && isGenericPublisherFolder(sourceFolder)) {
    return selectedFolder
  }
  if (
    sourceFolder &&
    sourceFamily &&
    sourceFamily !== 'humble' &&
    sourceFamily !== selectedFamily
  ) {
    if (
      sourceFamily === inferredFamily &&
      !publisherFamilyKeyAppearsInTitle(sourceFolder, productTitle)
    ) {
      return sourceFolder
    }
    if (!isWeakFlatPublisherSource({ sourceFolder, bundleTitle, productTitle })) {
      return sourceFolder
    }
  }
  if (inferredFamily && inferredFamily !== 'humble' && inferredFamily !== selectedFamily) {
    if (publisherFamilyKeyAppearsInTitle(inferredFolder, productTitle)) {
      return selectedFolder
    }
    return selection.dominantEnriched ? selectedFolder : inferredFolder
  }
  return selectedFolder
}

async function resolveFlatPublisherFolder({
  libraryPath,
  selection,
  bundleTitle,
  productTitle,
  sourcePath,
  publisherFolderCandidates,
}: {
  libraryPath: string
  selection?: FlatPublisherSelection
  bundleTitle: string
  productTitle: string
  sourcePath?: string
  publisherFolderCandidates?: string[]
}): Promise<string | undefined> {
  const candidate = chooseFlatPublisherCandidate({
    selection,
    bundleTitle,
    productTitle,
    sourcePath,
    libraryPath,
    publisherFolderCandidates,
  })
  if (!candidate) {
    return undefined
  }
  const existingPublisherFolders = await findExistingPublisherFolders(libraryPath, candidate)
  if (existingPublisherFolders[0]) {
    return existingPublisherFolders[0]
  }
  return selection?.source === 'enriched' ? canonicalPublisherFolderName(candidate) : candidate
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath)
    return true
  } catch {
    return false
  }
}

async function renamePathCasing(sourcePath: string, destinationPath: string): Promise<void> {
  const source = path.resolve(sourcePath)
  const destination = path.resolve(destinationPath)
  const sourceParsed = path.parse(source)
  const destinationParsed = path.parse(destination)
  const sourceParts = path.relative(sourceParsed.root, source).split(path.sep)
  const destinationParts = path.relative(destinationParsed.root, destination).split(path.sep)
  let currentPath = sourceParsed.root

  for (const [index, sourcePart] of sourceParts.entries()) {
    const destinationPart = destinationParts[index]
    if (!destinationPart) {
      return
    }

    if (sourcePart.toLowerCase() !== destinationPart.toLowerCase()) {
      return
    }

    if (sourcePart !== destinationPart) {
      const oldPath = path.join(currentPath, sourcePart)
      const temporaryPath = path.join(
        currentPath,
        `.hbd-case-rename-${process.pid}-${Date.now()}-${index}-${sourcePart}`
      )
      const newPath = path.join(currentPath, destinationPart)
      await rename(oldPath, temporaryPath)
      await rename(temporaryPath, newPath)
    }

    currentPath = path.join(currentPath, destinationPart)
  }
}

async function moveFile(sourcePath: string, destinationPath: string): Promise<void> {
  if (samePath(sourcePath, destinationPath) && !samePathExact(sourcePath, destinationPath)) {
    await renamePathCasing(sourcePath, destinationPath)
    return
  }
  await moveExclusive(sourcePath, destinationPath)
}

async function sameFileSize(left: string, right: string): Promise<boolean> {
  const [a, b] = await Promise.all([stat(left), stat(right)])
  return a.size === b.size
}

async function fileSize(filePath: string): Promise<number | undefined> {
  try {
    const stats = await stat(filePath)
    return stats.size
  } catch {
    return undefined
  }
}

async function fileMd5(filePath: string): Promise<string | undefined> {
  try {
    return await fileDigest(filePath, 'md5')
  } catch (error) {
    if (error instanceof FileChangedError) throw error
    return undefined
  }
}

function isMetadataBundleFolder(
  folderName: string | undefined,
  bundleTitle: string,
  allBundleTitles: string[]
): boolean {
  if (!folderName) {
    return false
  }
  if (cleanName(folderName).toLowerCase() === cleanName(bundleTitle).toLowerCase()) {
    return true
  }
  const matches = allBundleTitles.filter((title) => hasSimilarTitle(folderName, title))
  return matches.length === 1 && matches[0] === bundleTitle
}

function isLegacyBundleSource(
  libraryPath: string,
  sourcePath: string,
  bundleTitle: string,
  allBundleTitles: string[]
): boolean {
  return isMetadataBundleFolder(
    topLevelDirectoryName(libraryPath, sourcePath),
    bundleTitle,
    allBundleTitles
  )
}

function getConflictQuarantinePath({
  conflictDir,
  action,
}: {
  conflictDir?: string
  action: OrganizeAction
}): string | undefined {
  if (!conflictDir || !action.sourcePath) {
    return undefined
  }
  const libraryName = cleanName(action.expectedLibraryName ?? 'library') || 'library'
  const sourceRoot = action.expectedLibraryPath ?? path.parse(action.sourcePath).root
  const relativeSource = isPathInside(sourceRoot, action.sourcePath)
    ? path.relative(sourceRoot, action.sourcePath)
    : path.basename(action.sourcePath)
  return path.join(conflictDir, libraryName, relativeSource)
}

async function resolveConflictByMd5s(
  action: OrganizeAction,
  mode: ConflictResolutionMode,
  md5s: Set<string>
): Promise<boolean> {
  if (!action.sourcePath || md5s.size === 0) {
    return false
  }
  const sourceMd5 = await fileMd5(action.sourcePath)
  const destinationMd5 = await fileMd5(action.destinationPath)
  action.conflict ??= { mode }
  action.conflict.sourceMd5 = sourceMd5
  action.conflict.destinationMd5 = destinationMd5
  const sourceMatches = sourceMd5 ? md5s.has(sourceMd5) : false
  const destinationMatches = destinationMd5 ? md5s.has(destinationMd5) : false
  if (sourceMatches === destinationMatches) {
    return false
  }
  action.conflict.action = sourceMatches ? 'replace-destination' : 'remove-source'
  return true
}

function markUnverifiable(action: OrganizeAction, error: unknown) {
  if (!(error instanceof FileChangedError)) throw error
  action.status = 'unverifiable'
  action.reason = error.message
  delete action.conflict
}

async function planDuplicateOrConflict(
  action: OrganizeAction,
  mode: ConflictResolutionMode,
  conflictDirectory: string | undefined,
  orders: MetadataOrder[],
  reason = 'Flat destination exists but differs in file size.'
): Promise<boolean> {
  try {
    if (action.sourcePath && (await sameFileContent(action.sourcePath, action.destinationPath)))
      return true
    action.reason = reason
    await applyConflictResolution({ action, mode, conflictDir: conflictDirectory, orders })
  } catch (error) {
    markUnverifiable(action, error)
  }
  return false
}

async function applyConflictResolution({
  action,
  mode,
  conflictDir,
  orders,
}: {
  action: OrganizeAction
  mode: ConflictResolutionMode
  conflictDir?: string
  orders?: MetadataOrder[]
}): Promise<void> {
  action.conflict = {
    mode,
    sourceSize: action.sourcePath ? await fileSize(action.sourcePath) : undefined,
    destinationSize: await fileSize(action.destinationPath),
  }

  if (action.conflict.sourceSize === action.conflict.destinationSize) {
    action.reason = 'Equal-size files have different content.'
  }
  if (mode === 'report' || !action.sourcePath) {
    action.status = 'conflict'
    action.reason ??= 'Conflict resolution is report-only.'
    return
  }

  if (mode === 'prefer-md5-match') {
    if (!action.expectedMd5) {
      action.status = 'conflict'
      action.reason = 'Conflict cannot be resolved because metadata md5 is unavailable.'
      return
    }
    if (!(await resolveConflictByMd5s(action, mode, new Set([action.expectedMd5])))) {
      action.status = 'conflict'
      action.reason = 'Conflict md5 resolution was ambiguous.'
      return
    }
  }

  if (mode === 'prefer-known-md5' || mode === 'prefer-known-md5-then-largest') {
    const knownMd5s = collectKnownConflictMd5s(action, orders ?? [])
    if (!(await resolveConflictByMd5s(action, mode, knownMd5s)) && mode === 'prefer-known-md5') {
      action.status = 'conflict'
      action.reason =
        knownMd5s.size === 0
          ? 'Conflict cannot be resolved because no matching metadata md5 is available.'
          : 'Conflict known-md5 resolution was ambiguous.'
      return
    }
  }

  if (
    mode === 'prefer-largest' ||
    (mode === 'prefer-known-md5-then-largest' && !action.conflict.action)
  ) {
    const sourceSize = action.conflict.sourceSize
    const destinationSize = action.conflict.destinationSize
    if (
      sourceSize === destinationSize ||
      sourceSize === undefined ||
      destinationSize === undefined
    ) {
      action.status = 'conflict'
      action.reason = 'Conflict cannot be resolved because file sizes are unavailable or tied.'
      return
    }
    action.conflict.action = sourceSize > destinationSize ? 'replace-destination' : 'remove-source'
  }

  if (mode === 'prefer-flat') {
    action.conflict.action = 'remove-source'
  }

  // Recheck both files at apply time, even when the policy only compares sizes.
  action.conflict.sourceMd5 ??= await fileMd5(action.sourcePath)
  action.conflict.destinationMd5 ??= await fileMd5(action.destinationPath)
  if (!action.conflict.sourceMd5 || !action.conflict.destinationMd5) {
    action.status = 'conflict'
    action.reason = 'Unable to verify both conflict files.'
    return
  }
  if (conflictDir && action.conflict.action === 'replace-destination') {
    action.conflict.quarantinePath = getConflictQuarantinePath({
      conflictDir,
      action: { ...action, sourcePath: action.destinationPath },
    })
    action.status = 'would-quarantine-conflict'
    action.reason = 'The existing destination will be quarantined before replacement.'
    return
  }
  if (conflictDir && action.conflict.action === 'remove-source') {
    action.conflict.action = 'quarantine-source'
    action.conflict.quarantinePath = getConflictQuarantinePath({ conflictDir, action })
    action.status = 'would-quarantine-conflict'
    action.reason = 'Conflict source will be moved to the conflict directory.'
    return
  }

  action.status = 'would-resolve-conflict'
  action.reason =
    action.conflict.action === 'replace-destination'
      ? 'Conflict will be resolved by replacing the flat destination.'
      : 'Conflict will be resolved by removing the legacy source.'
}

async function markPlannedCollisionLoser({
  loser,
  loserSize,
  winnerSize,
  loserMd5,
  winnerMd5,
  mode,
  conflictDir,
  reason,
}: {
  loser: OrganizeAction
  loserSize?: number
  winnerSize?: number
  loserMd5?: string
  winnerMd5?: string
  mode: ConflictResolutionMode
  conflictDir?: string
  reason: string
}): Promise<void> {
  loser.conflict = {
    mode,
    action: 'remove-source',
    sourceSize: loserSize,
    destinationSize: winnerSize,
    sourceMd5: loserMd5,
    destinationMd5: winnerMd5,
  }
  loser.reason = reason
  if (conflictDir) {
    loser.conflict.action = 'quarantine-source'
    loser.conflict.quarantinePath = getConflictQuarantinePath({ conflictDir, action: loser })
    loser.status = 'would-quarantine-conflict'
    return
  }
  loser.status = 'would-resolve-conflict'
}

async function resolvePlannedDestinationCollision(options: Parameters<typeof planCollision>[0]) {
  if (options.existingAction.status === 'unverifiable') {
    options.action.status = 'unverifiable'
    options.action.reason = options.existingAction.reason
    return
  }
  try {
    await planCollision(options)
  } catch (error) {
    markUnverifiable(options.action, error)
    markUnverifiable(options.existingAction, error)
  }
}

async function planCollision({
  action,
  existingAction,
  plannedDestinations,
  plannedDestinationRegistry,
  mode,
  conflictDir,
  orders,
}: {
  action: OrganizeAction
  existingAction: OrganizeAction
  plannedDestinations: Set<string>
  plannedDestinationRegistry: PlannedDestinationRegistry
  mode: ConflictResolutionMode
  conflictDir?: string
  orders: MetadataOrder[]
}): Promise<void> {
  const normalizedDestination = path.resolve(action.destinationPath).toLowerCase()
  const [sourceSize, existingSize] = await Promise.all([
    action.sourcePath ? fileSize(action.sourcePath) : undefined,
    existingAction.sourcePath ? fileSize(existingAction.sourcePath) : undefined,
  ])

  if (
    action.sourcePath &&
    existingAction.sourcePath &&
    (await sameFileContent(action.sourcePath, existingAction.sourcePath))
  ) {
    action.status = 'would-remove-duplicate'
    action.reason = 'Flat destination is already planned by a byte-identical source.'
    return
  }

  action.conflict = {
    mode,
    sourceSize,
    destinationSize: existingSize,
  }
  if (mode === 'report') {
    action.status = 'conflict'
    action.reason =
      sourceSize === existingSize
        ? 'Multiple leftover files map to the same flat destination with different content.'
        : 'Multiple leftover files map to the same flat destination with different sizes.'
    return
  }

  const sourceMd5 = action.sourcePath ? await fileMd5(action.sourcePath) : undefined
  const existingMd5 = existingAction.sourcePath
    ? await fileMd5(existingAction.sourcePath)
    : undefined
  action.conflict.sourceMd5 = sourceMd5
  action.conflict.destinationMd5 = existingMd5

  let winner: OrganizeAction | undefined
  let reason = 'Planned flat destination collision will be resolved by the configured mode.'

  if (mode === 'prefer-md5-match') {
    const expectedMd5s = new Set(
      [action.expectedMd5, existingAction.expectedMd5].filter(
        (md5): md5 is string => md5 !== undefined
      )
    )
    const sourceMatches = sourceMd5 ? expectedMd5s.has(sourceMd5) : false
    const existingMatches = existingMd5 ? expectedMd5s.has(existingMd5) : false
    if (sourceMatches === existingMatches) {
      action.status = 'conflict'
      action.reason =
        expectedMd5s.size === 0
          ? 'Planned destination collision cannot be resolved because metadata md5 is unavailable.'
          : 'Planned destination collision md5 resolution was ambiguous.'
      return
    }
    winner = sourceMatches ? action : existingAction
    reason = 'Planned flat destination collision will keep the exact metadata md5 match.'
  }

  if (mode === 'prefer-known-md5' || mode === 'prefer-known-md5-then-largest') {
    const knownMd5s = new Set([
      ...collectKnownConflictMd5s(action, orders),
      ...collectKnownConflictMd5s(existingAction, orders),
    ])
    const sourceMatches = sourceMd5 ? knownMd5s.has(sourceMd5) : false
    const existingMatches = existingMd5 ? knownMd5s.has(existingMd5) : false
    if (sourceMatches !== existingMatches) {
      winner = sourceMatches ? action : existingAction
      reason = 'Planned flat destination collision will keep the known metadata md5 match.'
    } else if (mode === 'prefer-known-md5') {
      action.status = 'conflict'
      action.reason =
        knownMd5s.size === 0
          ? 'Planned destination collision cannot be resolved because no matching metadata md5 is available.'
          : 'Planned destination collision known-md5 resolution was ambiguous.'
      return
    }
  }

  if (!winner && (mode === 'prefer-largest' || mode === 'prefer-known-md5-then-largest')) {
    if (sourceSize === existingSize || sourceSize === undefined || existingSize === undefined) {
      action.status = 'conflict'
      action.reason =
        'Planned destination collision cannot be resolved because file sizes are unavailable or tied.'
      return
    }
    winner = sourceSize > existingSize ? action : existingAction
    reason = 'Planned flat destination collision will keep the largest source file.'
  }

  if (!winner && mode === 'prefer-flat') {
    winner = existingAction
    reason = 'Planned flat destination collision will keep the first planned flat source.'
  }

  if (!winner) {
    action.status = 'conflict'
    action.reason = 'Planned destination collision could not be resolved by the configured mode.'
    return
  }

  const loser = winner === action ? existingAction : action
  await markPlannedCollisionLoser({
    loser,
    loserSize: loser === action ? sourceSize : existingSize,
    winnerSize: winner === action ? sourceSize : existingSize,
    loserMd5: loser === action ? sourceMd5 : existingMd5,
    winnerMd5: winner === action ? sourceMd5 : existingMd5,
    mode,
    conflictDir,
    reason,
  })

  if (winner === action) {
    action.status = 'would-move-supplement'
    action.reason = 'Single-level flat leftover file won a planned destination collision.'
    plannedDestinations.add(normalizedDestination)
    plannedDestinationRegistry.set(normalizedDestination, action)
  }
}

async function findLegacyBundleDuplicateSource(
  candidatePaths: string[],
  destinationPath: string,
  libraryPath: string,
  bundleTitle: string,
  allBundleTitles: string[]
): Promise<string | undefined> {
  if (!(await pathExists(destinationPath))) {
    return undefined
  }
  const normalizedDestination = path.resolve(destinationPath).toLowerCase()
  for (const candidatePath of candidatePaths) {
    if (path.resolve(candidatePath).toLowerCase() === normalizedDestination) {
      continue
    }
    if (
      !isLegacyBundleSource(libraryPath, candidatePath, bundleTitle, allBundleTitles) ||
      !(await pathExists(candidatePath))
    ) {
      continue
    }
    if (await sameFileSize(candidatePath, destinationPath)) {
      return candidatePath
    }
  }
  return undefined
}

async function findFlatPublisherAliasDuplicateSource(
  candidatePaths: string[],
  destinationPath: string,
  config: AppConfig
): Promise<string | undefined> {
  if (!(await pathExists(destinationPath))) {
    return undefined
  }
  const normalizedDestination = path.resolve(destinationPath).toLowerCase()
  for (const candidatePath of candidatePaths) {
    if (path.resolve(candidatePath).toLowerCase() === normalizedDestination) {
      continue
    }
    if (
      !isFlatPublisherFamilyAliasSource(config, candidatePath, destinationPath) ||
      !(await pathExists(candidatePath))
    ) {
      continue
    }
    if (await sameFileSize(candidatePath, destinationPath)) {
      return candidatePath
    }
  }
  return undefined
}

async function pruneEmptyParents(startPath: string, stopPath: string): Promise<void> {
  let currentPath = path.dirname(startPath)
  const stop = path.resolve(stopPath).toLowerCase()

  while (path.resolve(currentPath).toLowerCase().startsWith(stop)) {
    if (path.resolve(currentPath).toLowerCase() === stop) {
      return
    }
    try {
      await rmdir(currentPath)
    } catch {
      return
    }
    currentPath = path.dirname(currentPath)
  }
}

function summarizeActions(
  actions: OrganizeAction[],
  options: {
    reads: ReadSummary
    dryRun: boolean
    ordersProcessed: number
    productsProcessed: number
    selectedCandidates: number
    reportPath?: string
  }
): OrganizeSummary {
  return {
    ...options,
    unverifiable: actions.filter((action) => action.status === 'unverifiable').length,
    alreadyCorrect: actions.filter((action) => action.status === 'already-correct').length,
    wouldMove: actions.filter((action) => action.status === 'would-move').length,
    moved: actions.filter((action) => action.status === 'moved').length,
    wouldMoveSupplement: actions.filter((action) => action.status === 'would-move-supplement')
      .length,
    movedSupplement: actions.filter((action) => action.status === 'moved-supplement').length,
    wouldRemoveDuplicate: actions.filter((action) => action.status === 'would-remove-duplicate')
      .length,
    removedDuplicate: actions.filter((action) => action.status === 'removed-duplicate').length,
    wouldRemoveEmptyFolder: actions.filter(
      (action) => action.status === 'would-remove-empty-folder'
    ).length,
    removedEmptyFolder: actions.filter((action) => action.status === 'removed-empty-folder').length,
    wouldResolveConflict: actions.filter((action) => action.status === 'would-resolve-conflict')
      .length,
    resolvedConflict: actions.filter((action) => action.status === 'resolved-conflict').length,
    wouldQuarantineConflict: actions.filter(
      (action) => action.status === 'would-quarantine-conflict'
    ).length,
    quarantinedConflict: actions.filter((action) => action.status === 'quarantined-conflict')
      .length,
    missing: actions.filter((action) => action.status === 'missing').length,
    untracked: actions.filter((action) => action.status === 'untracked').length,
    ambiguous: actions.filter((action) => action.status === 'ambiguous').length,
    conflicts: actions.filter((action) => action.status === 'conflict').length,
  }
}

function metadataCandidate(download: {
  filename: string
  platform: string
  fileSize?: number
  md5?: string
}): WebDownloadCandidate {
  return {
    filename: download.filename,
    platform: download.platform,
    url: '',
    fileSize: download.fileSize,
    md5: download.md5,
  }
}

function buildPublisherFoldersByProduct(
  orders: Array<{ bundleTitle: string; products: Array<{ productTitle: string }> }>,
  enrichedMetadata?: EnrichedMetadataData,
  publisherFolderCandidates: string[] = []
): Map<string, FlatPublisherSelection> {
  const publisherVariantsByFamily = new Map<
    string,
    Map<string, { folder: string; count: number }>
  >()
  const inferredPublishersByOrder = new Map<string, { familyKey: string; folder: string }>()
  const enrichedPublishersByOrder = new Map<
    string,
    Map<string, { folder: string; count: number }>
  >()

  for (const order of orders) {
    const publisherFolder = inferPublisherFolder(order.bundleTitle, publisherFolderCandidates)
    const familyKey = normalizePublisherFamilyKey(publisherFolder)
    const variants = publisherVariantsByFamily.get(familyKey) ?? new Map()
    const variantKey = normalizeFlatPublisherKey(publisherFolder)
    const current = variants.get(variantKey) ?? { folder: publisherFolder, count: 0 }
    current.count += 1
    variants.set(variantKey, current)
    publisherVariantsByFamily.set(familyKey, variants)
    inferredPublishersByOrder.set(order.bundleTitle, { familyKey, folder: publisherFolder })

    for (const product of order.products) {
      const enrichedPublisher = getEnrichedPublisherForProduct(
        enrichedMetadata,
        product.productTitle
      )
      if (!enrichedPublisher) {
        continue
      }
      const enrichedPublisherKey = normalizePublisherFamilyKey(enrichedPublisher)
      if (!enrichedPublisherKey || enrichedPublisherKey === 'humble') {
        continue
      }
      const variants = publisherVariantsByFamily.get(enrichedPublisherKey) ?? new Map()
      const variantKey = normalizeFlatPublisherKey(enrichedPublisher)
      const currentVariant = variants.get(variantKey) ?? { folder: enrichedPublisher, count: 0 }
      currentVariant.count += 1
      variants.set(variantKey, currentVariant)
      publisherVariantsByFamily.set(enrichedPublisherKey, variants)

      const enrichedPublishers = enrichedPublishersByOrder.get(order.bundleTitle) ?? new Map()
      const current = enrichedPublishers.get(enrichedPublisherKey) ?? {
        folder: enrichedPublisher,
        count: 0,
      }
      current.count += 1
      enrichedPublishers.set(enrichedPublisherKey, current)
      enrichedPublishersByOrder.set(order.bundleTitle, enrichedPublishers)
    }
  }

  const canonicalPublisherByFamily = new Map<string, string>()
  for (const [familyKey, variants] of publisherVariantsByFamily) {
    const ranked = [...variants.values()].sort((left, right) => {
      if (variants.size > 1) {
        const lengthDifference = left.folder.length - right.folder.length
        if (lengthDifference !== 0) {
          return lengthDifference
        }
      }
      const countDifference = right.count - left.count
      if (countDifference !== 0) {
        return countDifference
      }
      return left.folder.localeCompare(right.folder)
    })
    canonicalPublisherByFamily.set(familyKey, ranked[0]?.folder ?? 'humble')
  }

  const publishersByProduct = new Map<string, Map<string, { folder: string; count: number }>>()

  for (const order of orders) {
    const inferredPublisher = inferredPublishersByOrder.get(order.bundleTitle)
    const publisherKey = inferredPublisher?.familyKey ?? normalizeFlatPublisherKey('humble')
    const publisherFolder =
      (inferredPublisher && canonicalPublisherByFamily.get(inferredPublisher.familyKey)) ?? 'humble'
    const dominantEnrichedPublisher = dominantPublisherForOrder(
      enrichedPublishersByOrder.get(order.bundleTitle)
    )
    for (const product of order.products) {
      const productKey = normalizeFlatProductKey(product.productTitle)
      if (!productKey) {
        continue
      }
      const enrichedPublisher = getEnrichedPublisherForProduct(
        enrichedMetadata,
        product.productTitle
      )
      if (enrichedPublisher) {
        const enrichedPublisherKey = normalizePublisherFamilyKey(enrichedPublisher)
        const publishers = publishersByProduct.get(productKey) ?? new Map()
        const current = publishers.get(enrichedPublisherKey) ?? {
          folder: canonicalPublisherByFamily.get(enrichedPublisherKey) ?? enrichedPublisher,
          count: 0,
        }
        current.count +=
          dominantEnrichedPublisher?.familyKey === enrichedPublisherKey &&
          dominantEnrichedPublisher.count >= 3
            ? 5
            : 3
        publishers.set(enrichedPublisherKey, current)
        publishersByProduct.set(productKey, publishers)
        continue
      }
      const publishers = publishersByProduct.get(productKey) ?? new Map()
      const current = publishers.get(publisherKey) ?? { folder: publisherFolder, count: 0 }
      current.count += 1
      publishers.set(publisherKey, current)
      publishersByProduct.set(productKey, publishers)
    }
  }

  const selectedPublishers = new Map<string, FlatPublisherSelection>()
  for (const [productKey, publishers] of publishersByProduct) {
    const ranked = [...publishers.entries()]
      .filter(([publisherKey]) => publisherKey !== 'humble')
      .sort((left, right) => right[1].count - left[1].count)
    const selected = ranked[0]
    selectedPublishers.set(productKey, {
      folder: selected?.[1].folder ?? 'humble',
      source: selected && selected[1].count >= 3 ? 'enriched' : 'inferred',
      dominantEnriched: selected ? selected[1].count >= 5 : false,
    })
  }

  return selectedPublishers
}

function dominantPublisherForOrder(
  publishers: Map<string, { folder: string; count: number }> | undefined
): { familyKey: string; folder: string; count: number } | undefined {
  if (!publishers) {
    return undefined
  }
  const ranked = [...publishers.entries()].sort((left, right) => right[1].count - left[1].count)
  const [first, second] = ranked
  if (!first || first[1].count < 3) {
    return undefined
  }
  if (second && first[1].count < second[1].count + 2) {
    return undefined
  }
  return {
    familyKey: first[0],
    folder: first[1].folder,
    count: first[1].count,
  }
}

function flatPlannedFileKey(
  routedCandidate: RoutedDownloadCandidate,
  productTitle: string,
  filename: string
): string {
  return [
    routedCandidate.library.name ?? path.resolve(routedCandidate.library.path).toLowerCase(),
    normalizeFlatProductKey(productTitle),
    filename.toLowerCase(),
  ].join('\0')
}

function shouldReserveFlatPlannedFile(action: OrganizeAction): boolean {
  return (
    action.status !== 'missing' && action.status !== 'conflict' && action.status !== 'ambiguous'
  )
}

async function findExistingFlatSeriesFolder(
  libraryPath: string,
  publisherFolder: string | undefined,
  productTitle: string
): Promise<string | undefined> {
  if (!publisherFolder) {
    return undefined
  }
  const publisherPath = path.join(libraryPath, publisherFolder)
  const seriesKey = normalizeFlatPublisherKey(inferSeriesFolder(productTitle))
  try {
    const entries = await readdir(publisherPath, { withFileTypes: true })
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .find((entryName) => normalizeFlatPublisherKey(entryName) === seriesKey)
  } catch {
    return undefined
  }
}

function getFlatSeriesFolderFromSource(
  libraryPath: string,
  publisherFolder: string,
  productTitle: string,
  sourcePath: string
): string | undefined {
  const publisherPath = path.join(libraryPath, publisherFolder)
  const relativePath = path.relative(publisherPath, sourcePath)
  if (relativePath === '' || relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
    return undefined
  }
  const [seriesFolder] = relativePath.split(path.sep)
  if (!seriesFolder) {
    return undefined
  }
  return normalizeFlatPublisherKey(seriesFolder) ===
    normalizeFlatPublisherKey(inferSeriesFolder(productTitle))
    ? seriesFolder
    : undefined
}

async function planOrganizeAction({
  cacheKey,
  routedCandidate,
  bundleTitle,
  productTitle,
  selected,
  trackMissing,
  requireSameExtension,
  scanPaths,
  inferredBundleFolder,
  config,
  cache,
  localDirectoryIndex,
  canonical,
  flat,
  publisherSelection,
  orders,
  allBundleTitles,
  resolveConflicts,
  conflictDir,
  plannedMovesBySource,
  plannedDestinations,
  canonicalDuplicateDecisions,
  moveReason,
  publisherFolderCandidates,
}: {
  cacheKey: string
  routedCandidate: RoutedDownloadCandidate
  bundleTitle: string
  productTitle: string
  selected: boolean
  trackMissing: boolean
  requireSameExtension: boolean
  scanPaths: string[]
  inferredBundleFolder?: LocalDirectoryIndex['topLevelDirectories'][number]
  config: AppConfig
  cache: CacheData
  localDirectoryIndex: LocalDirectoryIndex
  canonical: boolean
  flat: boolean
  publisherSelection?: FlatPublisherSelection
  orders: MetadataOrder[]
  allBundleTitles: string[]
  resolveConflicts: ConflictResolutionMode
  conflictDir?: string
  plannedMovesBySource: Map<string, string>
  plannedDestinations: Set<string>
  canonicalDuplicateDecisions?: Map<string, CanonicalDuplicateDecision>
  moveReason?: string
  publisherFolderCandidates: string[]
}): Promise<OrganizeAction | undefined> {
  const { candidate, library } = routedCandidate
  const destinationLibrary = flat ? { ...library, layout: 'flat' as const } : library
  const auditCandidatePaths = await buildAuditCandidatePaths(
    scanPaths,
    bundleTitle,
    productTitle,
    inferredBundleFolder?.path,
    publisherFolderCandidates,
    candidate.filename
  )
  const sourcePath = await findAuditFile(
    auditCandidatePaths,
    candidate.filename,
    config,
    localDirectoryIndex,
    inferredBundleFolder,
    routedCandidate.routing.fallback ? undefined : library,
    { allowEquivalentFormats: !requireSameExtension, allowGlobalAliasMatches: canonical }
  )

  if (
    requireSameExtension &&
    sourcePath &&
    getExtension(path.basename(sourcePath)) !== getExtension(candidate.filename)
  ) {
    return undefined
  }

  const sourceFilename = sourcePath ? path.basename(sourcePath) : undefined
  const resolvedPublisherFolder =
    flat && publisherSelection
      ? await resolveFlatPublisherFolder({
          libraryPath: library.path,
          selection: publisherSelection,
          bundleTitle,
          productTitle,
          sourcePath,
          publisherFolderCandidates,
        })
      : publisherSelection?.folder
  const stableSeriesFolder =
    flat && resolvedPublisherFolder
      ? (sourcePath &&
          getFlatSeriesFolderFromSource(
            library.path,
            resolvedPublisherFolder,
            productTitle,
            sourcePath
          )) ||
        (await findExistingFlatSeriesFolder(library.path, resolvedPublisherFolder, productTitle))
      : undefined
  const productFolder = buildLibraryProductFolder(
    destinationLibrary,
    bundleTitle,
    productTitle,
    resolvedPublisherFolder,
    stableSeriesFolder
  )
  const destinationFilename =
    (canonical || flat) &&
    sourceFilename &&
    !requireSameExtension &&
    sourceFilename.toLowerCase() !== candidate.filename.toLowerCase()
      ? sourceFilename
      : candidate.filename
  const destinationPath = path.join(productFolder, destinationFilename)

  const action: OrganizeAction = {
    cacheKey,
    filename: destinationFilename,
    bundleTitle,
    productTitle,
    expectedLibraryName: library.name,
    expectedLibraryPath: library.path,
    selected,
    sourcePath,
    destinationPath,
    expectedMd5: candidate.md5,
    status: 'missing',
  }

  if (!sourcePath) {
    if (!trackMissing) {
      return undefined
    }
    action.reason = 'Selected file was not found in configured scan roots.'
    return action
  }

  const normalizedSource = path.resolve(sourcePath).toLowerCase()
  const normalizedDestination = path.resolve(destinationPath).toLowerCase()
  const legacyDuplicateSource =
    flat && (await pathExists(destinationPath))
      ? await findLegacyBundleDuplicateSource(
          auditCandidatePaths,
          destinationPath,
          library.path,
          bundleTitle,
          allBundleTitles
        )
      : undefined
  const publisherAliasDuplicateSource =
    flat && !legacyDuplicateSource && (await pathExists(destinationPath))
      ? await findFlatPublisherAliasDuplicateSource(auditCandidatePaths, destinationPath, config)
      : undefined
  const duplicateSource = legacyDuplicateSource ?? publisherAliasDuplicateSource
  if (duplicateSource) {
    action.sourcePath = duplicateSource
    if (!(await planDuplicateOrConflict(action, resolveConflicts, conflictDir, orders))) {
      return action
    }
    action.status = 'would-remove-duplicate'
    action.reason = 'Flat destination already satisfies this duplicate source.'
    applyCanonicalDuplicateDecision({
      action,
      destinationLibrary,
      decisions: canonicalDuplicateDecisions,
    })
    plannedDestinations.add(normalizedDestination)
    return action
  }
  if (flat && normalizedSource !== normalizedDestination && (await pathExists(destinationPath))) {
    const crossLibrarySource = isCrossLibraryFlatSource(config, library, sourcePath)
    if (
      isLegacyBundleSource(library.path, sourcePath, bundleTitle, allBundleTitles) ||
      isFlatPublisherFamilyAliasSource(config, sourcePath, destinationPath) ||
      crossLibrarySource
    ) {
      if (!(await planDuplicateOrConflict(action, resolveConflicts, conflictDir, orders))) {
        return action
      }
      action.status = 'would-remove-duplicate'
      action.reason = crossLibrarySource
        ? 'Cross-library duplicate already satisfied by canonical destination.'
        : 'Flat destination already satisfies this duplicate source.'
      action.expectedLibraryPath =
        getContainingScanLibrary(config, sourcePath)?.path ?? action.expectedLibraryPath
      applyCanonicalDuplicateDecision({
        action,
        destinationLibrary,
        decisions: canonicalDuplicateDecisions,
      })
    } else {
      action.status = 'already-correct'
      action.reason = 'Flat destination already satisfies this file.'
    }
    plannedDestinations.add(normalizedDestination)
    return action
  }
  const plannedDestinationForSource = plannedMovesBySource.get(normalizedSource)
  if (plannedDestinationForSource === normalizedDestination) {
    return undefined
  }
  if (plannedDestinationForSource) {
    if (flat) {
      action.destinationPath = sourcePath
      action.status = 'already-correct'
      action.reason = 'Flat source already satisfies another duplicate candidate.'
      return action
    }
    action.status = 'conflict'
    action.reason = 'Source file is already planned for another candidate.'
    return action
  }
  if (normalizedSource === normalizedDestination && samePathExact(sourcePath, destinationPath)) {
    action.status = 'already-correct'
    plannedMovesBySource.set(normalizedSource, normalizedDestination)
    plannedDestinations.add(normalizedDestination)
    return action
  }
  if (canonical) {
    const sourceTopLevel = topLevelDirectoryName(library.path, sourcePath)
    const destinationTopLevel = topLevelDirectoryName(library.path, destinationPath)
    if (
      sourceTopLevel &&
      destinationTopLevel &&
      sourceTopLevel.toLowerCase() !== destinationTopLevel.toLowerCase() &&
      isHumbleBundleFolder(sourceTopLevel) &&
      isHumbleBundleFolder(destinationTopLevel)
    ) {
      action.status = 'conflict'
      action.reason = 'Source file is already inside another canonical Humble bundle folder.'
      return action
    }
  }
  if (!canonical && !flat && isPathInside(path.resolve(library.path), path.resolve(sourcePath))) {
    action.status = 'already-correct'
    action.reason = 'File is already inside the routed library.'
    return action
  }
  if (getExtension(path.basename(sourcePath)) !== getExtension(destinationFilename)) {
    const transformEntry = findPdfCbzEntryByCbzPath(cache, sourcePath)
    if (
      transformEntry &&
      getExtension(candidate.filename) === 'pdf' &&
      isPdfCbzTransformForSource(transformEntry, cacheKey)
    ) {
      action.status = 'already-correct'
      action.reason = 'Generated CBZ transform already satisfies the selected PDF.'
      return action
    }
    action.status = 'conflict'
    action.reason =
      'Matched local file uses a different extension; organize will not rename formats.'
    return action
  }
  if (plannedDestinations.has(normalizedDestination)) {
    if (flat) {
      action.status = 'already-correct'
      action.reason = 'Flat destination is already planned by another duplicate candidate.'
      return action
    }
    action.status = 'conflict'
    action.reason = 'Destination file is already planned for another candidate.'
    return action
  }
  if (normalizedSource !== normalizedDestination && (await pathExists(destinationPath))) {
    action.status = 'conflict'
    action.reason = 'Destination file already exists.'
    return action
  }

  action.status = 'would-move'
  action.reason = moveReason
  plannedMovesBySource.set(normalizedSource, normalizedDestination)
  plannedDestinations.add(normalizedDestination)
  return action
}

function getLibraryKey(library: ScanLibraryConfig): string {
  return library.name ?? library.path
}

function getLibraryMedia(library: ScanLibraryConfig): MediaKind | undefined {
  const value = `${library.name ?? ''} ${library.path}`.toLowerCase()
  if (/\bmanga\b/.test(value) || /(?:^|[/\\])manga(?:[/\\]|$)/.test(value)) {
    return 'manga'
  }
  if (/\bcomics?\b/.test(value) || /(?:^|[/\\])comics?(?:[/\\]|$)/.test(value)) {
    return 'comics'
  }
  if (/\bbooks?\b/.test(value) || /(?:^|[/\\])books?(?:[/\\]|$)/.test(value)) {
    return 'books'
  }
  return undefined
}

function getSingleSelectedLibraryForAlternate(
  selected: RoutedDownloadCandidate[],
  candidate: WebDownloadCandidate
): ScanLibraryConfig | undefined {
  const libraries = new Map<string, ScanLibraryConfig>()
  for (const routedCandidate of selected) {
    const library = routedCandidate.library
    if (!shouldDownloadExtension(candidate.filename, library)) {
      continue
    }
    libraries.set(getLibraryKey(library), library)
  }
  return libraries.size === 1 ? [...libraries.values()][0] : undefined
}

function inheritSelectedProductLibrary(
  routedCandidate: RoutedDownloadCandidate,
  library: ScanLibraryConfig
): RoutedDownloadCandidate {
  return {
    ...routedCandidate,
    library,
    routing: {
      ...routedCandidate.routing,
      libraryName: library.name,
      libraryPath: library.path,
    },
  }
}

async function applyOrganizeActions(
  actions: OrganizeAction[],
  onProgress?: (message: string) => void
): Promise<void> {
  const moves = actions.filter(
    (action) => action.status === 'would-move' || action.status === 'would-move-supplement'
  )
  const duplicateRemovals = actions.filter((action) => action.status === 'would-remove-duplicate')
  const emptyFolderRemovals = actions.filter(
    (action) => action.status === 'would-remove-empty-folder'
  )
  const conflictResolutions = actions.filter(
    (action) =>
      action.status === 'would-resolve-conflict' || action.status === 'would-quarantine-conflict'
  )
  let index = 0
  for (const action of moves) {
    const finalStatus = action.status === 'would-move-supplement' ? 'moved-supplement' : 'moved'
    index += 1
    if (!action.sourcePath) {
      action.status = 'conflict'
      action.reason = 'Move action is missing a source path.'
      continue
    }
    onProgress?.(`Moving ${index}/${moves.length}: ${action.filename}`)
    if (!(await pathExists(action.sourcePath))) {
      action.status = 'conflict'
      action.reason = 'Source file is missing.'
      continue
    }
    if (
      (await pathExists(action.destinationPath)) &&
      !samePath(action.sourcePath, action.destinationPath)
    ) {
      action.status = 'conflict'
      action.reason = 'Destination file already exists.'
      continue
    }
    try {
      await moveFile(action.sourcePath, action.destinationPath)
      await pruneEmptyParents(
        action.sourcePath,
        action.expectedLibraryPath ?? path.dirname(action.sourcePath)
      )
      action.status = finalStatus
    } catch (error) {
      action.status = 'conflict'
      action.reason = error instanceof Error ? error.message : String(error)
    }
  }

  index = 0
  for (const action of duplicateRemovals) {
    index += 1
    if (!action.sourcePath) {
      action.status = 'conflict'
      action.reason = 'Duplicate removal is missing a source path.'
      continue
    }
    onProgress?.(`Removing duplicate ${index}/${duplicateRemovals.length}: ${action.filename}`)
    if (!(await pathExists(action.sourcePath))) {
      action.status = 'removed-duplicate'
      continue
    }
    if (!(await pathExists(action.destinationPath))) {
      action.status = 'conflict'
      action.reason = 'Flat destination is missing.'
      continue
    }
    try {
      const checkSource = await guardFile(action.sourcePath)
      const checkKeeper = await guardFile(action.destinationPath)
      if (!(await sameFileContent(action.sourcePath, action.destinationPath))) {
        action.status = 'conflict'
        action.reason = 'Duplicate no longer matches the destination.'
        continue
      }
      await checkSource()
      await checkKeeper()
      await rm(action.sourcePath, { force: true })
      await pruneEmptyParents(
        action.sourcePath,
        action.expectedLibraryPath ?? path.dirname(action.sourcePath)
      )
      action.status = 'removed-duplicate'
    } catch (error) {
      action.status = 'conflict'
      action.reason = error instanceof Error ? error.message : String(error)
    }
  }

  index = 0
  for (const action of conflictResolutions) {
    index += 1
    if (!action.sourcePath || !action.conflict?.action) {
      action.status = 'conflict'
      action.reason = 'Conflict resolution action is incomplete.'
      continue
    }
    onProgress?.(`Resolving conflict ${index}/${conflictResolutions.length}: ${action.filename}`)
    try {
      const { sourceSize, destinationSize, sourceMd5, destinationMd5 } = action.conflict
      const checkSource = await guardFile(action.sourcePath)
      const checkDestination = await guardFile(action.destinationPath)
      if (
        sourceSize === undefined ||
        destinationSize === undefined ||
        (await fileSize(action.sourcePath)) !== sourceSize ||
        (await fileSize(action.destinationPath)) !== destinationSize ||
        !sourceMd5 ||
        !destinationMd5 ||
        (await fileMd5(action.sourcePath)) !== sourceMd5 ||
        (await fileMd5(action.destinationPath)) !== destinationMd5
      ) {
        throw new Error('Conflict files changed or disappeared after planning.')
      }
      await checkSource()
      await checkDestination()
      if (action.conflict.action === 'quarantine-source') {
        if (!action.conflict.quarantinePath) {
          action.status = 'conflict'
          action.reason = 'Conflict quarantine path is missing.'
          continue
        }
        if (await pathExists(action.conflict.quarantinePath)) {
          action.status = 'conflict'
          action.reason = 'Conflict quarantine destination already exists.'
          continue
        }
        await moveFile(action.sourcePath, action.conflict.quarantinePath)
        await pruneEmptyParents(
          action.sourcePath,
          action.expectedLibraryPath ?? path.dirname(action.sourcePath)
        )
        action.status = 'quarantined-conflict'
        continue
      }

      if (action.conflict.action === 'replace-destination') {
        await replaceVerified(
          action.sourcePath,
          action.destinationPath,
          action.conflict.quarantinePath
        )
      } else {
        await rm(action.sourcePath, { force: false })
        action.reason ??= 'Kept the selected destination and removed the losing source.'
      }
      await pruneEmptyParents(
        action.sourcePath,
        action.expectedLibraryPath ?? path.dirname(action.sourcePath)
      )
      action.status = action.conflict.quarantinePath ? 'quarantined-conflict' : 'resolved-conflict'
    } catch (error) {
      action.status = 'conflict'
      action.reason = error instanceof Error ? error.message : String(error)
    }
  }

  index = 0
  for (const action of emptyFolderRemovals) {
    index += 1
    if (!action.sourcePath) {
      action.status = 'conflict'
      action.reason = 'Empty folder removal is missing a path.'
      continue
    }
    onProgress?.(`Removing empty folder ${index}/${emptyFolderRemovals.length}: ${action.filename}`)
    try {
      await rmdir(action.sourcePath)
      action.status = 'removed-empty-folder'
    } catch (error) {
      if (error instanceof Error && 'code' in error) {
        if (error.code === 'ENOENT') {
          action.status = 'removed-empty-folder'
          continue
        }
        if (error.code === 'ENOTEMPTY') {
          action.status = 'already-correct'
          action.reason = 'Folder is no longer empty; cleanup skipped.'
          continue
        }
      }
      action.status = 'conflict'
      action.reason = error instanceof Error ? error.message : String(error)
    }
  }
}

function getOrderIdFromCacheKey(cacheKey: string): string | undefined {
  const separatorIndex = cacheKey.indexOf(':')
  return separatorIndex === -1 ? undefined : cacheKey.slice(0, separatorIndex)
}

function getFlatPathParts(
  libraryPath: string,
  canonicalPath: string,
  bundleTitle: string,
  productTitle: string
): { publisher: string; series: string } {
  const relativePath = path.relative(libraryPath, canonicalPath)
  if (!relativePath.startsWith('..') && !path.isAbsolute(relativePath)) {
    const [publisher, series] = relativePath.split(path.sep)
    if (publisher && series) {
      return { publisher, series }
    }
  }
  return {
    publisher: inferPublisherFolder(bundleTitle),
    series: inferSeriesFolder(productTitle),
  }
}

function getConfiguredFlatPublisherForPath(
  config: AppConfig,
  filePath: string
): { library: ScanLibraryConfig; publisherFolder: string } | undefined {
  for (const library of config.scanLibraries) {
    const publisherFolder = topLevelDirectoryName(library.path, filePath)
    if (!publisherFolder || publisherFolder.toLowerCase() === 'humble') {
      continue
    }
    if (isHumbleBundleFolder(publisherFolder)) {
      continue
    }
    return { library, publisherFolder }
  }
  return undefined
}

function isFlatPublisherFamilyAliasSource(
  config: AppConfig,
  sourcePath: string,
  destinationPath: string
): boolean {
  const source = getConfiguredFlatPublisherForPath(config, sourcePath)
  const destination = getConfiguredFlatPublisherForPath(config, destinationPath)
  if (!source || !destination) {
    return false
  }
  if (
    samePath(source.library.path, destination.library.path) &&
    source.publisherFolder.toLowerCase() === destination.publisherFolder.toLowerCase()
  ) {
    return false
  }
  return (
    normalizePublisherFamilyKey(source.publisherFolder) ===
    normalizePublisherFamilyKey(destination.publisherFolder)
  )
}

function getContainingScanLibrary(
  config: AppConfig,
  candidatePath: string
): ScanLibraryConfig | undefined {
  return config.scanLibraries
    .filter((library) => isPathInside(path.resolve(library.path), path.resolve(candidatePath)))
    .sort((left, right) => right.path.length - left.path.length)[0]
}

function isCrossLibraryFlatSource(
  config: AppConfig,
  destinationLibrary: ScanLibraryConfig,
  sourcePath: string
): boolean {
  const sourceLibrary = getContainingScanLibrary(config, sourcePath)
  return sourceLibrary !== undefined && !samePath(sourceLibrary.path, destinationLibrary.path)
}

function mediaClassificationMoveReason(
  routedCandidate: RoutedDownloadCandidate
): string | undefined {
  const signals = routedCandidate.routing.mediaClassification?.signals ?? []
  if (signals.some((signal) => signal.startsWith('comics:graphic-novel'))) {
    return 'Graphic novel signal selected Comics.'
  }
  if (signals.includes('comics:one-shot:8')) {
    return 'One-shot signal selected Comics.'
  }
  return undefined
}

type MetadataOrder = Awaited<ReturnType<typeof loadMetadata>>['orders'][string]
type MetadataProduct = MetadataOrder['products'][number]

type CanonicalDuplicateDecision =
  | {
      type: 'canonical'
      libraryKey: string
      media: MediaKind
    }
  | {
      type: 'ambiguous'
    }

function mediaScoreFromSignal(signal: string, media: MediaKind): number {
  const prefix = `${media}:`
  if (!signal.startsWith(prefix)) {
    return 0
  }
  const score = Number(signal.slice(prefix.length).split(':').at(-1))
  return Number.isFinite(score) ? score : 0
}

function scoreDuplicateCanonicalEvidence(
  routedCandidate: RoutedDownloadCandidate,
  bundleTitle: string
): MediaScore {
  const scores = emptyMediaScore()
  const classification = routedCandidate.routing.mediaClassification
  if (classification) {
    for (const media of mediaKinds) {
      scores[media] += classification.scores[media]
    }
    for (const signal of classification.signals) {
      if (signal.includes(':publisher-focused-tendency:')) {
        for (const media of mediaKinds) {
          scores[media] += mediaScoreFromSignal(signal, media)
        }
      }
    }
  }

  const libraryMedia = getLibraryMedia(routedCandidate.library)
  if (libraryMedia) {
    scores[libraryMedia] += 1
  }
  if (inferPublisherFocusedFolder(bundleTitle)) {
    const focusedPublisherScores = classification?.publisher?.scores
    if (focusedPublisherScores) {
      const rankedPublisherScores = mediaKinds
        .map((media) => ({ media, score: focusedPublisherScores[media] }))
        .sort((left, right) => right.score - left.score)
      if (
        rankedPublisherScores[0] &&
        rankedPublisherScores[0].score > 0 &&
        rankedPublisherScores[0].score > (rankedPublisherScores[1]?.score ?? 0)
      ) {
        scores[rankedPublisherScores[0].media] += 8
      }
    }
  }
  return scores
}

function chooseDominantMedia(scores: MediaScore): MediaKind | undefined {
  const ranked = mediaKinds
    .map((media) => ({ media, score: scores[media] }))
    .sort((left, right) => right.score - left.score)
  return ranked[0] && ranked[0].score > 0 && ranked[0].score > (ranked[1]?.score ?? 0)
    ? ranked[0].media
    : undefined
}

function buildCanonicalDuplicateDecisions({
  orders,
  config,
  publisherMediaScores,
  publisherFolderCandidates,
}: {
  orders: MetadataOrder[]
  config: AppConfig
  publisherMediaScores: Map<string, MediaScore>
  publisherFolderCandidates: string[]
}): Map<string, CanonicalDuplicateDecision> {
  const groups = new Map<
    string,
    Array<{
      order: MetadataOrder
      product: MetadataProduct
      download: MetadataProduct['downloads'][number]
    }>
  >()

  for (const order of orders) {
    for (const product of order.products) {
      for (const download of product.downloads) {
        const identity = duplicateIdentity(download.filename, download.md5)
        if (!identity) {
          continue
        }
        const matches = groups.get(identity) ?? []
        matches.push({ order, product, download })
        groups.set(identity, matches)
      }
    }
  }

  const decisions = new Map<string, CanonicalDuplicateDecision>()
  for (const [identity, matches] of groups) {
    if (matches.length < 2) {
      continue
    }

    const scores = emptyMediaScore()
    const librariesByMedia = new Map<MediaKind, ScanLibraryConfig>()
    const routedLibraryKeys = new Set<string>()
    for (const { order, product, download } of matches) {
      const [routedCandidate] = selectRoutedDownloadCandidates(
        [metadataCandidate(download)],
        config,
        {
          bundleTitle: order.bundleTitle,
          productTitle: product.productTitle,
          publisherMediaScores,
          publisherFolderCandidates,
        }
      )
      if (!routedCandidate) {
        continue
      }
      routedLibraryKeys.add(getLibraryKey(routedCandidate.library))
      const libraryMedia = getLibraryMedia(routedCandidate.library)
      if (libraryMedia && !librariesByMedia.has(libraryMedia)) {
        librariesByMedia.set(libraryMedia, routedCandidate.library)
      }
      const evidence = scoreDuplicateCanonicalEvidence(routedCandidate, order.bundleTitle)
      for (const media of mediaKinds) {
        scores[media] += evidence[media]
      }
    }

    if (routedLibraryKeys.size < 2) {
      continue
    }

    const dominantMedia = chooseDominantMedia(scores)
    const canonicalLibrary = dominantMedia ? librariesByMedia.get(dominantMedia) : undefined
    decisions.set(
      identity,
      dominantMedia && canonicalLibrary
        ? {
            type: 'canonical',
            libraryKey: getLibraryKey(canonicalLibrary),
            media: dominantMedia,
          }
        : { type: 'ambiguous' }
    )
  }

  return decisions
}

function applyCanonicalDuplicateDecision({
  action,
  destinationLibrary,
  decisions,
}: {
  action: OrganizeAction
  destinationLibrary: ScanLibraryConfig
  decisions?: Map<string, CanonicalDuplicateDecision>
}): void {
  if (action.status !== 'would-remove-duplicate') {
    return
  }
  const identity = duplicateIdentity(action.filename, action.expectedMd5)
  const decision = identity ? decisions?.get(identity) : undefined
  if (!decision) {
    return
  }
  if (decision.type === 'ambiguous') {
    action.status = 'ambiguous'
    action.reason = 'Duplicate identity has ambiguous canonical routed library.'
    return
  }
  if (decision.libraryKey !== getLibraryKey(destinationLibrary)) {
    action.status = 'already-correct'
    action.reason = `Duplicate identity canonicalizes to ${decision.media}; preserving canonical copy.`
  }
}

function filenameStem(filename: string): string {
  return path.basename(filename, path.extname(filename)).toLowerCase()
}

function collectKnownConflictMd5s(action: OrganizeAction, orders: MetadataOrder[]): Set<string> {
  const md5s = new Set<string>()
  if (action.expectedMd5) {
    md5s.add(action.expectedMd5)
  }
  const productKey = normalizeFlatProductKey(action.productTitle)
  const actionFilename = action.filename.toLowerCase()
  const actionStem = filenameStem(action.filename)
  if (!productKey || (!actionFilename && !actionStem)) {
    return md5s
  }

  for (const order of orders) {
    for (const product of order.products) {
      if (normalizeFlatProductKey(product.productTitle) !== productKey) {
        continue
      }
      for (const download of product.downloads) {
        if (!download.md5) {
          continue
        }
        const downloadFilename = download.filename.toLowerCase()
        if (downloadFilename === actionFilename || filenameStem(download.filename) === actionStem) {
          md5s.add(download.md5)
        }
      }
    }
  }
  return md5s
}

function findMetadataProductTitleForFilename(
  filename: string,
  orders: MetadataOrder[]
): string | undefined {
  const sourceStem = filenameStem(filename)
  if (!sourceStem) {
    return undefined
  }
  const matches = new Set<string>()
  for (const order of orders) {
    for (const product of order.products) {
      if (product.downloads.some((download) => filenameStem(download.filename) === sourceStem)) {
        matches.add(product.productTitle)
      }
    }
  }
  return matches.size === 1 ? [...matches][0] : undefined
}

type MetadataDownloadMatch = {
  order: MetadataOrder
  product: MetadataProduct
  download: MetadataProduct['downloads'][number]
}

type FlatLeftoverMatchKind = 'exact' | 'stem' | 'legacy-stem'

type FlatLeftoverMatchResult =
  | {
      type: 'matched'
      match: MetadataDownloadMatch
      exact: boolean
      matchKind: FlatLeftoverMatchKind
    }
  | { type: 'untracked' }
  | { type: 'ambiguous'; productTitles: string[] }

const suspiciousAllCapsFolderPattern = /^[\d !#&'()+,.:;A-Z[\]_-]+$/

function normalizedFilenameStem(filename: string): string {
  return filenameStem(filename)
    .replace(/\s+\(\d+\)$/, '')
    .replace(/[\s_-]+v\d+$/i, '')
}

function legacyHumbleArchiveStem(filename: string): string {
  const stem = normalizedFilenameStem(filename)
    .replace(/[\s_-]+\d{9,}$/, '')
    .replaceAll(/[^\da-z]+/g, '_')
  const tokens = stem.split('_').filter(Boolean)
  const normalizedTokens: string[] = []
  for (const token of tokens) {
    if (/^\d{9,}$/.test(token)) {
      continue
    }
    if (/^(azw3|cbz|epub|mobi|pdf|prc|zip)$/.test(token)) {
      continue
    }
    const volumeMatch = token.match(/^(?:s?vol(?:ume)?|v)0*(\d+)$/)
    normalizedTokens.push(volumeMatch ? `vol${Number(volumeMatch[1])}` : token)
  }
  return normalizedTokens.join('')
}

function shouldScanSingleLevelFlatLeftoverFolder({
  folderName,
  directFileCount,
  childDirectoryCount,
  publisherFolderCandidates,
}: {
  folderName: string
  directFileCount: number
  childDirectoryCount: number
  publisherFolderCandidates: string[]
}): boolean {
  if (/bundle/i.test(folderName)) {
    return true
  }
  const folderFamilyKey = normalizePublisherFamilyKey(folderName)
  const nonSelfPublisherCandidates = publisherFolderCandidates.filter(
    (candidate) => normalizePublisherFamilyKey(candidate) !== folderFamilyKey
  )
  if (inferPublisherFolder(folderName, nonSelfPublisherCandidates) !== 'humble') {
    return true
  }
  if (!suspiciousAllCapsFolderPattern.test(folderName)) {
    return false
  }
  if (childDirectoryCount > 0) {
    return false
  }
  return directFileCount > 0
}

function findMetadataDownloadForFlatLeftover(
  filename: string,
  orders: MetadataOrder[]
): FlatLeftoverMatchResult {
  const localFilename = filename.toLowerCase()
  const localStem = normalizedFilenameStem(filename)
  const localLegacyStem = legacyHumbleArchiveStem(filename)
  const exactMatches: MetadataDownloadMatch[] = []
  const stemMatches: MetadataDownloadMatch[] = []
  const legacyStemMatches: MetadataDownloadMatch[] = []

  for (const order of orders) {
    for (const product of order.products) {
      for (const download of product.downloads) {
        const downloadFilename = download.filename.toLowerCase()
        const match = { order, product, download }
        if (downloadFilename === localFilename) {
          exactMatches.push(match)
        }
        if (normalizedFilenameStem(download.filename) === localStem) {
          stemMatches.push(match)
        }
        if (localLegacyStem && legacyHumbleArchiveStem(download.filename) === localLegacyStem) {
          legacyStemMatches.push(match)
        }
      }
    }
  }

  if (exactMatches.length > 0) {
    return selectMetadataDownloadMatch(exactMatches, 'exact')
  }
  if (stemMatches.length > 0) {
    return selectMetadataDownloadMatch(stemMatches, 'stem')
  }
  return selectMetadataDownloadMatch(legacyStemMatches, 'legacy-stem')
}

function selectMetadataDownloadMatch(
  matches: MetadataDownloadMatch[],
  matchKind: FlatLeftoverMatchKind
): FlatLeftoverMatchResult {
  if (matches.length === 0) {
    return { type: 'untracked' }
  }
  const matchesByProduct = new Map<string, MetadataDownloadMatch[]>()
  for (const match of matches) {
    const key = normalizeFlatProductKey(match.product.productTitle)
    const productMatches = matchesByProduct.get(key) ?? []
    productMatches.push(match)
    matchesByProduct.set(key, productMatches)
  }
  if (matchesByProduct.size !== 1) {
    return {
      type: 'ambiguous',
      productTitles: [...matchesByProduct.values()]
        .map((productMatches) => productMatches[0]?.product.productTitle)
        .filter((productTitle): productTitle is string => productTitle !== undefined)
        .sort(),
    }
  }
  const productMatches = [...matchesByProduct.values()][0] ?? []
  return {
    type: 'matched',
    match: productMatches[0] as MetadataDownloadMatch,
    exact: matchKind === 'exact',
    matchKind,
  }
}

function inferUntrackedFlatLeftoverPublisher(
  folderName: string,
  order: MetadataOrder | undefined,
  publisherFolderCandidates: string[]
): string {
  const inferredPublisher = inferPublisherFolder(
    order?.bundleTitle ?? folderName,
    publisherFolderCandidates
  )
  return inferredPublisher === 'humble' ? cleanName(folderName) || 'humble' : inferredPublisher
}

function findMetadataDownloadForOrderFlatLeftover(
  filename: string,
  order: MetadataOrder,
  orders: MetadataOrder[]
): FlatLeftoverMatchResult {
  const orderMatch = findMetadataDownloadForFlatLeftover(filename, [order])
  return orderMatch.type === 'matched'
    ? orderMatch
    : findMetadataDownloadForFlatLeftover(filename, orders)
}

function metadataFolderKey(title: string): string {
  return cleanName(title).toLowerCase()
}

function findMetadataOrderForFolder(
  folderName: string,
  orders: MetadataOrder[],
  allBundleTitles: string[]
): MetadataOrder | undefined {
  const exactMatches = orders.filter(
    (order) => metadataFolderKey(order.bundleTitle) === metadataFolderKey(folderName)
  )
  if (exactMatches.length === 1) {
    return exactMatches[0]
  }
  const similarMatches = orders.filter((order) => hasSimilarTitle(folderName, order.bundleTitle))
  return similarMatches.length === 1 &&
    isMetadataBundleFolder(folderName, similarMatches[0].bundleTitle, allBundleTitles)
    ? similarMatches[0]
    : undefined
}

function findMetadataProductForFolder(
  folderName: string,
  products: MetadataProduct[]
): MetadataProduct | undefined {
  const exactMatches = products.filter(
    (product) => metadataFolderKey(product.productTitle) === metadataFolderKey(folderName)
  )
  if (exactMatches.length === 1) {
    return exactMatches[0]
  }
  const similarMatches = products.filter((product) =>
    hasSimilarTitle(folderName, product.productTitle)
  )
  return similarMatches.length === 1 ? similarMatches[0] : undefined
}

async function collectFiles(directoryPath: string): Promise<string[]> {
  const files: string[] = []
  let entries
  try {
    entries = await readdir(directoryPath, { withFileTypes: true })
  } catch {
    return files
  }
  for (const entry of entries) {
    const entryPath = path.join(directoryPath, entry.name)
    if (entry.isDirectory()) {
      files.push(...(await collectFiles(entryPath)))
      continue
    }
    if (entry.isFile()) {
      files.push(entryPath)
    }
  }
  return files
}

async function collectEmptyDirectories(directoryPath: string): Promise<string[]> {
  const emptyDirectories: string[] = []
  let entries
  try {
    entries = await readdir(directoryPath, { withFileTypes: true })
  } catch {
    return emptyDirectories
  }

  let hasFiles = false
  for (const entry of entries) {
    const entryPath = path.join(directoryPath, entry.name)
    if (entry.isDirectory()) {
      emptyDirectories.push(...(await collectEmptyDirectories(entryPath)))
      continue
    }
    if (entry.isFile()) {
      hasFiles = true
    }
  }

  const childDirectories = entries.filter((entry) => entry.isDirectory())
  const childEmptySet = new Set(emptyDirectories.map((entryPath) => path.resolve(entryPath)))
  const allChildDirectoriesEmpty = childDirectories.every((entry) =>
    childEmptySet.has(path.resolve(path.join(directoryPath, entry.name)))
  )
  if (!hasFiles && allChildDirectoriesEmpty) {
    emptyDirectories.push(directoryPath)
  }
  return emptyDirectories
}

function removesSourceFromPlan(action: OrganizeAction): boolean {
  return (
    action.status === 'would-move' ||
    action.status === 'would-move-supplement' ||
    action.status === 'would-remove-duplicate'
  )
}

async function planFlatEmptyFoldersFromPlannedActions({
  config,
  actions,
}: {
  config: AppConfig
  actions: OrganizeAction[]
}): Promise<void> {
  const plannedRemovedSources = new Set(
    actions
      .filter((action) => removesSourceFromPlan(action))
      .map((action) => action.sourcePath)
      .filter((sourcePath): sourcePath is string => sourcePath !== undefined)
      .map((sourcePath) => path.resolve(sourcePath).toLowerCase())
  )
  if (plannedRemovedSources.size === 0) {
    return
  }

  const existingEmptyFolders = new Set(
    actions
      .filter(
        (action) =>
          action.status === 'would-remove-empty-folder' || action.status === 'removed-empty-folder'
      )
      .map((action) => path.resolve(action.destinationPath).toLowerCase())
  )
  const becomeEmptyCache = new Map<string, boolean>()

  async function wouldBecomeEmpty(directoryPath: string, libraryPath: string): Promise<boolean> {
    const normalizedDirectory = path.resolve(directoryPath).toLowerCase()
    const cached = becomeEmptyCache.get(normalizedDirectory)
    if (cached !== undefined) {
      return cached
    }
    if (samePath(directoryPath, libraryPath)) {
      becomeEmptyCache.set(normalizedDirectory, false)
      return false
    }

    let entries
    try {
      entries = await readdir(directoryPath, { withFileTypes: true })
    } catch {
      becomeEmptyCache.set(normalizedDirectory, false)
      return false
    }

    for (const entry of entries) {
      const entryPath = path.join(directoryPath, entry.name)
      if (entry.isFile() && !plannedRemovedSources.has(path.resolve(entryPath).toLowerCase())) {
        becomeEmptyCache.set(normalizedDirectory, false)
        return false
      }
      if (entry.isDirectory() && !(await wouldBecomeEmpty(entryPath, libraryPath))) {
        becomeEmptyCache.set(normalizedDirectory, false)
        return false
      }
    }

    becomeEmptyCache.set(normalizedDirectory, true)
    return true
  }

  const candidateDirectories = new Set<string>()
  for (const action of actions.filter((plannedAction) => removesSourceFromPlan(plannedAction))) {
    if (!action.sourcePath) {
      continue
    }
    const sourceLibrary = getContainingScanLibrary(config, action.sourcePath)
    if (!sourceLibrary) {
      continue
    }
    let current = path.dirname(action.sourcePath)
    while (!samePath(current, sourceLibrary.path) && isPathInside(sourceLibrary.path, current)) {
      candidateDirectories.add(current)
      current = path.dirname(current)
    }
  }

  const sortedCandidates = [...candidateDirectories].sort(
    (left, right) => right.length - left.length
  )
  for (const directoryPath of sortedCandidates) {
    const normalizedDirectory = path.resolve(directoryPath).toLowerCase()
    if (existingEmptyFolders.has(normalizedDirectory)) {
      continue
    }
    const sourceLibrary = getContainingScanLibrary(config, directoryPath)
    if (!sourceLibrary || !(await wouldBecomeEmpty(directoryPath, sourceLibrary.path))) {
      continue
    }
    actions.push({
      cacheKey: `empty-planned:${normalizedDirectory}`,
      filename: path.basename(directoryPath),
      bundleTitle: 'Flat organize cleanup',
      productTitle: path.basename(directoryPath),
      expectedLibraryName: sourceLibrary.name,
      expectedLibraryPath: sourceLibrary.path,
      selected: false,
      destinationPath: directoryPath,
      status: 'would-remove-empty-folder',
      reason: 'Flat organize action would leave this managed folder empty.',
    })
    existingEmptyFolders.add(normalizedDirectory)
  }
}

function firstRoutedLibraryForProduct({
  config,
  order,
  product,
  fallbackLibrary,
  publisherMediaScores,
  publisherFolderCandidates,
}: {
  config: AppConfig
  order: MetadataOrder
  product: MetadataProduct
  fallbackLibrary: ScanLibraryConfig
  publisherMediaScores?: Map<string, MediaScore>
  publisherFolderCandidates: string[]
}): ScanLibraryConfig {
  const selected = selectRoutedDownloadCandidates(
    product.downloads.map((download) => metadataCandidate(download)),
    config,
    {
      bundleTitle: order.bundleTitle,
      productTitle: product.productTitle,
      publisherMediaScores,
      publisherFolderCandidates,
    }
  )
  return selected[0]?.library ?? fallbackLibrary
}

async function planSingleLevelFlatLeftovers({
  orders,
  config,
  actions,
  flatPublisherFoldersByProduct,
  plannedSources,
  plannedMovesBySource,
  plannedDestinations,
  plannedDestinationRegistry,
  resolveConflicts,
  conflictDir,
  publisherMediaScores,
  canonicalDuplicateDecisions,
  publisherFolderCandidates,
}: {
  orders: MetadataOrder[]
  config: AppConfig
  actions: OrganizeAction[]
  flatPublisherFoldersByProduct: Map<string, FlatPublisherSelection>
  plannedSources: Set<string>
  plannedMovesBySource: Map<string, string>
  plannedDestinations: Set<string>
  plannedDestinationRegistry: PlannedDestinationRegistry
  resolveConflicts: ConflictResolutionMode
  conflictDir?: string
  publisherMediaScores?: Map<string, MediaScore>
  canonicalDuplicateDecisions?: Map<string, CanonicalDuplicateDecision>
  publisherFolderCandidates: string[]
}): Promise<void> {
  for (const library of config.scanLibraries) {
    let topLevelEntries
    try {
      topLevelEntries = await readdir(library.path, { withFileTypes: true })
    } catch {
      continue
    }
    const canonicalPublisherByFamily = new Map<string, string>()
    for (const entry of topLevelEntries.filter((topLevelEntry) => topLevelEntry.isDirectory())) {
      if (entry.name.toLowerCase() === 'humble' || isHumbleBundleFolder(entry.name)) {
        continue
      }
      const familyKey = normalizePublisherFamilyKey(entry.name)
      if (!familyKey || familyKey === 'humble') {
        continue
      }
      const current = canonicalPublisherByFamily.get(familyKey)
      if (
        !current ||
        entry.name.length < current.length ||
        (entry.name.length === current.length && entry.name.localeCompare(current) < 0)
      ) {
        canonicalPublisherByFamily.set(familyKey, entry.name)
      }
    }

    for (const topLevelEntry of topLevelEntries.filter((entry) => entry.isDirectory())) {
      if (topLevelEntry.name.toLowerCase() === 'humble') {
        continue
      }
      const publisherFamilyKey = normalizePublisherFamilyKey(topLevelEntry.name)
      const canonicalPublisher = canonicalPublisherByFamily.get(publisherFamilyKey)
      if (canonicalPublisher && canonicalPublisher !== topLevelEntry.name) {
        continue
      }
      const topLevelPath = path.join(library.path, topLevelEntry.name)
      let childEntries
      try {
        childEntries = await readdir(topLevelPath, { withFileTypes: true })
      } catch {
        continue
      }
      if (
        !shouldScanSingleLevelFlatLeftoverFolder({
          folderName: topLevelEntry.name,
          directFileCount: childEntries.filter((entry) => entry.isFile()).length,
          childDirectoryCount: childEntries.filter((entry) => entry.isDirectory()).length,
          publisherFolderCandidates,
        })
      ) {
        continue
      }
      const topLevelOrder = findMetadataOrderForFolder(
        topLevelEntry.name,
        orders,
        orders.map((order) => order.bundleTitle)
      )

      for (const sourcePath of await collectFiles(topLevelPath)) {
        const normalizedSource = path.resolve(sourcePath).toLowerCase()
        if (plannedSources.has(normalizedSource)) {
          continue
        }
        const filename = path.basename(sourcePath)
        const matchResult = findMetadataDownloadForFlatLeftover(filename, orders)
        if (matchResult.type !== 'matched') {
          if (matchResult.type === 'untracked') {
            const inferredPublisher = inferPublisherFolder(
              topLevelEntry.name,
              publisherFolderCandidates
            )
            if (!topLevelOrder && inferredPublisher === 'humble') {
              actions.push({
                cacheKey: `flat-leftover:${normalizedSource}`,
                filename,
                bundleTitle: topLevelEntry.name,
                productTitle: 'Untracked flat leftover',
                expectedLibraryName: library.name,
                expectedLibraryPath: library.path,
                selected: false,
                sourcePath,
                destinationPath: sourcePath,
                status: 'untracked',
                reason: 'No metadata match for flat leftover file.',
              })
              plannedSources.add(normalizedSource)
              continue
            }
            const publisherFolder = inferUntrackedFlatLeftoverPublisher(
              topLevelEntry.name,
              topLevelOrder,
              publisherFolderCandidates
            )
            const destinationPath = path.join(
              buildLibraryProductFolder(
                { ...library, layout: 'flat' as const },
                topLevelEntry.name,
                'Extras',
                publisherFolder,
                'Extras'
              ),
              filename
            )
            const normalizedDestination = path.resolve(destinationPath).toLowerCase()
            if (normalizedSource === normalizedDestination) {
              plannedSources.add(normalizedSource)
              plannedMovesBySource.set(normalizedSource, normalizedDestination)
              plannedDestinations.add(normalizedDestination)
              continue
            }
            const action: OrganizeAction = {
              cacheKey: `flat-leftover:${normalizedSource}`,
              filename,
              bundleTitle: topLevelEntry.name,
              productTitle: 'Extras',
              expectedLibraryName: library.name,
              expectedLibraryPath: library.path,
              selected: false,
              sourcePath,
              destinationPath,
              status: 'would-move-supplement',
              reason: 'Untracked flat leftover file will be moved to flat Extras.',
            }
            if (await pathExists(destinationPath)) {
              if (
                await planDuplicateOrConflict(
                  action,
                  resolveConflicts,
                  conflictDir,
                  orders,
                  'Flat Extras destination exists but differs in file size.'
                )
              ) {
                action.status = 'would-remove-duplicate'
                action.reason = 'Flat Extras already satisfies this untracked leftover.'
              }
            } else if (plannedDestinations.has(normalizedDestination)) {
              const existingAction = plannedDestinationRegistry.get(normalizedDestination)
              if (existingAction) {
                await resolvePlannedDestinationCollision({
                  action,
                  existingAction,
                  plannedDestinations,
                  plannedDestinationRegistry,
                  mode: resolveConflicts,
                  conflictDir,
                  orders,
                })
              } else {
                action.status = 'conflict'
                action.reason = 'Destination file is already planned for another candidate.'
              }
            } else {
              plannedDestinations.add(normalizedDestination)
              plannedDestinationRegistry.set(normalizedDestination, action)
            }
            plannedSources.add(normalizedSource)
            plannedMovesBySource.set(normalizedSource, normalizedDestination)
            actions.push(action)
            continue
          }
          actions.push({
            cacheKey: `flat-leftover:${normalizedSource}`,
            filename,
            bundleTitle: topLevelEntry.name,
            productTitle:
              matchResult.type === 'ambiguous'
                ? 'Ambiguous flat leftover'
                : 'Untracked flat leftover',
            expectedLibraryName: library.name,
            expectedLibraryPath: library.path,
            selected: false,
            sourcePath,
            destinationPath: sourcePath,
            status: matchResult.type,
            reason:
              matchResult.type === 'ambiguous'
                ? `Flat leftover filename matches multiple products: ${matchResult.productTitles.join(', ')}.`
                : 'No metadata match for flat leftover file.',
          })
          plannedSources.add(normalizedSource)
          continue
        }

        const { order, product, download } = matchResult.match
        const localCandidate = metadataCandidate({
          ...download,
          filename,
          md5: matchResult.exact ? download.md5 : undefined,
        })
        const routedLibrary =
          selectRoutedDownloadCandidates([localCandidate], config, {
            bundleTitle: order.bundleTitle,
            productTitle: product.productTitle,
            publisherMediaScores,
            publisherFolderCandidates,
          })[0]?.library ??
          firstRoutedLibraryForProduct({
            config,
            order,
            product,
            fallbackLibrary: library,
            publisherMediaScores,
            publisherFolderCandidates,
          })
        const productKey = normalizeFlatProductKey(product.productTitle)
        const publisherSelection =
          flatPublisherFoldersByProduct.get(productKey) ??
          ({
            folder: inferPublisherFolder(order.bundleTitle, publisherFolderCandidates),
            source: 'inferred',
            dominantEnriched: false,
          } satisfies FlatPublisherSelection)
        const resolvedPublisherFolder = await resolveFlatPublisherFolder({
          libraryPath: routedLibrary.path,
          selection: publisherSelection,
          bundleTitle: order.bundleTitle,
          productTitle: product.productTitle,
          sourcePath,
          publisherFolderCandidates,
        })
        const stableSeriesFolder = await findExistingFlatSeriesFolder(
          routedLibrary.path,
          resolvedPublisherFolder,
          product.productTitle
        )
        const destinationPath = path.join(
          buildLibraryProductFolder(
            { ...routedLibrary, layout: 'flat' as const },
            order.bundleTitle,
            product.productTitle,
            resolvedPublisherFolder,
            stableSeriesFolder
          ),
          filename
        )
        const normalizedDestination = path.resolve(destinationPath).toLowerCase()
        if (normalizedSource === normalizedDestination) {
          plannedSources.add(normalizedSource)
          plannedMovesBySource.set(normalizedSource, normalizedDestination)
          plannedDestinations.add(normalizedDestination)
          continue
        }

        const action: OrganizeAction = {
          cacheKey: `flat-leftover:${normalizedSource}`,
          filename,
          bundleTitle: order.bundleTitle,
          productTitle: product.productTitle,
          expectedLibraryName: routedLibrary.name,
          expectedLibraryPath: library.path,
          selected: false,
          sourcePath,
          destinationPath,
          expectedMd5: matchResult.exact ? download.md5 : undefined,
          status: 'would-move-supplement',
          reason:
            samePath(routedLibrary.path, library.path) && matchResult.matchKind === 'exact'
              ? 'Single-level flat leftover file will be moved by metadata filename match.'
              : samePath(routedLibrary.path, library.path) && matchResult.matchKind === 'stem'
                ? 'Single-level flat leftover file will be moved by unique metadata stem match.'
                : samePath(routedLibrary.path, library.path)
                  ? 'Single-level flat leftover file will be moved by legacy Humble archive stem match.'
                  : 'Metadata-matched leftover routed to classified library.',
        }

        if (await pathExists(destinationPath)) {
          if (await planDuplicateOrConflict(action, resolveConflicts, conflictDir, orders)) {
            action.status = 'would-remove-duplicate'
            action.reason =
              routedLibrary.path === library.path
                ? 'Flat destination already satisfies this single-level leftover.'
                : 'Cross-library duplicate already satisfied by canonical destination.'
            applyCanonicalDuplicateDecision({
              action,
              destinationLibrary: routedLibrary,
              decisions: canonicalDuplicateDecisions,
            })
          }
        } else if (plannedDestinations.has(normalizedDestination)) {
          const existingAction = plannedDestinationRegistry.get(normalizedDestination)
          if (existingAction) {
            await resolvePlannedDestinationCollision({
              action,
              existingAction,
              plannedDestinations,
              plannedDestinationRegistry,
              mode: resolveConflicts,
              conflictDir,
              orders,
            })
          } else {
            action.status = 'conflict'
            action.reason = 'Destination file is already planned for another candidate.'
          }
        } else {
          plannedDestinations.add(normalizedDestination)
          plannedDestinationRegistry.set(normalizedDestination, action)
        }
        plannedSources.add(normalizedSource)
        plannedMovesBySource.set(normalizedSource, normalizedDestination)
        actions.push(action)
      }
    }
  }
}

async function planManagedHumbleFlatLeftovers({
  orders,
  config,
  actions,
  flatPublisherFoldersByProduct,
  plannedSources,
  plannedMovesBySource,
  plannedDestinations,
  plannedDestinationRegistry,
  resolveConflicts,
  conflictDir,
  publisherMediaScores,
  canonicalDuplicateDecisions,
  publisherFolderCandidates,
}: {
  orders: MetadataOrder[]
  config: AppConfig
  actions: OrganizeAction[]
  flatPublisherFoldersByProduct: Map<string, FlatPublisherSelection>
  plannedSources: Set<string>
  plannedMovesBySource: Map<string, string>
  plannedDestinations: Set<string>
  plannedDestinationRegistry: PlannedDestinationRegistry
  resolveConflicts: ConflictResolutionMode
  conflictDir?: string
  publisherMediaScores?: Map<string, MediaScore>
  canonicalDuplicateDecisions?: Map<string, CanonicalDuplicateDecision>
  publisherFolderCandidates: string[]
}): Promise<void> {
  for (const library of config.scanLibraries) {
    const humbleFolder = path.join(library.path, 'humble')
    if (!(await pathExists(humbleFolder))) {
      continue
    }

    for (const sourcePath of await collectFiles(humbleFolder)) {
      const normalizedSource = path.resolve(sourcePath).toLowerCase()
      if (plannedSources.has(normalizedSource)) {
        continue
      }

      const filename = path.basename(sourcePath)
      const matchResult = findMetadataDownloadForFlatLeftover(filename, orders)
      if (matchResult.type !== 'matched') {
        const sourceParent = path.basename(path.dirname(sourcePath))
        if (sourceParent.toLowerCase() === 'extras') {
          actions.push({
            cacheKey: `managed-flat-stale:${normalizedSource}`,
            filename,
            bundleTitle: 'Managed flat humble',
            productTitle: 'Untracked managed flat stale file',
            expectedLibraryName: library.name,
            expectedLibraryPath: library.path,
            selected: false,
            sourcePath,
            destinationPath: sourcePath,
            status: matchResult.type,
            reason:
              matchResult.type === 'ambiguous'
                ? `Managed flat stale filename matches multiple products: ${matchResult.productTitles.join(', ')}.`
                : 'No metadata match for managed flat stale file.',
          })
          plannedSources.add(normalizedSource)
        }
        continue
      }

      const { order, product, download } = matchResult.match
      const localCandidate = metadataCandidate({
        ...download,
        filename,
        md5: matchResult.exact ? download.md5 : undefined,
      })
      const routedLibrary =
        selectRoutedDownloadCandidates([localCandidate], config, {
          bundleTitle: order.bundleTitle,
          productTitle: product.productTitle,
          publisherMediaScores,
          publisherFolderCandidates,
        })[0]?.library ??
        firstRoutedLibraryForProduct({
          config,
          order,
          product,
          fallbackLibrary: library,
          publisherMediaScores,
          publisherFolderCandidates,
        })
      if (!shouldDownloadExtension(filename, routedLibrary)) {
        continue
      }

      const productKey = normalizeFlatProductKey(product.productTitle)
      const publisherSelection =
        flatPublisherFoldersByProduct.get(productKey) ??
        ({
          folder: inferPublisherFolder(order.bundleTitle, publisherFolderCandidates),
          source: 'inferred',
          dominantEnriched: false,
        } satisfies FlatPublisherSelection)
      const resolvedPublisherFolder = await resolveFlatPublisherFolder({
        libraryPath: routedLibrary.path,
        selection: publisherSelection,
        bundleTitle: order.bundleTitle,
        productTitle: product.productTitle,
        sourcePath,
        publisherFolderCandidates,
      })
      const stableSeriesFolder = await findExistingFlatSeriesFolder(
        routedLibrary.path,
        resolvedPublisherFolder,
        product.productTitle
      )
      const destinationPath = path.join(
        buildLibraryProductFolder(
          { ...routedLibrary, layout: 'flat' as const },
          order.bundleTitle,
          product.productTitle,
          resolvedPublisherFolder,
          stableSeriesFolder
        ),
        filename
      )
      const normalizedDestination = path.resolve(destinationPath).toLowerCase()
      if (normalizedSource === normalizedDestination) {
        plannedSources.add(normalizedSource)
        plannedMovesBySource.set(normalizedSource, normalizedDestination)
        plannedDestinations.add(normalizedDestination)
        continue
      }

      const action: OrganizeAction = {
        cacheKey: `managed-flat-stale:${normalizedSource}`,
        filename,
        bundleTitle: order.bundleTitle,
        productTitle: product.productTitle,
        expectedLibraryName: routedLibrary.name,
        expectedLibraryPath: library.path,
        selected: false,
        sourcePath,
        destinationPath,
        expectedMd5: matchResult.exact ? download.md5 : undefined,
        status: 'would-move-supplement',
        reason: 'Managed flat stale file routed to canonical library.',
      }

      if (await pathExists(destinationPath)) {
        if (await planDuplicateOrConflict(action, resolveConflicts, conflictDir, orders)) {
          action.status = 'would-remove-duplicate'
          action.reason = 'Managed flat stale duplicate already satisfied by canonical destination.'
          applyCanonicalDuplicateDecision({
            action,
            destinationLibrary: routedLibrary,
            decisions: canonicalDuplicateDecisions,
          })
        }
      } else if (plannedDestinations.has(normalizedDestination)) {
        const existingAction = plannedDestinationRegistry.get(normalizedDestination)
        if (existingAction) {
          await resolvePlannedDestinationCollision({
            action,
            existingAction,
            plannedDestinations,
            plannedDestinationRegistry,
            mode: resolveConflicts,
            conflictDir,
            orders,
          })
        } else {
          action.status = 'conflict'
          action.reason = 'Destination file is already planned for another candidate.'
        }
      } else {
        plannedDestinations.add(normalizedDestination)
        plannedDestinationRegistry.set(normalizedDestination, action)
      }

      plannedSources.add(normalizedSource)
      plannedMovesBySource.set(normalizedSource, normalizedDestination)
      actions.push(action)
    }
  }
}

async function planFlatLeftovers({
  orders,
  config,
  actions,
  allBundleTitles,
  flatPublisherFoldersByProduct,
  plannedMovesBySource,
  plannedDestinations,
  resolveConflicts,
  conflictDir,
  publisherMediaScores,
  canonicalDuplicateDecisions,
  planEmptyFoldersFromActions,
  publisherFolderCandidates,
}: {
  orders: MetadataOrder[]
  config: AppConfig
  actions: OrganizeAction[]
  allBundleTitles: string[]
  flatPublisherFoldersByProduct: Map<string, FlatPublisherSelection>
  plannedMovesBySource: Map<string, string>
  plannedDestinations: Set<string>
  resolveConflicts: ConflictResolutionMode
  conflictDir?: string
  publisherMediaScores?: Map<string, MediaScore>
  canonicalDuplicateDecisions?: Map<string, CanonicalDuplicateDecision>
  planEmptyFoldersFromActions?: boolean
  publisherFolderCandidates: string[]
}): Promise<void> {
  const plannedSources = new Set(
    actions
      .map((action) => action.sourcePath)
      .filter((sourcePath): sourcePath is string => sourcePath !== undefined)
      .map((sourcePath) => path.resolve(sourcePath).toLowerCase())
  )
  const plannedDestinationRegistry: PlannedDestinationRegistry = new Map()
  for (const action of actions) {
    if (action.sourcePath && shouldReserveFlatPlannedFile(action)) {
      plannedDestinationRegistry.set(path.resolve(action.destinationPath).toLowerCase(), action)
    }
  }

  for (const library of config.scanLibraries) {
    let topLevelEntries
    try {
      topLevelEntries = await readdir(library.path, { withFileTypes: true })
    } catch {
      continue
    }

    for (const topLevelEntry of topLevelEntries.filter((entry) => entry.isDirectory())) {
      if (topLevelEntry.name.toLowerCase() === 'humble') {
        continue
      }
      const order = findMetadataOrderForFolder(topLevelEntry.name, orders, allBundleTitles)
      if (!order) {
        continue
      }
      const bundleFolder = path.join(library.path, topLevelEntry.name)
      let productEntries
      try {
        productEntries = await readdir(bundleFolder, { withFileTypes: true })
      } catch {
        continue
      }

      for (const productEntry of productEntries.filter((entry) => entry.isDirectory())) {
        const productFolder = path.join(bundleFolder, productEntry.name)
        const product = findMetadataProductForFolder(productEntry.name, order.products)
        for (const sourcePath of await collectFiles(productFolder)) {
          const normalizedSource = path.resolve(sourcePath).toLowerCase()
          if (plannedSources.has(normalizedSource)) {
            continue
          }
          const relativeSource = path.relative(productFolder, sourcePath)
          const filename = path.basename(sourcePath)
          const recoveredMatch = product
            ? undefined
            : findMetadataDownloadForOrderFlatLeftover(filename, order, orders)
          const recoveredProduct =
            recoveredMatch?.type === 'matched' ? recoveredMatch.match.product : undefined
          const effectiveProduct = product ?? recoveredProduct
          const effectiveOrder =
            recoveredMatch?.type === 'matched' ? recoveredMatch.match.order : order
          const productTitle = effectiveProduct?.productTitle ?? 'Extras'
          const routedLibrary = effectiveProduct
            ? firstRoutedLibraryForProduct({
                config,
                order: effectiveOrder,
                product: effectiveProduct,
                fallbackLibrary: library,
                publisherMediaScores,
                publisherFolderCandidates,
              })
            : library
          if (
            effectiveProduct &&
            routedLibrary.path !== library.path &&
            !shouldDownloadExtension(filename, routedLibrary)
          ) {
            continue
          }
          const publisherSelection =
            flatPublisherFoldersByProduct.get(normalizeFlatProductKey(productTitle)) ??
            ({
              folder: inferPublisherFolder(effectiveOrder.bundleTitle, publisherFolderCandidates),
              source: 'inferred',
              dominantEnriched: false,
            } satisfies FlatPublisherSelection)
          const resolvedPublisherFolder = await resolveFlatPublisherFolder({
            libraryPath: routedLibrary.path,
            selection: publisherSelection,
            bundleTitle: effectiveOrder.bundleTitle,
            productTitle,
            sourcePath,
            publisherFolderCandidates,
          })
          const productDestinationFolder = buildLibraryProductFolder(
            { ...routedLibrary, layout: 'flat' as const },
            effectiveOrder.bundleTitle,
            productTitle,
            resolvedPublisherFolder,
            effectiveProduct ? undefined : 'Extras'
          )
          const destinationPath = path.join(productDestinationFolder, relativeSource)
          const normalizedDestination = path.resolve(destinationPath).toLowerCase()
          if (normalizedSource === normalizedDestination) {
            continue
          }
          const action: OrganizeAction = {
            cacheKey: `local:${normalizedSource}`,
            filename,
            bundleTitle: effectiveOrder.bundleTitle,
            productTitle,
            expectedLibraryName: routedLibrary.name,
            expectedLibraryPath: library.path,
            selected: false,
            sourcePath,
            destinationPath,
            expectedMd5:
              recoveredMatch?.type === 'matched' && recoveredMatch.exact
                ? recoveredMatch.match.download.md5
                : effectiveProduct?.downloads.find(
                    (download) => download.filename.toLowerCase() === filename.toLowerCase()
                  )?.md5,
            status: 'would-move-supplement',
            reason: effectiveProduct
              ? product
                ? routedLibrary.path === library.path
                  ? 'Supplementary local file will be moved during flat organize.'
                  : 'Metadata-matched leftover routed to classified library.'
                : routedLibrary.path === library.path
                  ? 'Unmatched product-folder file will be moved by metadata filename match.'
                  : 'Metadata-matched leftover routed to classified library.'
              : 'Unmatched local file will be moved to flat Extras.',
          }
          if (await pathExists(destinationPath)) {
            if (await planDuplicateOrConflict(action, resolveConflicts, conflictDir, orders)) {
              action.status = 'would-remove-duplicate'
              action.reason =
                routedLibrary.path === library.path
                  ? 'Flat destination already satisfies this supplementary duplicate.'
                  : 'Cross-library duplicate already satisfied by canonical destination.'
              applyCanonicalDuplicateDecision({
                action,
                destinationLibrary: routedLibrary,
                decisions: canonicalDuplicateDecisions,
              })
            }
          } else if (plannedDestinations.has(normalizedDestination)) {
            const existingAction = plannedDestinationRegistry.get(normalizedDestination)
            if (existingAction) {
              await resolvePlannedDestinationCollision({
                action,
                existingAction,
                plannedDestinations,
                plannedDestinationRegistry,
                mode: resolveConflicts,
                conflictDir,
                orders,
              })
            } else {
              action.status = 'conflict'
              action.reason = 'Destination file is already planned for another candidate.'
            }
          } else {
            plannedDestinations.add(normalizedDestination)
            plannedDestinationRegistry.set(normalizedDestination, action)
          }
          plannedSources.add(normalizedSource)
          plannedMovesBySource.set(normalizedSource, normalizedDestination)
          actions.push(action)
        }
      }
    }
  }

  await planManagedHumbleFlatLeftovers({
    orders,
    config,
    actions,
    flatPublisherFoldersByProduct,
    plannedSources,
    plannedMovesBySource,
    plannedDestinations,
    plannedDestinationRegistry,
    resolveConflicts,
    conflictDir,
    publisherMediaScores,
    canonicalDuplicateDecisions,
    publisherFolderCandidates,
  })

  await planSingleLevelFlatLeftovers({
    orders,
    config,
    actions,
    flatPublisherFoldersByProduct,
    plannedSources,
    plannedMovesBySource,
    plannedDestinations,
    plannedDestinationRegistry,
    resolveConflicts,
    conflictDir,
    publisherMediaScores,
    canonicalDuplicateDecisions,
    publisherFolderCandidates,
  })

  await planFlatPublisherAliasFolders({
    orders,
    config,
    actions,
    plannedMovesBySource,
    plannedDestinations,
    plannedDestinationRegistry,
    resolveConflicts,
    conflictDir,
  })
  if (planEmptyFoldersFromActions) {
    await planFlatEmptyFoldersFromPlannedActions({ config, actions })
  }
  await planFlatEmptyPublisherFamilyFolders({ config, actions })
  await planFlatEmptySeriesFolders({ config, actions, flatPublisherFoldersByProduct })
  await planFlatEmptyLegacyFolders({ orders, config, actions, allBundleTitles })
}

async function planFlatPublisherAliasFolders({
  orders,
  config,
  actions,
  plannedMovesBySource,
  plannedDestinations,
  plannedDestinationRegistry,
  resolveConflicts,
  conflictDir,
}: {
  orders: MetadataOrder[]
  config: AppConfig
  actions: OrganizeAction[]
  plannedMovesBySource: Map<string, string>
  plannedDestinations: Set<string>
  plannedDestinationRegistry: PlannedDestinationRegistry
  resolveConflicts: ConflictResolutionMode
  conflictDir?: string
}): Promise<void> {
  const plannedSources = new Set(
    actions
      .map((action) => action.sourcePath)
      .filter((sourcePath): sourcePath is string => sourcePath !== undefined)
      .map((sourcePath) => path.resolve(sourcePath).toLowerCase())
  )

  for (const library of config.scanLibraries) {
    let topLevelEntries
    try {
      topLevelEntries = await readdir(library.path, { withFileTypes: true })
    } catch {
      continue
    }

    const publisherFoldersByFamily = new Map<string, string[]>()
    const candidateFolders = new Set<string>()
    for (const entry of topLevelEntries.filter((topLevelEntry) => topLevelEntry.isDirectory())) {
      if (entry.name.toLowerCase() === 'humble' || isHumbleBundleFolder(entry.name)) {
        continue
      }
      if (inferPublisherFolder(entry.name) !== 'humble') {
        candidateFolders.add(entry.name)
      }
      const familyKey = normalizePublisherFamilyKey(entry.name)
      if (!familyKey || familyKey === 'humble') {
        continue
      }
      const folders = publisherFoldersByFamily.get(familyKey) ?? []
      folders.push(entry.name)
      publisherFoldersByFamily.set(familyKey, folders)
    }

    for (const folders of publisherFoldersByFamily.values()) {
      if (folders.length < 2) {
        continue
      }
      const [canonicalFolder, ...aliasFolders] = folders.sort((left, right) => {
        const lengthDifference = left.length - right.length
        if (lengthDifference !== 0) {
          return lengthDifference
        }
        return left.localeCompare(right)
      })
      if (!canonicalFolder) {
        continue
      }
      const canonicalPath = path.join(library.path, canonicalFolder)
      for (const aliasFolder of aliasFolders) {
        const aliasPath = path.join(library.path, aliasFolder)
        for (const sourcePath of await collectFiles(aliasPath)) {
          const normalizedSource = path.resolve(sourcePath).toLowerCase()
          if (plannedSources.has(normalizedSource)) {
            continue
          }
          const relativeSource = path.relative(aliasPath, sourcePath)
          const relativeDirectory = path.dirname(relativeSource)
          const matchedProductTitle =
            relativeDirectory === '.'
              ? findMetadataProductTitleForFilename(path.basename(sourcePath), orders)
              : undefined
          const destinationPath = matchedProductTitle
            ? path.join(
                canonicalPath,
                inferSeriesFolder(matchedProductTitle),
                path.basename(sourcePath)
              )
            : path.join(canonicalPath, relativeSource)
          const normalizedDestination = path.resolve(destinationPath).toLowerCase()
          if (normalizedSource === normalizedDestination) {
            continue
          }
          const action: OrganizeAction = {
            cacheKey: `publisher-alias:${normalizedSource}`,
            filename: path.basename(sourcePath),
            bundleTitle: aliasFolder,
            productTitle: path.dirname(relativeSource) === '.' ? 'Publisher alias' : relativeSource,
            expectedLibraryName: library.name,
            expectedLibraryPath: library.path,
            selected: false,
            sourcePath,
            destinationPath,
            status: 'would-move-supplement',
            reason: `Publisher alias folder will be merged into ${canonicalFolder}.`,
          }
          if (await pathExists(destinationPath)) {
            if (
              await planDuplicateOrConflict(
                action,
                resolveConflicts,
                conflictDir,
                orders,
                'Canonical publisher folder already has a different file.'
              )
            ) {
              action.status = 'would-remove-duplicate'
              action.reason = 'Canonical publisher folder already has this same-size file.'
            }
          } else if (plannedDestinations.has(normalizedDestination)) {
            const existingAction = plannedDestinationRegistry.get(normalizedDestination)
            if (existingAction) {
              await resolvePlannedDestinationCollision({
                action,
                existingAction,
                plannedDestinations,
                plannedDestinationRegistry,
                mode: resolveConflicts,
                conflictDir,
                orders,
              })
            } else {
              action.status = 'conflict'
              action.reason = 'Destination file is already planned for another candidate.'
            }
          } else {
            plannedDestinations.add(normalizedDestination)
            plannedDestinationRegistry.set(normalizedDestination, action)
          }
          plannedSources.add(normalizedSource)
          plannedMovesBySource.set(normalizedSource, normalizedDestination)
          actions.push(action)
        }
      }
    }
  }
}

async function planFlatEmptyLegacyFolders({
  orders,
  config,
  actions,
  allBundleTitles,
}: {
  orders: MetadataOrder[]
  config: AppConfig
  actions: OrganizeAction[]
  allBundleTitles: string[]
}): Promise<void> {
  const plannedEmptyFolders = new Set(
    actions
      .filter(
        (action) =>
          action.status === 'would-remove-empty-folder' || action.status === 'removed-empty-folder'
      )
      .map((action) => action.sourcePath)
      .filter((sourcePath): sourcePath is string => sourcePath !== undefined)
      .map((sourcePath) => path.resolve(sourcePath).toLowerCase())
  )

  for (const library of config.scanLibraries) {
    let topLevelEntries
    try {
      topLevelEntries = await readdir(library.path, { withFileTypes: true })
    } catch {
      continue
    }

    for (const topLevelEntry of topLevelEntries.filter((entry) => entry.isDirectory())) {
      if (topLevelEntry.name.toLowerCase() === 'humble') {
        continue
      }
      const order = findMetadataOrderForFolder(topLevelEntry.name, orders, allBundleTitles)
      if (!order && !isHumbleBundleFolder(topLevelEntry.name)) {
        continue
      }

      const bundleFolder = path.join(library.path, topLevelEntry.name)
      const bundleTitle = order?.bundleTitle ?? topLevelEntry.name
      const emptyDirectories = await collectEmptyDirectories(bundleFolder)
      emptyDirectories.sort((left, right) => right.length - left.length)
      for (const emptyDirectory of emptyDirectories) {
        const normalizedEmptyDirectory = path.resolve(emptyDirectory).toLowerCase()
        if (
          normalizedEmptyDirectory === path.resolve(library.path).toLowerCase() ||
          plannedEmptyFolders.has(normalizedEmptyDirectory)
        ) {
          continue
        }
        plannedEmptyFolders.add(normalizedEmptyDirectory)
        actions.push({
          cacheKey: `empty:${normalizedEmptyDirectory}`,
          filename: path.basename(emptyDirectory),
          bundleTitle,
          productTitle: 'Empty folder',
          expectedLibraryName: library.name,
          expectedLibraryPath: library.path,
          selected: false,
          sourcePath: emptyDirectory,
          destinationPath: emptyDirectory,
          status: 'would-remove-empty-folder',
          reason: 'Empty legacy bundle folder will be removed.',
        })
      }
    }
  }
}

function plannedEmptyFolderSet(actions: OrganizeAction[]): Set<string> {
  return new Set(
    actions
      .filter(
        (action) =>
          action.status === 'would-remove-empty-folder' || action.status === 'removed-empty-folder'
      )
      .map((action) => action.sourcePath)
      .filter((sourcePath): sourcePath is string => sourcePath !== undefined)
      .map((sourcePath) => path.resolve(sourcePath).toLowerCase())
  )
}

function addEmptyFolderAction({
  actions,
  plannedEmptyFolders,
  library,
  emptyDirectory,
  bundleTitle,
  reason,
}: {
  actions: OrganizeAction[]
  plannedEmptyFolders: Set<string>
  library: ScanLibraryConfig
  emptyDirectory: string
  bundleTitle: string
  reason: string
}): void {
  const normalizedEmptyDirectory = path.resolve(emptyDirectory).toLowerCase()
  if (
    normalizedEmptyDirectory === path.resolve(library.path).toLowerCase() ||
    plannedEmptyFolders.has(normalizedEmptyDirectory)
  ) {
    return
  }
  plannedEmptyFolders.add(normalizedEmptyDirectory)
  actions.push({
    cacheKey: `empty:${normalizedEmptyDirectory}`,
    filename: path.basename(emptyDirectory),
    bundleTitle,
    productTitle: 'Empty folder',
    expectedLibraryName: library.name,
    expectedLibraryPath: library.path,
    selected: false,
    sourcePath: emptyDirectory,
    destinationPath: emptyDirectory,
    status: 'would-remove-empty-folder',
    reason,
  })
}

async function planFlatEmptySeriesFolders({
  config,
  actions,
  flatPublisherFoldersByProduct,
}: {
  config: AppConfig
  actions: OrganizeAction[]
  flatPublisherFoldersByProduct: Map<string, FlatPublisherSelection>
}): Promise<void> {
  const plannedEmptyFolders = plannedEmptyFolderSet(actions)
  const managedPublisherFamilies = new Set(
    [...flatPublisherFoldersByProduct.values(), 'humble']
      .map((selection) =>
        normalizePublisherFamilyKey(typeof selection === 'string' ? selection : selection.folder)
      )
      .filter(Boolean)
  )

  for (const library of config.scanLibraries) {
    let topLevelEntries
    try {
      topLevelEntries = await readdir(library.path, { withFileTypes: true })
    } catch {
      continue
    }

    for (const entry of topLevelEntries.filter((topLevelEntry) => topLevelEntry.isDirectory())) {
      const familyKey = normalizePublisherFamilyKey(entry.name)
      if (!managedPublisherFamilies.has(familyKey)) {
        continue
      }
      const publisherPath = path.join(library.path, entry.name)
      const emptyDirectories = await collectEmptyDirectories(publisherPath)
      emptyDirectories.sort((left, right) => right.length - left.length)
      for (const emptyDirectory of emptyDirectories) {
        addEmptyFolderAction({
          actions,
          plannedEmptyFolders,
          library,
          emptyDirectory,
          bundleTitle: entry.name,
          reason: 'Empty flat series folder will be removed.',
        })
      }
    }
  }
}

async function planFlatEmptyPublisherFamilyFolders({
  config,
  actions,
}: {
  config: AppConfig
  actions: OrganizeAction[]
}): Promise<void> {
  const plannedEmptyFolders = new Set(
    actions
      .filter(
        (action) =>
          action.status === 'would-remove-empty-folder' || action.status === 'removed-empty-folder'
      )
      .map((action) => action.sourcePath)
      .filter((sourcePath): sourcePath is string => sourcePath !== undefined)
      .map((sourcePath) => path.resolve(sourcePath).toLowerCase())
  )

  for (const library of config.scanLibraries) {
    let topLevelEntries
    try {
      topLevelEntries = await readdir(library.path, { withFileTypes: true })
    } catch {
      continue
    }

    const publisherFoldersByFamily = new Map<string, string[]>()
    const candidateFolders = new Set<string>()
    for (const entry of topLevelEntries.filter((topLevelEntry) => topLevelEntry.isDirectory())) {
      if (entry.name.toLowerCase() === 'humble' || isHumbleBundleFolder(entry.name)) {
        continue
      }
      if (inferPublisherFolder(entry.name) !== 'humble') {
        candidateFolders.add(entry.name)
      }
      const familyKey = normalizePublisherFamilyKey(entry.name)
      if (!familyKey || familyKey === 'humble') {
        continue
      }
      const folders = publisherFoldersByFamily.get(familyKey) ?? []
      folders.push(entry.name)
      publisherFoldersByFamily.set(familyKey, folders)
    }

    for (const folders of publisherFoldersByFamily.values()) {
      if (folders.length < 2) {
        continue
      }
      for (const folder of folders) {
        candidateFolders.add(folder)
      }
    }

    for (const folder of candidateFolders) {
      const publisherPath = path.join(library.path, folder)
      const emptyDirectories = await collectEmptyDirectories(publisherPath)
      emptyDirectories.sort((left, right) => right.length - left.length)
      for (const emptyDirectory of emptyDirectories) {
        const normalizedEmptyDirectory = path.resolve(emptyDirectory).toLowerCase()
        if (
          normalizedEmptyDirectory === path.resolve(library.path).toLowerCase() ||
          plannedEmptyFolders.has(normalizedEmptyDirectory)
        ) {
          continue
        }
        plannedEmptyFolders.add(normalizedEmptyDirectory)
        actions.push({
          cacheKey: `empty-publisher:${normalizedEmptyDirectory}`,
          filename: path.basename(emptyDirectory),
          bundleTitle: folder,
          productTitle: 'Empty folder',
          expectedLibraryName: library.name,
          expectedLibraryPath: library.path,
          selected: false,
          sourcePath: emptyDirectory,
          destinationPath: emptyDirectory,
          status: 'would-remove-empty-folder',
          reason: 'Empty flat publisher or topic folder will be removed.',
        })
      }
    }
  }
}

async function recordFlatOrganizeCache({
  config,
  actions,
}: {
  config: AppConfig
  actions: OrganizeAction[]
}): Promise<void> {
  const cache = await loadCache(config.libraryPath, config.cachePath)
  const now = new Date().toUTCString()

  for (const action of actions) {
    if (action.cacheKey.startsWith('publisher-alias:')) {
      continue
    }
    if (
      action.status !== 'moved' &&
      action.status !== 'moved-supplement' &&
      action.status !== 'already-correct' &&
      action.status !== 'removed-duplicate' &&
      action.status !== 'resolved-conflict' &&
      action.status !== 'quarantined-conflict'
    ) {
      continue
    }
    const library = config.scanLibraries.find(
      (scanLibrary) => scanLibrary.name === action.expectedLibraryName
    )
    if (!library) {
      continue
    }
    const flatLibrary = { ...library, layout: 'flat' as const }
    const flatCacheKey = buildFlatCacheKey(flatLibrary, action.productTitle, action.filename)
    if (!flatCacheKey) {
      continue
    }

    const cacheEntry = cache[action.cacheKey] ?? { urlLastModified: now }
    cache[action.cacheKey] = cacheEntry
    cache[flatCacheKey] = cacheEntry
    const flatPathParts = getFlatPathParts(
      library.path,
      action.destinationPath,
      action.bundleTitle,
      action.productTitle
    )
    const flatIndexEntry: Omit<FlatIndexEntry, 'bundleLocations'> & {
      bundleLocation: FlatIndexEntry['bundleLocations'][number]
    } = {
      flatCacheKey,
      canonicalPath: action.destinationPath,
      libraryName: library.name,
      libraryPath: library.path,
      publisher: flatPathParts.publisher,
      series: flatPathParts.series,
      productKey: normalizeFlatProductKey(action.productTitle),
      productTitle: action.productTitle,
      filename: action.filename,
      bundleLocation: {
        cacheKey: action.cacheKey,
        orderId: getOrderIdFromCacheKey(action.cacheKey),
        bundleTitle: action.bundleTitle,
        productTitle: action.productTitle,
        bundlePath: path.join(
          buildProductFolder(library.path, action.bundleTitle, action.productTitle),
          action.filename
        ),
      },
    }
    upsertFlatIndexEntry(cache, flatIndexEntry)
  }

  await saveCache(config.libraryPath, cache, config.cachePath)
}

export function organizeLibrary(options: OrganizeOptions): Promise<OrganizeReport> {
  return withReadRetries((reads) => runOrganize(options, reads))
}

async function runOrganize(
  {
    config,
    apply = false,
    canonical = false,
    flat = false,
    resolveConflicts,
    conflictDir,
    reportPath,
    useEnrichedMetadata = true,
    enrichedMetadataPath,
    onProgress,
  }: OrganizeOptions,
  reads: ReadSummary
): Promise<OrganizeReport> {
  const forceFlat = flat === true
  const planningConfig = configWithFlatOverride(config, forceFlat)
  const hasConfiguredFlatLayout = hasFlatLibraries(config)
  const hasFlatLayout = hasFlatLibraries(planningConfig)
  const flatPlanningConfig = hasFlatLayout
    ? {
        ...planningConfig,
        scanLibraries: planningConfig.scanLibraries.filter((library) => isLibraryFlat(library)),
      }
    : planningConfig

  if (hasFlatLayout && apply && !config.configPath) {
    throw new Error(
      'organize --flat --apply requires a loaded config file so libraries can be marked as flat.'
    )
  }

  onProgress?.('Loading metadata...')
  const metadata = await loadMetadata(config.libraryPath, config.metadataPath)
  const selectedKeys = config.purchaseKeys?.length ? new Set(config.purchaseKeys) : undefined
  const orders = Object.values(metadata.orders).filter(
    (order) => !selectedKeys || selectedKeys.has(order.orderId)
  )
  if (orders.length === 0) {
    throw new Error('No metadata orders found. Run audit or download first.')
  }
  const conflictModes: ConflictResolutionMode[] = [
    'report',
    'prefer-flat',
    'prefer-largest',
    'prefer-md5-match',
    'prefer-known-md5',
    'prefer-known-md5-then-largest',
  ]
  if (resolveConflicts && !conflictModes.includes(resolveConflicts)) {
    throw new Error(`--resolve-conflicts must be one of: ${conflictModes.join(', ')}.`)
  }
  const effectiveResolveConflicts: ConflictResolutionMode = hasFlatLayout
    ? (resolveConflicts ??
      config.flatConflictResolution ??
      (hasConfiguredFlatLayout ? FLAT_CONFLICT_RESOLUTION_DEFAULT : 'report'))
    : (resolveConflicts ?? 'report')
  if (!hasFlatLayout && effectiveResolveConflicts !== 'report') {
    throw new Error('--resolve-conflicts is only supported with organize --flat.')
  }
  const enrichedMetadata =
    hasFlatLayout && useEnrichedMetadata
      ? await loadEnrichedMetadata(
          config.libraryPath,
          enrichedMetadataPath ?? config.enrichedMetadataPath
        )
      : undefined
  const publisherFolderCandidates = hasFlatLayout
    ? await collectPublisherFolderCandidates(flatPlanningConfig.scanLibraries)
    : []
  const flatPublisherFoldersByProduct = hasFlatLayout
    ? buildPublisherFoldersByProduct(orders, enrichedMetadata, publisherFolderCandidates)
    : new Map()
  const publisherMediaScores = buildPublisherMediaScores(orders, publisherFolderCandidates)
  const canonicalDuplicateDecisions = hasFlatLayout
    ? buildCanonicalDuplicateDecisions({
        orders,
        config: flatPlanningConfig,
        publisherMediaScores,
        publisherFolderCandidates,
      })
    : undefined
  const allBundleTitles = orders.map((order) => order.bundleTitle)

  const scanPaths = getScanPaths(planningConfig)
  onProgress?.('Indexing local files...')
  const localDirectoryIndex = await buildLocalDirectoryIndex(scanPaths)
  const cache = await loadCache(planningConfig.libraryPath, planningConfig.cachePath)
  const actions: OrganizeAction[] = []
  const plannedMovesBySource = new Map<string, string>()
  const plannedDestinations = new Set<string>()
  const plannedFlatFiles = new Set<string>()
  let productsProcessed = 0
  let selectedCandidates = 0

  let orderIndex = 0
  for (const order of orders) {
    orderIndex += 1
    onProgress?.(`Planning order ${orderIndex}/${orders.length}...`)
    const expectedFilenames = new Set(
      order.products
        .flatMap((product) => product.downloads)
        .map((download) => download.filename.toLowerCase())
    )
    const inferredBundleFolder = inferBundleFolder(localDirectoryIndex, expectedFilenames)

    for (const product of order.products) {
      productsProcessed += 1
      const selected = selectRoutedDownloadCandidates(
        product.downloads.map((download) => metadataCandidate(download)),
        planningConfig,
        {
          bundleTitle: order.bundleTitle,
          productTitle: product.productTitle,
          publisherMediaScores,
          publisherFolderCandidates,
        }
      )
      selectedCandidates += selected.length

      for (const routedCandidate of selected) {
        const { candidate } = routedCandidate
        const actionFlat = isLibraryFlat(routedCandidate.library)
        const flatKey = flatPlannedFileKey(
          routedCandidate,
          product.productTitle,
          candidate.filename
        )
        if (actionFlat && plannedFlatFiles.has(flatKey)) {
          continue
        }
        const action = await planOrganizeAction({
          cacheKey: `${order.orderId}:${candidate.filename}`,
          routedCandidate,
          bundleTitle: order.bundleTitle,
          productTitle: product.productTitle,
          selected: true,
          trackMissing: true,
          requireSameExtension: false,
          scanPaths,
          inferredBundleFolder,
          config: planningConfig,
          cache,
          localDirectoryIndex,
          canonical,
          flat: actionFlat,
          publisherSelection: flatPublisherFoldersByProduct.get(
            normalizeFlatProductKey(product.productTitle)
          ),
          orders,
          allBundleTitles,
          resolveConflicts: effectiveResolveConflicts,
          conflictDir,
          plannedMovesBySource,
          plannedDestinations,
          canonicalDuplicateDecisions,
          moveReason: mediaClassificationMoveReason(routedCandidate),
          publisherFolderCandidates,
        })
        if (action) {
          actions.push(action)
          if (actionFlat && shouldReserveFlatPlannedFile(action)) {
            plannedFlatFiles.add(flatKey)
          }
        }
      }

      const selectedCacheKeys = new Set(
        selected.map(({ candidate }) => `${order.orderId}:${candidate.filename.toLowerCase()}`)
      )
      for (const download of product.downloads) {
        const candidate = metadataCandidate(download)
        const cacheKey = `${order.orderId}:${candidate.filename.toLowerCase()}`
        if (selectedCacheKeys.has(cacheKey)) {
          continue
        }
        const [routedCandidate] = selectRoutedDownloadCandidates([candidate], planningConfig, {
          bundleTitle: order.bundleTitle,
          productTitle: product.productTitle,
          publisherMediaScores,
          publisherFolderCandidates,
        })
        if (!routedCandidate) {
          continue
        }
        const inheritedLibrary = getSingleSelectedLibraryForAlternate(selected, candidate)
        const effectiveRoutedCandidate = inheritedLibrary
          ? inheritSelectedProductLibrary(routedCandidate, inheritedLibrary)
          : routedCandidate
        const actionFlat = isLibraryFlat(effectiveRoutedCandidate.library)
        const flatKey = flatPlannedFileKey(
          effectiveRoutedCandidate,
          product.productTitle,
          candidate.filename
        )
        if (actionFlat && plannedFlatFiles.has(flatKey)) {
          continue
        }
        const action = await planOrganizeAction({
          cacheKey: `${order.orderId}:${candidate.filename}`,
          routedCandidate: effectiveRoutedCandidate,
          bundleTitle: order.bundleTitle,
          productTitle: product.productTitle,
          selected: false,
          trackMissing: false,
          requireSameExtension: true,
          scanPaths,
          inferredBundleFolder,
          config: planningConfig,
          cache,
          localDirectoryIndex,
          canonical,
          flat: actionFlat,
          publisherSelection: flatPublisherFoldersByProduct.get(
            normalizeFlatProductKey(product.productTitle)
          ),
          orders,
          allBundleTitles,
          resolveConflicts: effectiveResolveConflicts,
          conflictDir,
          plannedMovesBySource,
          plannedDestinations,
          canonicalDuplicateDecisions,
          moveReason: inheritedLibrary
            ? 'Alternate format follows the selected product library.'
            : mediaClassificationMoveReason(effectiveRoutedCandidate),
          publisherFolderCandidates,
        })
        if (action) {
          actions.push(action)
          if (actionFlat && shouldReserveFlatPlannedFile(action)) {
            plannedFlatFiles.add(flatKey)
          }
        }
      }
    }
  }

  if (selectedKeys) {
    // Filename inference can otherwise select another order's only copy.
    const excludedNames = new Set<string>()
    const excludedFolders = new Set<string>()
    for (const order of Object.values(metadata.orders)) {
      if (selectedKeys.has(order.orderId)) continue
      excludedFolders.add(cleanName(order.bundleTitle).toLowerCase())
      for (const product of order.products) {
        for (const download of product.downloads)
          excludedNames.add(normalizeDuplicateFilename(download.filename))
      }
    }
    for (const action of actions) {
      if (!action.sourcePath || !action.status.startsWith('would-')) continue
      const paths = [action.sourcePath, action.destinationPath]
      if (
        paths.some(
          (file) =>
            excludedNames.has(normalizeDuplicateFilename(file)) ||
            scanPaths.some((root) =>
              excludedFolders.has(topLevelDirectoryName(root, file)?.toLowerCase() ?? '')
            )
        )
      ) {
        action.status = 'ambiguous'
        action.reason = 'File may belong to an order outside the selected purchase keys.'
      }
    }
  }
  if (hasFlatLayout && !selectedKeys) {
    onProgress?.('Planning flat leftovers...')
    await planFlatLeftovers({
      orders,
      config: flatPlanningConfig,
      actions,
      allBundleTitles,
      flatPublisherFoldersByProduct,
      plannedMovesBySource,
      plannedDestinations,
      resolveConflicts: effectiveResolveConflicts,
      conflictDir,
      publisherMediaScores,
      canonicalDuplicateDecisions,
      planEmptyFoldersFromActions: !apply,
      publisherFolderCandidates,
    })
  }

  // A file can participate in several plans, including as a duplicate keeper.
  const blocked = new Set(
    actions
      .filter((a) => a.status === 'unverifiable')
      .flatMap((a) => [a.sourcePath, a.destinationPath])
      .filter((s): s is string => s !== undefined)
      .map((s) => path.resolve(s).toLowerCase())
  )
  for (const action of actions) {
    if (
      action.status.startsWith('would-') &&
      [action.sourcePath, action.destinationPath].some(
        (s) => s && blocked.has(path.resolve(s).toLowerCase())
      )
    ) {
      action.status = 'unverifiable'
      action.reason = 'Another comparison involving this path was unstable.'
    }
  }
  if (apply) {
    await withoutReadRetries(() => applyOrganizeActions(actions, onProgress))
    if (hasFlatLayout && !selectedKeys) {
      onProgress?.('Cleaning empty flat folders...')
      const postApplyEmptyStart = actions.length
      await planFlatEmptyPublisherFamilyFolders({
        config: flatPlanningConfig,
        actions,
      })
      await planFlatEmptySeriesFolders({
        config: flatPlanningConfig,
        actions,
        flatPublisherFoldersByProduct,
      })
      await planFlatEmptyLegacyFolders({
        orders,
        config: flatPlanningConfig,
        actions,
        allBundleTitles,
      })
      await applyOrganizeActions(actions.slice(postApplyEmptyStart), onProgress)
    }
    if (hasFlatLayout && config.configPath) {
      await recordFlatOrganizeCache({ config: flatPlanningConfig, actions })
      if (forceFlat && !selectedKeys) await markConfigLibrariesFlat(config.configPath)
    }
  }

  const summary = summarizeActions(actions, {
    reads,
    dryRun: !apply,
    ordersProcessed: orders.length,
    productsProcessed,
    selectedCandidates,
    reportPath,
  })
  const report: OrganizeReport = {
    ...summary,
    actions,
  }

  if (reportPath) {
    const reportDirectory = path.dirname(reportPath)
    if (reportDirectory && reportDirectory !== '.') {
      await mkdir(reportDirectory, { recursive: true })
    }
    await writeFile(reportPath, `${JSON.stringify(report, undefined, 2)}\n`)
  }

  return report
}
