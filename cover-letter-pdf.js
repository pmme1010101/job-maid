// A selectable-text cover letter PDF for the extension. The bundled pdf-lib
// handles normal Latin text; a canvas image is used only for individual lines
// containing characters unsupported by PDF's built-in Helvetica font.
async function generateCoverLetterPdfBytes({ text, name, email, phone, company, role }) {
  if (!globalThis.PDFLib) throw new Error('PDF library did not load. Reload Job Maid.');
  const { PDFDocument, StandardFonts, rgb } = globalThis.PDFLib;
  const pdf = await PDFDocument.create();
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const pageSize = [595.28, 841.89]; // A4
  const margin = 54;
  const maxWidth = pageSize[0] - margin * 2;
  const bodySize = 10.5;
  const lineHeight = 15.2;
  const ink = rgb(0.13, 0.15, 0.20);
  const muted = rgb(0.40, 0.43, 0.49);
  let page = pdf.addPage(pageSize);
  let y = pageSize[1] - 54;

  const normalize = value => String(value || '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2013\u2014\u2011]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/\u00a0/g, ' ')
    .replace(/[\u2022\u25cf]/g, '-');

  const canvas = typeof document !== 'undefined' ? document.createElement('canvas') : null;
  const ctx = canvas?.getContext('2d');
  function canEncode(value, font) {
    try { font.encodeText(value); return true; } catch (_) { return false; }
  }
  function width(value, font, size) {
    if (canEncode(value, font)) return font.widthOfTextAtSize(value, size);
    if (!ctx) throw new Error('A character in the letter cannot be rendered as PDF text.');
    ctx.font = `${size}px Arial, sans-serif`;
    return ctx.measureText(value).width;
  }
  function wrap(value, font, size) {
    const lines = [];
    let line = '';
    for (const word of normalize(value).split(/\s+/).filter(Boolean)) {
      const candidate = line ? `${line} ${word}` : word;
      if (width(candidate, font, size) <= maxWidth) { line = candidate; continue; }
      if (line) { lines.push(line); line = ''; }
      if (width(word, font, size) <= maxWidth) { line = word; continue; }
      // Long URLs or CJK runs may have no spaces.
      for (const char of word) {
        const next = line + char;
        if (line && width(next, font, size) > maxWidth) {
          lines.push(line);
          line = char;
        } else line = next;
      }
    }
    if (line) lines.push(line);
    return lines.length ? lines : [''];
  }
  function nextPageIfNeeded(height) {
    if (y - height >= margin + 16) return;
    page = pdf.addPage(pageSize);
    y = pageSize[1] - margin;
  }
  async function drawLine(value, font = regular, size = bodySize, color = ink) {
    const rendered = normalize(value);
    nextPageIfNeeded(lineHeight);
    if (canEncode(rendered, font)) {
      page.drawText(rendered, { x: margin, y, size, font, color });
    } else {
      if (!ctx) throw new Error('This PDF needs a browser canvas for non-Latin characters.');
      const scale = 3;
      canvas.width = Math.ceil(maxWidth * scale);
      canvas.height = Math.ceil((size + 6) * scale);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = '#222733';
      ctx.font = `${font === bold ? 'bold ' : ''}${size * scale}px Arial, sans-serif`;
      ctx.textBaseline = 'alphabetic';
      ctx.fillText(rendered, 0, (size + 1) * scale);
      const png = await pdf.embedPng(canvas.toDataURL('image/png'));
      page.drawImage(png, { x: margin, y: y - 2, width: maxWidth, height: size + 6 });
    }
    y -= lineHeight;
  }

  const candidate = normalize(name || 'Applicant');
  for (const line of wrap(candidate, bold, 16)) await drawLine(line, bold, 16);
  y -= 4;
  const contact = [email, phone].filter(Boolean).join('  |  ');
  if (contact) {
    for (const line of wrap(contact, regular, 9)) await drawLine(line, regular, 9, muted);
  }
  const target = [role, company].filter(Boolean).join('  |  ');
  if (target) {
    y -= 8;
    for (const line of wrap(target, bold, 10)) await drawLine(line, bold, 10);
  }
  y -= 10;
  page.drawLine({ start: { x: margin, y }, end: { x: pageSize[0] - margin, y },
    thickness: 0.8, color: rgb(0.39, 0.35, 0.78) });
  y -= 22;

  for (const paragraph of String(text || '').trim().split(/\n\s*\n/)) {
    const trimmed = paragraph.trim();
    if (!trimmed) continue;
    const parts = /^(?:sincerely|kind regards|best regards|yours truly)[,\s]/i.test(trimmed)
      ? trimmed.split(/\n/).map(part => part.trim()).filter(Boolean)
      : [trimmed.replace(/\s*\n\s*/g, ' ')];
    for (const part of parts) {
      for (const line of wrap(part, regular, bodySize)) await drawLine(line);
    }
    y -= 10;
  }

  const pages = pdf.getPages();
  pages.forEach((item, index) => item.drawText(`${index + 1} / ${pages.length}`, {
    x: pageSize[0] - margin - 30, y: 27, size: 8, font: regular, color: muted
  }));
  return pdf.save();
}

if (typeof window !== 'undefined') window.generateCoverLetterPdfBytes = generateCoverLetterPdfBytes;
if (typeof module !== 'undefined') module.exports = { generateCoverLetterPdfBytes };
