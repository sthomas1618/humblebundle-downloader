import { Command } from 'commander'
import { registerPdf2CbzCommand } from '../../src/cli/commands/pdf2cbz'

function stream(data: string, attributes = '') {
  return `<< ${attributes} /Length ${data.length} >>\nstream\n${data}\nendstream`
}

// One tiny logo over vector art and text, or two logos on page one and none on page two.
export function comic(twoPages = false) {
  const logo = 'q 1 0 0 1 5 5 cm /Logo Do Q'
  const art = '0 0 1 rg 0 0 72 72 re f BT /F 10 Tf 5 25 Td 1 g (Hello) Tj ET'
  const page =
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 72 72] /Resources << /XObject << /Logo 5 0 R >> /Font << /F 6 0 R >> >>'
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    twoPages
      ? '<< /Type /Pages /Kids [3 0 R 7 0 R] /Count 2 >>'
      : '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    page + ' /Contents 4 0 R >>',
    stream([art, logo, twoPages ? logo : ''].join('\n')),
    stream(
      'x',
      '/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8'
    ),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  if (twoPages) objects.push(page + ' /Contents 8 0 R >>', stream(art))
  return buildPdf(objects)
}

export function publicationPdf(
  credit = 'Copper Kite #7. Published by St. Lantern, Kite and Company.',
  xmp = ''
) {
  return buildPdf(
    [
      xmp
        ? '<< /Type /Catalog /Pages 2 0 R /Metadata 7 0 R >>'
        : '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F 5 0 R >> >> /Contents 4 0 R >>',
      stream(`BT /F 12 Tf 40 700 Td (${credit}) Tj 0 -24 Td (Unrelated page content) Tj ET`),
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
      xmp
        ? '<< >>'
        : '<< /Title (Draft Template) /Publisher (Workshop Press) /Series (Copper Kite) >>',
      ...(xmp ? [stream(xmp, '/Type /Metadata /Subtype /XML')] : []),
    ],
    ' /Info 6 0 R'
  )
}

function buildPdf(objects: string[], trailer = '') {
  let pdf = '%PDF-1.4\n'
  let xref = '0000000000 65535 f \n'
  for (const [index, object] of objects.entries()) {
    xref += String(pdf.length).padStart(10, '0') + ' 00000 n \n'
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`
  }
  return (
    pdf +
    `xref\n0 ${objects.length + 1}\n${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R${trailer} >>\nstartxref\n${pdf.length}\n%%EOF\n`
  )
}

export async function runPdf2Cbz(...commandArguments: string[]) {
  const program = new Command().exitOverride()
  registerPdf2CbzCommand(program)
  await program.parseAsync(['pdf2cbz', ...commandArguments], { from: 'user' })
}
