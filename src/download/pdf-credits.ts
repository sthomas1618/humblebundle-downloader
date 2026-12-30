import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

export async function readPdfCredits(filePath: string) {
  const filename = path.resolve(filePath)
  const warnings: string[] = []
  async function read(tool: string, arguments_: string[]) {
    try {
      const { stdout } = await run(
        tool,
        [...arguments_, filename, ...(tool === 'pdftotext' ? ['-'] : [])],
        {
          encoding: 'utf8',
          timeout: 15_000,
          maxBuffer: 1024 * 1024,
          windowsHide: true,
        }
      )
      return stdout
    } catch (error) {
      warnings.push(tool + ': ' + ((error as NodeJS.ErrnoException).code ?? 'failed'))
      return ''
    }
  }

  const info = await read('pdfinfo', ['-custom'])
  const text = await read('pdftotext', ['-l', '6'])
  return { fields: parsePdfCredits(info, text, filename), warnings }
}

const publisherAbbreviation = /\b(?:[a-z]|st|mt|dr|bros)$/i

function publisherFromCredit(credit: string) {
  if (
    /^(?:(?:special|exclusive)\s+)?(?:arrangement|agreement|permission|licen[cs]e)\b/i.test(credit)
  )
    return
  const [first, next] = credit.split('\n', 2)
  let line = first.trim()
  // Continue only if the next line looks like the end of a publisher name.
  // Otherwise an unterminated first line is too ambiguous for routing.
  const terminated =
    /[(;©]/.test(line) ||
    [...line.matchAll(/\./g)].some(
      (period) => !publisherAbbreviation.test(line.slice(0, period.index))
    )
  if (next !== undefined && !terminated) {
    const continuation = next
      .trim()
      .match(
        /^([\p{L}\d &'’,-]{0,60}\b(?:house|press|books|media|publishing|publishers|comics|entertainment|studios|company))(?=[.,;(©]|$)/iu
      )
    if (!continuation || /\b(?:by|copyright|printed|rights)\b/i.test(continuation[1])) return
    line += ' ' + continuation[1]
  }
  line = line.split(/[(;©]|,\s*(?:copyright|all rights|printed|united states|\d{4}\b)/i, 1)[0]
  // A period after an initial or abbreviation may be internal to the name.
  let end = line.length
  for (const period of line.matchAll(/\./g)) {
    const prefix = line.slice(0, period.index)
    if (publisherAbbreviation.test(prefix)) {
      const rest = line.slice(period.index + 1).trimStart()
      if (!rest || /^(?:copyright|all rights|first printing)\b/i.test(rest)) return
      continue
    }
    end = period.index
    break
  }
  let name = line.slice(0, end).trim()
  const dateClause =
    /\s+in\s+(?:(?:january|february|march|april|may|june|july|august|september|october|november|december)\s+)?\d{4}$/i
  name = name.replace(dateClause, '')
  // An unclear date clause must not become a high-confidence publisher name.
  if (/\s+in\s+.*\b\d{4}\b/i.test(name)) return
  name = name.replace(/,?\s+(?:llc|inc|ltd|co)$/i, '')
  if (name.length >= 2 && name.length <= 100) return name
}

export function parsePdfCredits(info: string, text: string, filename: string) {
  const fields: Record<string, string> = {}
  for (const [, key, value] of info.matchAll(/^(Title|Publisher|Series):[\t ]*(.+)$/gm)) {
    if (value.trim()) fields['pdfinfo:' + key] = value.trim()
  }

  // Some fonts split words at each lowercase i, including the publication credit.
  const pages = text.replaceAll('\r', '').split('\f')
  for (const page of pages) {
    const body = page
      .replaceAll(/publi\s+shed/gi, 'Published')
      .replaceAll(/comi\s+cs/gi, 'Comics')
      .replaceAll(/:\s*\n(?=chapter\b)/gi, ': ')
    for (const [, key, value] of body.matchAll(/^(title|series):[\t ]+(.+)$/gim)) {
      fields['pdf-text:' + key.toLowerCase()] ??= value.trim()
    }
    for (const credit of body.matchAll(/\b(?:published\s+by|publisher:)\s+/gi)) {
      const start = credit.index + credit[0].length
      const publisher = publisherFromCredit(body.slice(start, start + 256))
      if (!publisher) continue
      fields['pdf-text:publisher'] ??= publisher
      const before = body.slice(0, credit.index)
      const title = before
        .trimEnd()
        .replace(/funded by [^\n]+$/i, '')
        .trimEnd()
        .split('\n')
        .at(-1)
        ?.replace(/[\s&.©®]+$/, '')
      const candidate = title && cleanCreditTitle(title)
      if (
        candidate &&
        !/^(?:first|originally|this edition)$/i.test(candidate) &&
        (matchesFilename(candidate, filename) || seriesFromTitle(candidate)) &&
        !/copyright|rights reserved|print(?:ed|ing)|written by|illustrated by|^author:|^series:/i.test(
          candidate
        )
      ) {
        fields['pdf-text:title'] ??= candidate
      }
      break
    }
    const issue = body.match(
      /^([^\n]{2,100}?(?:#\s*\d+|\b(?:chapter|annual|season)\s+\w+))™?(?:[ ,.]+\w+,?\s+\d{4})?\.?\s*(?:copyright|first printing)/im
    )
    if (issue) fields['pdf-text:title'] ??= cleanCreditTitle(issue[1])
    const imprint = body
      .trimStart()
      .match(
        /^([^\n]{2,60}?(?: studios|\s+c\s*o\s*m\s*i\s*c\s*s))\s+(?:in association with|p\s*r\s*e\s*s\s*e\s*n\s*t\s*s)\b/i
      )
    if (imprint)
      fields['pdf-text:imprint'] ??= imprint[1].replace(/\s+c\s*o\s*m\s*i\s*c\s*s$/i, ' Comics')
  }
  // Accept a short cover heading only when the filename corroborates it.
  const cover = pages[0]
    .trim()
    .split(/\n+/)
    .map((line) => line.trim())
  if (
    cover.length <= 3 &&
    cover.every((line) => line.length >= 4 && matchesFilename(line, filename))
  ) {
    fields['pdf-text:title'] ??= cover.join(' ')
  }
  // Use the filename only to verify a fragmented title found next to an issue number.
  const stem = path.parse(filename).name.match(/^(.+?)\s+(#\d+|vol\.?\s*\d+)\b/i)
  if (stem && fields['pdf-text:publisher']) {
    const compact = text.replaceAll(/\s+/g, '').toLowerCase()
    const name = stem[1].replaceAll(/\s+/g, '').toLowerCase()
    const number = stem[2].replaceAll(/\D/g, '')
    const suffix = stem[2].startsWith('#') ? '#' + number : ':volume' + number
    const position = compact.indexOf(name + suffix + '.publishedby')
    if (position >= 0) {
      const article = compact.slice(0, position).endsWith('the') ? 'The ' : ''
      fields['pdf-text:title'] = article + stem[1] + ' ' + stem[2]
    }
  }
  return fields
}

function normalizeTitle(value: string) {
  return value.toLowerCase().replaceAll(/[^\p{L}\d]/gu, '')
}

function matchesFilename(title: string, filename: string) {
  const key = normalizeTitle(title)
  return key.length >= 3 && normalizeTitle(path.parse(filename).name).includes(key)
}

function cleanCreditTitle(value: string) {
  return value
    .replace(/[,.]\s*[A-Za-z]+,?\s+\d{4}$/, '')
    .replaceAll(/\s*®\s*/g, ' ')
    .replace(/#\s+/, '#')
    .trim()
}

export function usablePdfTitle(value: string, filename: string) {
  if (
    /^[a-z]{1,2}\d*$/i.test(value) &&
    normalizeTitle(value) !== normalizeTitle(path.parse(filename).name)
  )
    return false
  if (path.win32.isAbsolute(value) || /^(?:\.{1,2}\/|~\/|[a-z]+:\/\/|file:)/i.test(value))
    return false
  if (/^(?:season|chapter|issue|volume|book)(?:\d+|one|two|three)$/i.test(normalizeTitle(value))) {
    return false
  }
  const issue = value.match(/\bissue\s*#?\s*(\d+)\b/i)
  const fileIssue = path
    .parse(filename)
    .name.match(/(?:^|[\s_-])(?:issue[\s_-]*#?|#)\s*(\d+)(?=[\s_-]|$)/i)
  if (issue && fileIssue && Number(issue[1]) !== Number(fileIssue[1])) return false
  return (
    value.length <= 180 &&
    /\p{L}/u.test(value) &&
    !/[\\_�]|\.(?:pdf|indd|psd)$|\b(?:untitled|template|cover package|inside cover|back cover|cover collection|layout copy|trade dressing|company ad|dustjacket|standard single page)\b|^(?:print|title|document|issue\s*\d+|#\s*\d+)$/i.test(
      value
    ) &&
    !/\p{Cc}/u.test(value)
  )
}

export function seriesFromTitle(title: string) {
  const match = title.match(
    /^(.+?)(?:#\s*\d+|\b(?:vol(?:ume)?\.?|book|issue|chapter|annual|season)\s*(?:\d+|one|two|three)\b)/i
  )
  return match?.[1].replace(/[\s(,:-]+$/, '') || undefined
}
