import { describe, expect, it } from 'bun:test'
import {
  chooseDominantMedia,
  emptyMediaScore,
  getLibraryMedia,
  mediaScoreFromSignal,
} from '../src/utils/media'

describe('shared media scoring', () => {
  it('recognizes whole media labels in names and paths with manga before comics before books', () => {
    expect(getLibraryMedia({ name: 'Comics', path: 'Books/MANGA' })).toBe('manga')
    expect(getLibraryMedia({ name: 'Books', path: String.raw`Media\Comic` })).toBe('comics')
    expect(getLibraryMedia({ name: 'Book', path: 'Media' })).toBe('books')
    expect(getLibraryMedia({ name: 'Notebooks', path: 'Media/ComicArt' })).toBeUndefined()
  })

  it('reads only finite scores for the requested media kind', () => {
    const signal = 'comics:publisher-focused-tendency:8'
    expect(mediaScoreFromSignal(signal, 'comics')).toBe(8)
    expect(mediaScoreFromSignal(signal, 'books')).toBe(0)
    expect(mediaScoreFromSignal('books:format:invalid', 'books')).toBe(0)
    expect(mediaScoreFromSignal('books:format:Infinity', 'books')).toBe(0)
  })

  it('requires a unique positive leader without sharing scores across products', () => {
    const scores = emptyMediaScore()
    expect(chooseDominantMedia(scores)).toBeUndefined()
    scores.manga = 3
    expect(chooseDominantMedia(scores)).toBe('manga')
    scores.comics = 3
    expect(chooseDominantMedia(scores)).toBeUndefined()
    scores.books = 4
    expect(chooseDominantMedia(scores)).toBe('books')
    expect(emptyMediaScore()).toEqual({ books: 0, comics: 0, manga: 0 })
  })
})
