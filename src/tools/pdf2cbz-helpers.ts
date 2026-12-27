import { createWriteStream } from 'node:fs'
import * as zlib from 'node:zlib'
import { randomUUID } from 'node:crypto'
import { access, readdir, rename, rm } from 'node:fs/promises'
import path from 'node:path'

import yauzl from 'yauzl'
import { ZipFile } from 'yazl'

import { runCommand, runCommandOutput } from '../utils/command'
import { ensureDirectory } from '../utils/fs'
import { fileDigest, moveExclusive } from '../utils/safe-files'

const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.jp2', '.tif', '.tiff'])
const READER_SAFE_IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png'])
const COMIC_INFO_FIELD_ORDER = ['Title', 'Series', 'Publisher', 'Notes'] as const

export type ComicInfoFieldName = (typeof COMIC_INFO_FIELD_ORDER)[number]

export type ComicInfoFields = Partial<Record<ComicInfoFieldName, string>>

export type ComicInfoResult = {
  xml?: Buffer
  fields: ComicInfoFieldName[]
  preserved: boolean
  generated: boolean
  merged: boolean
}

export type PdfImageSetValidation = {
  valid: boolean
  pageCount: number
  imageCount: number
  reasons: string[]
}

export type CbzImageSetInspection = {
  imageCount: number
  imageExtensions: string[]
  entries: string[]
}

export type PdfRenderImageFormat = 'jpg' | 'png'

export function naturalSort(a: string, b: string): number {
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
  return collator.compare(a, b)
}

export async function runPdfImages(pdfPath: string, outputPrefix: string): Promise<void> {
  await runCommand('pdfimages', ['-all', pdfPath, outputPrefix])
}

export async function getPdfPageCount(pdfPath: string): Promise<number> {
  const output = await runCommandOutput('pdfinfo', [pdfPath])
  const match = output.match(/^pages:\s+(\d+)\s*$/im)
  if (!match) {
    throw new Error('Unable to determine PDF page count with pdfinfo.')
  }
  return Number.parseInt(match[1], 10)
}

export async function runPdfRender(
  pdfPath: string,
  outputDirectory: string,
  tool: 'pdftoppm' | 'mutool',
  imageFormat: PdfRenderImageFormat = 'png',
  jpegQuality = 90
): Promise<void> {
  if (tool === 'mutool') {
    if (imageFormat === 'jpg') {
      throw new Error('mutool cannot render JPEG pages. Use pdftoppm for JPEG or select PNG.')
    }
    const outputTemplate = path.join(outputDirectory, 'page-%04d.png')
    await runCommand('mutool', ['draw', '-o', outputTemplate, pdfPath])
    return
  }
  const outputPrefix = path.join(outputDirectory, 'page')
  const formatArguments =
    imageFormat === 'jpg' ? ['-jpeg', '-jpegopt', `quality=${jpegQuality}`] : ['-png']
  await runCommand('pdftoppm', [...formatArguments, pdfPath, outputPrefix])
}

export async function collectImages(directory: string): Promise<string[]> {
  const entries = await readdir(directory)
  return entries
    .filter((entry) => IMAGE_EXTENSIONS.has(path.extname(entry).toLowerCase()))
    .map((entry) => path.join(directory, entry))
}

export async function removeImages(directory: string): Promise<void> {
  const images = await collectImages(directory)
  await Promise.all(images.map((image) => rm(image, { force: true })))
}

export function validatePdfImageSet(
  imagePaths: string[],
  pageCount: number,
  options: { requireReaderSafeFormats?: boolean } = {}
): PdfImageSetValidation {
  const reasons: string[] = []
  if (imagePaths.length !== pageCount) {
    reasons.push(`expected ${pageCount} page image(s), found ${imagePaths.length}`)
  }

  if (options.requireReaderSafeFormats) {
    const unsafeExtensions = [
      ...new Set(
        imagePaths
          .map((imagePath) => path.extname(imagePath).toLowerCase())
          .filter((extension) => !READER_SAFE_IMAGE_EXTENSIONS.has(extension))
      ),
    ].sort(naturalSort)
    if (unsafeExtensions.length > 0) {
      reasons.push(`reader-unsafe image format(s): ${unsafeExtensions.join(', ')}`)
    }
  }

  return {
    valid: reasons.length === 0,
    pageCount,
    imageCount: imagePaths.length,
    reasons,
  }
}

// Older Bun releases lack node:zlib.crc32. ZIP uses the reflected IEEE polynomial.
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xed_b8_83_20 : 0)
  return value
})

function updateCrc(chunk: Buffer, previous: number) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(chunk, previous)
  let crc = ~previous
  for (const byte of chunk) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255]
  return ~crc >>> 0
}

async function verifyEntry(zip: yauzl.ZipFile, entry: yauzl.Entry): Promise<void> {
  let crc = 0
  let bytes = 0
  await new Promise<void>((resolve, reject) => {
    zip.openReadStream(entry, (error, input) => {
      if (error || !input) return reject(error ?? new Error('Missing ZIP stream'))
      input.once('error', reject)
      input.once('end', resolve)
      input.on('data', (chunk: Buffer) => {
        bytes += chunk.length
        crc = updateCrc(chunk, crc)
      })
    })
  })
  if (bytes !== entry.uncompressedSize || crc !== entry.crc32)
    throw new Error(`ZIP integrity check failed for ${entry.fileName}`)
}

export async function inspectCbzImageSet(
  cbzPath: string,
  verifyContents = false
): Promise<CbzImageSetInspection> {
  return await new Promise<CbzImageSetInspection>((resolve, reject) => {
    yauzl.open(cbzPath, { lazyEntries: true }, (error, zipfile) => {
      if (error || !zipfile) {
        reject(error ?? new Error('Unable to open CBZ.'))
        return
      }

      const entries: string[] = []
      const extensions = new Set<string>()

      function close(): void {
        zipfile.close()
      }

      zipfile.on('error', (zipError) => {
        close()
        reject(zipError)
      })

      zipfile.on('entry', (entry) => {
        const extension = path.extname(entry.fileName).toLowerCase()
        if (IMAGE_EXTENSIONS.has(extension)) {
          entries.push(entry.fileName)
          extensions.add(extension)
        }
        if (verifyContents && !entry.fileName.endsWith('/')) {
          void verifyEntry(zipfile, entry).then(
            () => zipfile.readEntry(),
            (error) => {
              close()
              reject(error)
            }
          )
        } else zipfile.readEntry()
      })

      zipfile.on('end', () => {
        close()
        resolve({
          imageCount: entries.length,
          imageExtensions: [...extensions].sort(naturalSort),
          entries,
        })
      })

      zipfile.readEntry()
    })
  })
}

export async function validateCbzAgainstPdf(
  pdfPath: string,
  cbzPath: string
): Promise<PdfImageSetValidation & { imageExtensions: string[] }> {
  const pageCount = await getPdfPageCount(pdfPath)
  const inspection = await inspectCbzImageSet(cbzPath)
  const validation = validatePdfImageSet(inspection.entries, pageCount, {
    requireReaderSafeFormats: true,
  })
  return {
    ...validation,
    imageExtensions: inspection.imageExtensions,
  }
}

export function normalizeEntryName(index: number, extension: string): string {
  const padded = String(index).padStart(4, '0')
  return `${padded}${extension.toLowerCase()}`
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

function normalizedComicInfoFields(fields: ComicInfoFields): Array<[ComicInfoFieldName, string]> {
  return COMIC_INFO_FIELD_ORDER.map((field) => [field, fields[field]?.trim()] as const).filter(
    (entry): entry is [ComicInfoFieldName, string] => Boolean(entry[1])
  )
}

function hasComicInfoField(xml: string, field: ComicInfoFieldName): boolean {
  const match = xml.match(new RegExp(`<${field}\\b[^>]*>([\\s\\S]*?)<\\/${field}>`, 'i'))
  return Boolean(match?.[1]?.trim())
}

export function buildComicInfoXml(fields: ComicInfoFields): ComicInfoResult {
  const entries = normalizedComicInfoFields(fields)
  if (entries.length === 0) {
    return { fields: [], preserved: false, generated: false, merged: false }
  }

  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<ComicInfo>',
    ...entries.map(([field, value]) => `  <${field}>${escapeXml(value)}</${field}>`),
    '</ComicInfo>',
    '',
  ]
  return {
    xml: Buffer.from(lines.join('\n'), 'utf8'),
    fields: entries.map(([field]) => field),
    preserved: false,
    generated: true,
    merged: false,
  }
}

export function mergeComicInfoXml(
  existingComicInfo: Buffer | undefined,
  fields: ComicInfoFields
): ComicInfoResult {
  if (!existingComicInfo) {
    return buildComicInfoXml(fields)
  }

  const existingXml = existingComicInfo.toString('utf8')
  const entries = normalizedComicInfoFields(fields).filter(
    ([field]) => !hasComicInfoField(existingXml, field)
  )
  if (entries.length === 0 || !/<\/comicinfo\s*>/i.test(existingXml)) {
    return {
      xml: existingComicInfo,
      fields: [],
      preserved: true,
      generated: false,
      merged: false,
    }
  }

  const insertion = entries
    .map(([field, value]) => `  <${field}>${escapeXml(value)}</${field}>`)
    .join('\n')
  const mergedXml = existingXml.replace(/(\s*)<\/comicinfo\s*>/i, `\n${insertion}$1</ComicInfo>`)
  return {
    xml: Buffer.from(mergedXml, 'utf8'),
    fields: entries.map(([field]) => field),
    preserved: true,
    generated: false,
    merged: true,
  }
}

export async function createCbz(
  cbzPath: string,
  imagePaths: string[],
  comicInfo?: Buffer,
  options: { overwrite?: boolean; beforePublish?: () => Promise<void> } = {}
): Promise<string> {
  await ensureDirectory(cbzPath)
  const temporaryPath = path.join(
    path.dirname(cbzPath),
    `.${path.basename(cbzPath)}.${process.pid}.${randomUUID()}.tmp`
  )

  try {
    await new Promise<void>((resolve, reject) => {
      const zip = new ZipFile()
      const output = createWriteStream(temporaryPath)
      let settled = false

      function fail(error: Error): void {
        if (settled) {
          return
        }
        settled = true
        zip.outputStream.unpipe(output)
        output.destroy()
        reject(error)
      }

      output.on('error', fail)
      output.on('close', () => {
        if (!settled) {
          settled = true
          resolve()
        }
      })
      zip.on('error', fail)
      zip.outputStream.on('error', fail)
      zip.outputStream.pipe(output)

      let index = 0
      for (const imagePath of imagePaths) {
        index += 1
        const extension = path.extname(imagePath)
        const entryName = normalizeEntryName(index, extension)
        zip.addFile(imagePath, entryName, { compress: false })
      }

      if (comicInfo) {
        zip.addBuffer(comicInfo, 'ComicInfo.xml', { compress: false })
      }

      zip.end()
    })
    const digest = await fileDigest(temporaryPath)
    await options.beforePublish?.()
    const publish = options.overwrite ? rename : moveExclusive
    await publish(temporaryPath, cbzPath)
    return digest
  } catch (error) {
    try {
      await rm(temporaryPath, { force: true })
    } catch {
      // Preserve the original archive creation error.
    }
    throw error
  }
}

export async function readComicInfoXml(cbzPath: string): Promise<Buffer | undefined> {
  await access(cbzPath)
  return await new Promise<Buffer | undefined>((resolve, reject) => {
    yauzl.open(cbzPath, { lazyEntries: true }, (error, zipfile) => {
      if (error || !zipfile) {
        reject(error ?? new Error('Unable to open CBZ for ComicInfo.xml'))
        return
      }

      function handleClose(): void {
        zipfile.close()
      }
      zipfile.on('error', (error_) => {
        handleClose()
        reject(error_)
      })

      zipfile.readEntry()
      zipfile.on('entry', (entry) => {
        if (entry.fileName === 'ComicInfo.xml') {
          zipfile.openReadStream(entry, (streamError, stream) => {
            if (streamError || !stream) {
              handleClose()
              reject(streamError ?? new Error('Unable to read ComicInfo.xml'))
              return
            }
            const chunks: Buffer[] = []
            stream.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
            stream.on('error', (streamError_) => {
              handleClose()
              reject(streamError_)
            })
            stream.on('end', () => {
              handleClose()
              resolve(Buffer.concat(chunks))
            })
          })
          return
        }
        zipfile.readEntry()
      })

      zipfile.on('end', () => {
        handleClose()
        // eslint-disable-next-line unicorn/no-useless-undefined -- Promise<Buffer | undefined> needs an explicit value.
        resolve(undefined)
      })
    })
  })
}

export const pdf2cbzTestUtils = {
  buildComicInfoXml,
  getPdfPageCount,
  inspectCbzImageSet,
  mergeComicInfoXml,
  naturalSort,
  normalizeEntryName,
  readComicInfoXml,
  validateCbzAgainstPdf,
  validatePdfImageSet,
}
