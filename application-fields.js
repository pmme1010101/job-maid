// Use the same boundary for autofill and its field preview. In Phenom pages,
// the global job search and the candidate application are separate forms.
(() => {
  const excluded = [
    '#job-maid-panel', '#job-maid-menu', '#job-maid-fab',
    '[data-jm-oracle-experience="true"]',
    '.react-datepicker',
    '[role="search"]',
    'form.phs-global-search-area', '.phs-global-search',
    '[data-ph-at-id="globalsearch-input"]',
    '#typehead', '#gllocationInput'
  ].join(', ');

  function isControl(el) {
    if (!el?.closest || el.closest(excluded)) return false;
    const doc = el.ownerDocument || document;
    const applicationForms = Array.from(doc.querySelectorAll('form.rjsf'));
    if (applicationForms.length) {
      return applicationForms.some(form => form.contains(el));
    }
    // Other ATS pages may not expose a named application form. Exclude site
    // chrome, but keep application comboboxes whose input type is "search".
    return !el.closest('header, [role="banner"], nav, [role="navigation"], footer, [role="contentinfo"]');
  }

  globalThis.JobMaidApplicationFields = Object.freeze({ isControl });
})();
