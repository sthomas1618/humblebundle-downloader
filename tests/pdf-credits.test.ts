import { describe, expect, it } from 'bun:test'

import { parsePdfCredits, seriesFromTitle, usablePdfTitle } from '../src/download/pdf-credits'

describe('PDF publication credits', () => {
  it('accepts short titles corroborated by the filename while rejecting unrelated labels', () => {
    for (const title of ['AI', 'Ox', 'Q2']) {
      expect(usablePdfTitle(title, title + '.pdf')).toBe(true)
      expect(usablePdfTitle(title, 'Unrelated Book.pdf')).toBe(false)
    }
    expect(usablePdfTitle('AI', 'Train.pdf')).toBe(false)
    expect(usablePdfTitle('AI', 'ai.pdf')).toBe(true)
  })

  it('separates trailing publication dates without stripping numbers from names', () => {
    for (const date of ['2025', 'March 2025', 'MARCH 2025']) {
      expect(
        parsePdfCredits('', 'Published by Lantern Press in ' + date + '.', 'sample.pdf')[
          'pdf-text:publisher'
        ]
      ).toBe('Lantern Press')
    }
    for (const name of ['Studio 2025', 'March House', 'Books in Bloom']) {
      expect(
        parsePdfCredits('', 'Published by ' + name + '.', 'sample.pdf')['pdf-text:publisher']
      ).toBe(name)
    }
    expect(
      parsePdfCredits('', 'Published by Lantern Press in 2025 or 2026.', 'sample.pdf')[
        'pdf-text:publisher'
      ]
    ).toBeUndefined()
  })

  it('recovers a wrapped publisher or declines an ambiguous first line', () => {
    const wrapped = 'Published by Lantern\nRiver House. All rights reserved.'
    expect(parsePdfCredits('', wrapped, 'sample.pdf')['pdf-text:publisher']).toBe(
      'Lantern River House'
    )
    const unclear = 'Published by Lantern\nDesigned by North Studio.'
    expect(parsePdfCredits('', unclear, 'sample.pdf')['pdf-text:publisher']).toBeUndefined()
    expect(
      parsePdfCredits('', 'Published by St. Lantern\nRiver House.', 'sample.pdf')[
        'pdf-text:publisher'
      ]
    ).toBe('St. Lantern River House')
  })

  it('skips licensing credits and continues to a direct publisher credit', () => {
    const license = 'Published by arrangement with North Press.'
    expect(parsePdfCredits('', license, 'sample.pdf')).toEqual({})
    expect(
      parsePdfCredits('', license + '\nPublished by Lantern Press.', 'sample.pdf')[
        'pdf-text:publisher'
      ]
    ).toBe('Lantern Press')
  })

  it('keeps internal publisher commas and strips trailing legal suffixes', () => {
    const text = 'Published by Kite, Lantern and Company, LLC. Copyright 2025.'
    expect(parsePdfCredits('', text, 'sample.pdf')['pdf-text:publisher']).toBe(
      'Kite, Lantern and Company'
    )
  })

  it('compares only explicit issue numbers, ignoring years and volumes', () => {
    const title = 'Copper Kite Issue 7'
    expect(usablePdfTitle(title, '2025 - Copper Kite Issue 7.pdf')).toBe(true)
    expect(usablePdfTitle(title, 'Copper Kite Vol 2.pdf')).toBe(true)
    expect(usablePdfTitle(title, 'Copper Kite #008.pdf')).toBe(false)
    expect(usablePdfTitle(title, 'Copper_Kite_Issue_08.pdf')).toBe(false)
  })

  it('requires more than a period before a publisher credit to infer a title', () => {
    const text = 'Printed in Canada. Published by Lantern Press.'
    expect(parsePdfCredits('Title: Copper Kite', text, 'sample.pdf')).toEqual({
      'pdfinfo:Title': 'Copper Kite',
      'pdf-text:publisher': 'Lantern Press',
    })
  })

  it('keeps publisher abbreviations and initials without absorbing the following sentence', () => {
    for (const publisher of ["St. Beacon's Press", 'A. B. Lantern Books', 'R.K. Paperworks']) {
      const text = 'Published by ' + publisher + '. All rights reserved.'
      expect(parsePdfCredits('', text, 'sample.pdf')['pdf-text:publisher']).toBe(publisher)
    }
    expect(
      parsePdfCredits('', 'Published by St.', 'sample.pdf')['pdf-text:publisher']
    ).toBeUndefined()
  })

  it('retains a slash in a title while excluding paths and URLs', () => {
    expect(usablePdfTitle('Signal/Noise Handbook', 'sample.pdf')).toBe(true)
    for (const value of [
      '/tmp/draft',
      '../work/draft',
      'C:/work/draft',
      'https://example.org/book',
      'work/draft.pdf',
    ]) {
      expect(usablePdfTitle(value, 'sample.pdf')).toBe(false)
    }
  })

  it('does not promote publication prose over embedded titles', () => {
    for (const prefix of [
      'First',
      'Originally',
      'This edition',
      'First published in 1982 and later',
    ]) {
      const text = prefix + ' published by Lantern Press.'
      expect(parsePdfCredits('Title: First Flight', text, 'First Flight.pdf')).toEqual({
        'pdfinfo:Title': 'First Flight',
        'pdf-text:publisher': 'Lantern Press',
      })
    }
  })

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
    for (const title of ['Workshop template', 'Document', 'Draft.indd', 'C H A P T E R T W O']) {
      expect(usablePdfTitle(title, 'Moon_04_Digital.pdf')).toBe(false)
    }
    expect(usablePdfTitle('A New Moon', 'Moon_04_Digital.pdf')).toBe(true)
    expect(usablePdfTitle('Paper Beacon Issue 73', 'Moon_Issue_04_Digital.pdf')).toBe(false)
  })

  it('infers series only from numbered titles', () => {
    expect(seriesFromTitle('Dawn: Chapter 7')).toBe('Dawn')
    expect(seriesFromTitle('Moon (Volume 1 TPB)')).toBe('Moon')
    expect(seriesFromTitle('Night #2')).toBe('Night')
    expect(seriesFromTitle('A Moonlit Night')).toBeUndefined()
  })
})
