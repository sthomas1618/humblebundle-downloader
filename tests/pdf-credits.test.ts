import { describe, expect, it } from 'bun:test'

import { parsePdfCredits, seriesFromTitle, usablePdfTitle } from '../src/download/pdf-credits'

describe('PDF publication credits', () => {
  it('separates custom fields from labeled page text without retaining page contents', () => {
    expect(
      parsePdfCredits(
        'Title: Draft\r\nSeries: A World\r\nPublisher: Éditions Nord\r\nAuthor: Someone',
        'Title: A World #4\nSeries: A World\nPublished by North Press, LLC.\nPrivate text',
        'book.pdf'
      )
    ).toEqual({
      'pdfinfo:Title': 'Draft',
      'pdfinfo:Series': 'A World',
      'pdfinfo:Publisher': 'Éditions Nord',
      'pdf-text:title': 'A World #4',
      'pdf-text:series': 'A World',
      'pdf-text:publisher': 'North Press',
    })
  })

  it('uses a matching filename to recover fragmented text but never invents a title from it', () => {
    const text = 'Hi\ngh Tide #3.Publi\nshed by Bay Comi\ncs.Copyright 2025'
    expect(parsePdfCredits('', text, 'High Tide #3 - Digital.pdf')).toEqual({
      'pdf-text:title': 'High Tide #3',
      'pdf-text:publisher': 'Bay Comics',
    })
    expect(parsePdfCredits('', '', 'High Tide #3.pdf')).toEqual({})
  })

  it('handles dated credits and wrapped publisher names', () => {
    expect(
      parsePdfCredits(
        '',
        'RIVER #5™. First printing. May 2025.\nCopyright © 2025. Published\nby River\nEntertainment, Inc.',
        'book.pdf'
      )
    ).toEqual({
      'pdf-text:title': 'RIVER #5',
      'pdf-text:publisher': 'River Entertainment',
    })
    expect(
      parsePdfCredits('', 'Dawn: Annual 2. July, 2025. Published by Day Press LLC.', 'book.pdf')[
        'pdf-text:title'
      ]
    ).toBe('Dawn: Annual 2')
  })

  it('ignores generic credits, production labels and conflicting issue numbers', () => {
    expect(
      parsePdfCredits('', 'An Artist\nPublished by North Press.', 'book.pdf')['pdf-text:title']
    ).toBeUndefined()
    for (const title of [
      'Workshop template',
      'Document',
      'Draft.indd',
      'Paper Beacon Issue 73',
      'C H A P T E R T W O',
    ]) {
      expect(usablePdfTitle(title, 'Moon_04_Digital.pdf')).toBe(false)
    }
    expect(usablePdfTitle('A New Moon', 'Moon_04_Digital.pdf')).toBe(true)
  })

  it('infers series only from numbered titles', () => {
    expect(seriesFromTitle('Dawn: Chapter 7')).toBe('Dawn')
    expect(seriesFromTitle('Moon (Volume 1 TPB)')).toBe('Moon')
    expect(seriesFromTitle('Night #2')).toBe('Night')
    expect(seriesFromTitle('A Moonlit Night')).toBeUndefined()
  })
})
