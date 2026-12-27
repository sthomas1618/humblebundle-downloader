import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { fileDigest, guardFile } from '../utils/safe-files'
import {
  collectImages,
  createCbz,
  getPdfPageCount,
  mergeComicInfoXml,
  naturalSort,
  readComicInfoXml,
  runPdfRender,
  validatePdfImageSet,
  type ComicInfoFields,
  type PdfRenderImageFormat,
} from './pdf2cbz-helpers'

export { pdf2cbzTestUtils } from './pdf2cbz-helpers'

export type Pdf2CbzOptions = {
  cbzPath: string
  overwrite?: boolean
  expectedPdfSha256?: string
  expectedCbzSha256?: string
  keepTemp?: boolean
  renderFallback?: boolean
  renderImageFormat?: PdfRenderImageFormat
  renderJpegQuality?: number
  renderTool?: 'pdftoppm' | 'mutool'
  comicInfoFields?: ComicInfoFields
}

export type Pdf2CbzResult = {
  cbzPath: string
  pdfSha256: string
  cbzSha256: string
  temporaryDirectory: string
  imageCount: number
  usedRenderFallback: boolean
  conversionMode: 'extracted' | 'rendered'
  renderImageFormat?: PdfRenderImageFormat
  pageCount: number
  validationWarnings: string[]
  comicInfoPreserved: boolean
  comicInfoGenerated: boolean
  comicInfoMerged: boolean
  comicInfoFields: string[]
}

export async function convertPdfToCbz(
  pdfPath: string,
  options: Pdf2CbzOptions
): Promise<Pdf2CbzResult> {
  const checkSource = await guardFile(pdfPath)
  const pdfSha256 = await fileDigest(pdfPath)
  if (options.expectedPdfSha256 && options.expectedPdfSha256 !== pdfSha256)
    throw new Error('Source PDF changed before repair.')
  const checkTarget = options.expectedCbzSha256 ? await guardFile(options.cbzPath) : undefined
  if (
    options.expectedCbzSha256 &&
    options.expectedCbzSha256 !== (await fileDigest(options.cbzPath))
  )
    throw new Error('CBZ changed before repair.')
  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), 'hbd-pdf2cbz-'))
  const renderImageFormat = options.renderImageFormat ?? 'png'
  let preservedComicInfo: Buffer | undefined

  try {
    try {
      preservedComicInfo = await readComicInfoXml(options.cbzPath)
    } catch {
      // ignore missing ComicInfo.xml
    }

    const pageCount = await getPdfPageCount(pdfPath)
    // An embedded image can be a logo or background under text and vector
    // overlays. Only a page renderer establishes coverage of all layers.
    await runPdfRender(
      pdfPath,
      temporaryDirectory,
      options.renderTool ?? 'pdftoppm',
      renderImageFormat,
      options.renderJpegQuality
    )
    const images = await collectImages(temporaryDirectory)
    if (images.length === 0) throw new Error('No PDF pages were rendered.')
    const finalValidation = validatePdfImageSet(images, pageCount)
    if (!finalValidation.valid) {
      throw new Error(
        `Generated image set failed validation: ${finalValidation.reasons.join('; ')}.`
      )
    }

    images.sort((a, b) => naturalSort(path.basename(a), path.basename(b)))
    const comicInfo = mergeComicInfoXml(preservedComicInfo, options.comicInfoFields ?? {})
    const cbzSha256 = await createCbz(options.cbzPath, images, comicInfo.xml, {
      overwrite: options.overwrite || Boolean(checkTarget),
      async beforePublish() {
        await checkSource()
        await checkTarget?.()
      },
    })

    return {
      cbzPath: options.cbzPath,
      temporaryDirectory,
      imageCount: images.length,
      pdfSha256,
      cbzSha256,
      usedRenderFallback: true,
      conversionMode: 'rendered',
      renderImageFormat,
      pageCount,
      validationWarnings: [],
      comicInfoPreserved: comicInfo.preserved,
      comicInfoGenerated: comicInfo.generated,
      comicInfoMerged: comicInfo.merged,
      comicInfoFields: comicInfo.fields,
    }
  } finally {
    if (!options.keepTemp) {
      await rm(temporaryDirectory, { recursive: true, force: true })
    }
  }
}
