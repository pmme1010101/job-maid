// Shared by the page autofill and the side-panel preview. Contact fields must
// never fall through to street-address rules or label-only remembered answers.
(() => {
  function signature(field) {
    const el = field?.el;
    const text = [field?.label, field?.hint, field?.name, field?.id,
      field?.placeholder, field?.autocomplete, el?.name, el?.id,
      el?.autocomplete, el?.getAttribute?.('aria-label')]
      .filter(Boolean).join(' ');
    // Keep LinkedIn intact while also separating camelCase ids like urlAddress.
    return `${text} ${text.replace(/([a-z])([A-Z])/g, '$1 $2')}`.toLowerCase();
  }

  function kind(field) {
    if (!field || field.kind === 'custom-select') return '';
    const type = String(field.type || field.el?.type || 'text').toLowerCase();
    if (!['text', 'search', 'email', 'url', 'tel'].includes(type)) return '';
    const text = signature(field);
    if (type === 'email' || /e[\s_-]?mail|邮箱|电子邮件|电邮/.test(text)) return 'email';
    if (type === 'url' || /\burl\b|urladdress|website|web[\s_-]*(?:site|address)|home[\s_-]*page|portfolio|linkedin|facebook|twitter|github|instagram|网址|网站|个人主页|作品集/.test(text)) return 'url';
    return '';
  }

  function normalizeEmail(value) {
    const text = String(value || '').trim();
    return /^[^\s@<>,;]+@[a-z\d-]+(?:\.[a-z\d-]+)+$/i.test(text) ? text : null;
  }

  function normalizeUrl(value) {
    const text = String(value || '').trim();
    if (!text || /\s|@/.test(text)) return null;
    try {
      const parsed = new URL(/^[a-z][a-z\d+.-]*:/i.test(text) ? text : `https://${text}`);
      if (!['https:', 'http:'].includes(parsed.protocol) || !parsed.hostname.includes('.') ||
          parsed.username || parsed.password) return null;
      return parsed.href;
    } catch (_) { return null; }
  }

  function normalizeValue(field, value) {
    const type = kind(field);
    return type === 'email' ? normalizeEmail(value) : type === 'url' ? normalizeUrl(value) : null;
  }

  function profileKey(field) {
    if (kind(field) === 'email') return 'prof-email';
    if (kind(field) !== 'url') return '';
    const text = signature(field);
    // A named social profile must not receive the personal portfolio instead.
    for (const network of ['linkedin', 'facebook', 'twitter', 'github', 'instagram']) {
      if (text.includes(network)) return `prof-${network}`;
    }
    return 'prof-portfolio';
  }

  function profileValue(field, profile) {
    return normalizeValue(field, profile?.[profileKey(field)]);
  }

  function equivalent(field, a, b) {
    const A = normalizeValue(field, a), B = normalizeValue(field, b);
    if (!A || !B) return false;
    // Email case is ignored, but dots and URL paths must be preserved.
    return kind(field) === 'email' ? A.toLowerCase() === B.toLowerCase() : A === B;
  }

  globalThis.JobMaidContactFields = Object.freeze({
    kind, normalizeEmail, normalizeUrl, normalizeValue, profileKey, profileValue, equivalent
  });
})();
