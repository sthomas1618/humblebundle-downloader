import { createHash } from 'node:crypto'
import type { ApiClient, OrderResponse } from '../../src/api/client'

export type CatalogOrder = {
  bundle: string
  products: {
    title: string
    files: { name: string; body: string | Uint8Array; platform?: string; modified?: string }[]
  }[]
}

async function unexpected(url: string): Promise<never> {
  throw new Error('Unexpected fixture request: ' + url)
}

export function mockCatalog(catalog: Record<string, CatalogOrder>) {
  const requests: string[] = []
  const orders = new Map<string, OrderResponse>()
  const files = new Map<string, { body: Buffer; modified: string }>()
  for (const [key, order] of Object.entries(catalog)) {
    orders.set(key, {
      product: { human_name: order.bundle },
      subproducts: order.products.map((product, productIndex) => ({
        human_name: product.title,
        downloads: product.files.map((file, fileIndex) => {
          if (!file.name || /[#/?\\]/.test(file.name) || ['.', '..'].includes(file.name))
            throw new Error('Expected a filename')
          const web = `https://catalog.invalid/${encodeURIComponent(key)}/${productIndex}/${fileIndex}/${file.name}`
          const body = Buffer.from(file.body)
          files.set(web, { body, modified: file.modified ?? 'Mon, 01 Jan 2024 00:00:00 GMT' })
          return {
            platform: file.platform ?? 'ebook',
            download_struct: [
              {
                url: { web },
                file_size: body.length,
                md5: createHash('md5').update(body).digest('hex'),
              },
            ],
          }
        }),
      })),
    })
  }

  const client: ApiClient = {
    session: {},
    fetchJson: unexpected,
    fetchText: unexpected,
    async getLibraryPage() {
      requests.push('library')
      return (
        '<script id="user-home-json-data">' +
        JSON.stringify({ gamekeys: [...orders.keys()] }) +
        '</script>'
      )
    },
    async getOrderDetails(key) {
      requests.push('order ' + key)
      const order = orders.get(key)
      if (!order) throw new Error('Unknown fixture order: ' + key)
      return structuredClone(order)
    },
    getTroveProducts: async () => unexpected('Trove'),
    signTroveDownload: unexpected,
  }

  async function transfer(input: Parameters<typeof fetch>[0], init?: RequestInit) {
    const url = input instanceof Request ? input.url : String(input)
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET')
    requests.push(method + ' ' + url)
    const file = files.get(url)
    if (!file || !['HEAD', 'GET'].includes(method)) return unexpected(url)
    return new Response(method === 'HEAD' ? undefined : new Uint8Array(file.body), {
      headers: { 'Last-Modified': file.modified, 'Content-Length': String(file.body.byteLength) },
    })
  }
  return { client, requests, transfer }
}
