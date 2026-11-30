// =============================================
// JOB MAID - PDF Resume Generator v2
// Matches Simplify resume format exactly
// =============================================

class ResumePDFGenerator {
  constructor() {
    this.pageWidth = 595.28;
    this.pageHeight = 841.89;
    this.margin = { top: 48, bottom: 48, left: 54, right: 54 };
    this.contentWidth = this.pageWidth - this.margin.left - this.margin.right;
    this.currentY = 0;
    this.pages = [];
    this.currentPage = [];
    this.F = { r: '/F1', b: '/F2', i: '/F3' };
    this.S = { name: 14, contact: 8.5, section: 10, company: 9.5, role: 9.5, body: 9.5, bullet: 9.5, skills: 9 };
  }

  generate(resumeText) {
    this.pages = [];
    this.currentPage = [];
    this.currentY = this.pageHeight - this.margin.top;
    const lines = resumeText.split('\n');
    let i = 0;
    let nameDrawn = false;

    while (i < lines.length) {
      const line = lines[i].trim();
      i++;
      if (!line) { this.currentY -= 4; continue; }

      if (!nameDrawn && /^[A-Z][A-Z\s]+$/.test(line) && line.length < 30) {
        this.drawCentered(line, this.S.name, this.F.b);
        this.currentY -= 6;
        this.drawLine();
        this.currentY -= 6;
        nameDrawn = true;
      } else if (line.includes('@') && line.includes('|')) {
        this.drawCentered(line, this.S.contact, this.F.r, [0.35, 0.35, 0.35]);
        this.currentY -= 10;
      } else if (/^[A-Z][A-Z\s&]{3,}$/.test(line) && line.length < 40) {
        this.currentY -= 6;
        this.checkPage(22);
        this.addText(line, this.margin.left, this.S.section, this.F.b);
        this.currentY -= 4;
        this.drawLine();
        this.currentY -= 8;
      } else if (/\|/.test(line) && /[^|]+\|[^|]+/.test(line) && !/\d{4}/.test(line)) {
        this.currentY -= 2;
        this.checkPage(14);
        this.addText(line, this.margin.left, this.S.company, this.F.r);
        this.currentY -= this.S.company + 2;
      } else if (/\|/.test(line) && /\d{4}/.test(line)) {
        this.drawSplitLine(line, this.S.role);
      } else if (/(?:University|College|Institute|School)/i.test(line) && /\d{4}/.test(line)) {
        this.drawSplitLine(line, this.S.body);
      } else if (/^(?:Master|Bachelor|MBA|Ph\.?D)/i.test(line)) {
        this.checkPage(14);
        this.addText(line, this.margin.left, this.S.body, this.F.r);
        this.currentY -= this.S.body + 5;
      } else if (/^[-]/.test(line)) {
        this.drawBullet(line.replace(/^[-]\s*/, ''));
      } else if (/^Key client/i.test(line)) {
        this.checkPage(14);
        this.addText(line, this.margin.left, this.S.body, this.F.i);
        this.currentY -= this.S.body + 3;
      } else if (/^(?:Skills|Languages|Interests):/i.test(line)) {
        this.drawWrapped(line, this.S.skills, this.F.r);
      } else {
        this.drawWrapped(line, this.S.body, this.F.r);
      }
    }
    if (this.currentPage.length > 0) this.pages.push(this.currentPage);
    return this.buildPDF();
  }

  checkPage(h) {
    if (this.currentY - h < this.margin.bottom) {
      this.pages.push(this.currentPage);
      this.currentPage = [];
      this.currentY = this.pageHeight - this.margin.top;
    }
  }

  addText(text, x, size, font, color) {
    this.currentPage.push({ t: 'text', text, x, y: this.currentY, size, font, color });
  }

  drawCentered(text, size, font, color) {
    this.checkPage(size + 4);
    const w = this.measure(text, size, font === this.F.b);
    const x = (this.pageWidth - w) / 2;
    this.addText(text, x, size, font, color);
    this.currentY -= size + 2;
  }

  drawLine() {
    this.currentPage.push({
      t: 'line',
      x1: this.margin.left, y1: this.currentY,
      x2: this.pageWidth - this.margin.right, y2: this.currentY,
      w: 0.5
    });
  }

  drawSplitLine(text, size) {
    this.currentY -= 1;
    this.checkPage(14);
    const lastPipe = text.lastIndexOf('|');
    if (lastPipe > 0) {
      const left = text.substring(0, lastPipe).trim();
      const right = text.substring(lastPipe + 1).trim();
      this.addText(left, this.margin.left, size, this.F.b);
      const rw = this.measure(right, size, false);
      this.addText(right, this.pageWidth - this.margin.right - rw, size, this.F.r);
    } else {
      this.addText(text, this.margin.left, size, this.F.b);
    }
    this.currentY -= size + 3;
  }

  drawBullet(text) {
    const indent = this.margin.left + 14;
    const maxW = this.contentWidth - 14;
    const wrapped = this.wrap(text, maxW, this.S.bullet);
    const h = wrapped.length * (this.S.bullet * 1.35) + 2;
    this.checkPage(h);
    this.addText('\x95', this.margin.left + 4, this.S.bullet - 1, this.F.r);
    wrapped.forEach(wl => {
      this.addText(wl, indent, this.S.bullet, this.F.r);
      this.currentY -= this.S.bullet * 1.35;
    });
    this.currentY -= 1;
  }

  drawWrapped(text, size, font) {
    const wrapped = this.wrap(text, this.contentWidth, size);
    const h = wrapped.length * (size * 1.4);
    this.checkPage(h);
    wrapped.forEach(wl => {
      this.addText(wl, this.margin.left, size, font);
      this.currentY -= size * 1.4;
    });
  }

  measure(text, size, bold) { return text.length * size * (bold ? 0.58 : 0.52); }

  wrap(text, maxW, size) {
    const maxC = Math.floor(maxW / (size * 0.52));
    if (text.length <= maxC) return [text];
    const words = text.split(' ');
    const lines = [];
    let cur = '';
    for (const w of words) {
      const test = cur ? cur + ' ' + w : w;
      if (test.length > maxC && cur) { lines.push(cur); cur = w; }
      else cur = test;
    }
    if (cur) lines.push(cur);
    return lines;
  }

  esc(t) {
    return t.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)').replace(/[^\x20-\x7E]/g, ' ');
  }

  buildPDF() {
    const objs = [];
    const add = (c) => { objs.push(c); return objs.length; };

    add('<< /Type /Catalog /Pages 2 0 R >>');
    add('PAGES');
    add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
    add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
    add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Oblique /Encoding /WinAnsiEncoding >>');

    const res = '<< /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> >>';
    const pids = [];

    for (const pg of this.pages) {
      let s = '';
      for (const it of pg) {
        if (it.t === 'text') {
          const c = it.color ? `${it.color[0]} ${it.color[1]} ${it.color[2]} rg` : '0 0 0 rg';
          s += `${c}\nBT ${it.font} ${it.size} Tf ${it.x.toFixed(2)} ${it.y.toFixed(2)} Td (${this.esc(it.text)}) Tj ET\n`;
        } else if (it.t === 'line') {
          s += `0.3 0.3 0.3 RG ${it.w} w ${it.x1.toFixed(2)} ${it.y1.toFixed(2)} m ${it.x2.toFixed(2)} ${it.y2.toFixed(2)} l S\n`;
        }
      }
      const sid = add(`<< /Length ${s.length} >>\nstream\n${s}endstream`);
      pids.push(add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${this.pageWidth} ${this.pageHeight}] /Contents ${sid} 0 R /Resources ${res} >>`));
    }

    objs[1] = `<< /Type /Pages /Kids [${pids.map(id => id + ' 0 R').join(' ')}] /Count ${pids.length} >>`;

    let pdf = '%PDF-1.4\n';
    const offs = [];
    for (let i = 0; i < objs.length; i++) {
      offs.push(pdf.length);
      pdf += `${i + 1} 0 obj\n${objs[i]}\nendobj\n`;
    }
    const xr = pdf.length;
    pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
    for (const o of offs) pdf += `${String(o).padStart(10, '0')} 00000 n \n`;
    pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xr}\n%%EOF`;
    return pdf;
  }
}

if (typeof window !== 'undefined') window.ResumePDFGenerator = ResumePDFGenerator;
