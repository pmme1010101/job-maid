// Loads pdf.js and exposes window.extractPdfText for popup.js.
// MUST be an external module (MV3 CSP blocks inline scripts).
import * as pdfjsLib from './pdf.min.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('pdf.worker.min.mjs');

window.extractPdfText = async (arrayBuffer) => {
  const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  let out = '';
  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const content = await page.getTextContent();
    // Group text items into lines by y-position so structure survives.
    const lines = {};
    content.items.forEach(it => {
      const y = Math.round(it.transform[5]);
      (lines[y] = lines[y] || []).push(it.str);
    });
    Object.keys(lines).sort((a, b) => b - a).forEach(y => { out += lines[y].join(' ') + '\n'; });
    out += '\n';
  }
  return out.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
};

window.__pdfjsReady = true;
