import type { ScanLibraryConfig } from '../config'

export const mediaKinds = ['books', 'comics', 'manga'] as const
export type MediaKind = (typeof mediaKinds)[number]
export type MediaScore = Record<MediaKind, number>

export function emptyMediaScore(): MediaScore {
  return {
    books: 0,
    comics: 0,
    manga: 0,
  }
}

export function getLibraryMedia(library: ScanLibraryConfig): MediaKind | undefined {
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

export function mediaScoreFromSignal(signal: string, media: MediaKind): number {
  const prefix = `${media}:`
  if (!signal.startsWith(prefix)) {
    return 0
  }
  const score = Number(signal.slice(prefix.length).split(':').at(-1))
  return Number.isFinite(score) ? score : 0
}

export function chooseDominantMedia(scores: MediaScore): MediaKind | undefined {
  const ranked = mediaKinds
    .map((media) => ({ media, score: scores[media] }))
    .sort((left, right) => right.score - left.score)
  return ranked[0] && ranked[0].score > 0 && ranked[0].score > (ranked[1]?.score ?? 0)
    ? ranked[0].media
    : undefined
}
