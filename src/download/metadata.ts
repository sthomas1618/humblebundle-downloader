import path from 'node:path'
import { isRecord, readState, writeState } from './state'

import type { OrderResponse } from '../api/client'

export type MetadataDownload = {
  cacheKey: string
  filename: string
  extension: string
  platform: string
  fileSize?: number
  md5?: string
}

export type MetadataProduct = {
  productTitle: string
  downloads: MetadataDownload[]
}

export type MetadataOrder = {
  orderId: string
  bundleTitle: string
  products: MetadataProduct[]
  updatedAt: string
}

export type MetadataData = {
  version: 1
  updatedAt: string
  orders: Record<string, MetadataOrder>
}

const METADATA_FILE = '.metadata.json'

function emptyMetadata(): MetadataData {
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    orders: {},
  }
}

function getFilenameFromUrl(url: string): string {
  const withoutQuery = url.split('?')[0] ?? url
  const parts = withoutQuery.split('/')
  return parts.at(-1) ?? url
}

function getExtension(filename: string): string {
  return filename.split('.').pop()?.toLowerCase() ?? ''
}

function normalizeMetadata(data: unknown): MetadataData {
  if (!isRecord(data) || data.version !== 1 || !isRecord(data.orders))
    throw new Error('Invalid or unsupported metadata snapshot')
  for (const [key, order] of Object.entries(data.orders)) {
    if (
      !isRecord(order) ||
      typeof order.orderId !== 'string' ||
      typeof order.bundleTitle !== 'string' ||
      !Array.isArray(order.products)
    )
      throw new Error(`Invalid metadata order ${key}`)
    for (const product of order.products) {
      if (
        !isRecord(product) ||
        typeof product.productTitle !== 'string' ||
        !Array.isArray(product.downloads) ||
        !product.downloads.every(
          (item) =>
            isRecord(item) && typeof item.filename === 'string' && typeof item.cacheKey === 'string'
        )
      )
        throw new Error(`Invalid product in order ${key}`)
    }
  }
  return {
    ...data,
    version: 1,
    orders: data.orders as MetadataData['orders'],
    updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : new Date().toISOString(),
  }
}

export function resolveMetadataPath(libraryPath: string, metadataPath?: string): string {
  return metadataPath ? path.resolve(metadataPath) : path.join(libraryPath, METADATA_FILE)
}

export async function loadMetadata(
  libraryPath: string,
  metadataPath?: string
): Promise<MetadataData> {
  return readState(resolveMetadataPath(libraryPath, metadataPath), normalizeMetadata, emptyMetadata)
}

export async function saveMetadata(
  libraryPath: string,
  metadata: MetadataData,
  metadataPathOverride?: string
): Promise<void> {
  metadata.updatedAt = new Date().toISOString()
  const metadataPath = resolveMetadataPath(libraryPath, metadataPathOverride)
  await writeState(metadataPath, JSON.stringify(metadata, undefined, 2) + '\n')
}

export function upsertOrderMetadata(
  metadata: MetadataData,
  orderId: string,
  order: OrderResponse
): void {
  const updatedAt = new Date().toISOString()
  metadata.updatedAt = updatedAt
  metadata.orders[orderId] = {
    orderId,
    bundleTitle: order.product.human_name,
    updatedAt,
    products: order.subproducts.map((product) => ({
      productTitle: product.human_name,
      downloads: product.downloads.flatMap((downloadType) =>
        downloadType.download_struct.flatMap((fileType) => {
          const url = fileType.url?.web
          if (!url) {
            return []
          }
          const filename = getFilenameFromUrl(url)
          return [
            {
              cacheKey: `${orderId}:${filename}`,
              filename,
              extension: getExtension(filename),
              platform: downloadType.platform,
              fileSize: fileType.file_size,
              md5: fileType.md5,
            },
          ]
        })
      ),
    })),
  }
}
