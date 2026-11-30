// Oracle Candidate Experience edits one profile item at a time. The tile's
// Add button opens an editor; profileItemInlineSaveButton saves that item.
(() => {
  let activeRun = null;
  const monthNames = 'January February March April May June July August September October November December'.split(' ');
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const text = value => String(value || '').replace(/\s+/g, ' ').trim();
  const key = value => text(value).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const visible = el => !!el && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;
  const onOracle = () => /\.oraclecloud\.com$/i.test(location.hostname) && /\/CandidateExperience\//i.test(location.pathname);

  function section(kind = 'employment') {
    if (!onOracle() || !['employment', 'education'].includes(kind)) return null;
    const label = kind === 'employment' ? /^(?:experience|work experience|employment history)$/i : /^education$/i;
    return Array.from(document.querySelectorAll('apply-flow-block')).map(block => {
      const heading = block.querySelector('.apply-flow-block__title, h3');
      return label.test(text(heading?.textContent)) ? block.querySelector('.profile-item-container') : null;
    }).find(visible) || null;
  }

  function recordsFrom(profile, resumeData) {
    if (Array.isArray(resumeData?.jobs)) {
      return resumeData.jobs.slice(0, 12).map(job => ({
        company: text(job.company), title: text(job.title),
        from: text(job.from), to: text(job.to),
        current: /present|current|now|至今/i.test(text(job.to))
      }));
    }
    const records = [];
    for (let i = 1; i <= 12; i++) {
      if (!text(profile[`prof-job${i}-company`])) continue;
      const to = text(profile[`prof-job${i}-end`]);
      records.push({ company: text(profile[`prof-job${i}-company`]), title: text(profile[`prof-job${i}-title`]),
        from: text(profile[`prof-job${i}-start`]), to,
        current: typeof profile[`prof-job${i}-current`] === 'boolean'
          ? profile[`prof-job${i}-current`] : !to || /present|current|至今/i.test(to) });
    }
    return records;
  }

  function period(value) {
    const raw = text(value);
    let match = raw.match(/\b((?:19|20)\d{2})[-/.](\d{1,2})\b/);
    if (match) return Number(match[2]) >= 1 && Number(match[2]) <= 12
      ? { year: Number(match[1]), month: Number(match[2]) } : null;
    match = raw.match(/\b(\d{1,2})[-/.]((?:19|20)\d{2})\b/);
    if (match) return Number(match[1]) >= 1 && Number(match[1]) <= 12
      ? { year: Number(match[2]), month: Number(match[1]) } : null;
    match = raw.match(/\b([a-z]+)\s+((?:19|20)\d{2})\b/i);
    const month = match && monthNames.findIndex(name => name.toLowerCase().startsWith(match[1].toLowerCase()));
    return match && month >= 0 ? { year: Number(match[2]), month: month + 1 } : null;
  }

  function cards(container) {
    return Array.from(container.querySelectorAll('article.apply-flow-profile-item-tile')).filter(visible);
  }
  function invalid(card) {
    return card.classList.contains('apply-flow-profile-item-tile--invalid') ||
      card.querySelector('[data-profile-item-invalid="true"]') != null;
  }
  function matchesCard(record, card) {
    const summary = key(card.querySelector('.apply-flow-profile-item-tile__summary-content')?.textContent || card.textContent);
    return !!key(record.company) && summary.includes(key(record.company)) &&
      (!record.title || summary.includes(key(record.title)));
  }
  function missingRecords(records, saved) {
    const used = new Set();
    return records.map((record, index) => {
      const card = saved.find(card => !used.has(card) && !invalid(card) && matchesCard(record, card));
      if (card) used.add(card);
      return card ? null : index;
    }).filter(index => index !== null);
  }
  function editor(container) {
    const content = Array.from(container.querySelectorAll('.profile-item-content')).find(el =>
      visible(el) && el.querySelector('input[name="employerName"]'));
    const save = Array.from(container.querySelectorAll('[data-qa="profileItemInlineSaveButton"]')).find(visible);
    return content && save ? { content, save } : null;
  }
  async function until(read, attempts = 40) {
    for (let i = 0; i < attempts; i++) {
      const result = read();
      if (result) return result;
      await sleep(100);
    }
    return null;
  }
  function writeInput(input, value) {
    if (!input) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (setter) setter.call(input, value); else input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    input.dispatchEvent(new Event('blur', { bubbles: true }));
    return text(input.value) === text(value);
  }

  async function choose(input, value) {
    if (!input) return false;
    const wanted = text(value);
    if (text(input.value).toLowerCase() === wanted.toLowerCase() && input.getAttribute('aria-expanded') !== 'true') return true;
    if (input.getAttribute('aria-expanded') !== 'true') input.click();
    const listId = input.getAttribute('aria-controls');
    if (!listId) return false;
    let filtered = false;
    for (let attempt = 0; attempt < 14; attempt++) {
      await sleep(100);
      const list = document.getElementById(listId);
      const option = list && visible(list) && Array.from(list.querySelectorAll('[role="gridcell"], [role="option"]'))
        .find(el => visible(el) && text(el.textContent).toLowerCase() === wanted.toLowerCase() &&
          el.getAttribute('aria-disabled') !== 'true' && !/disabled/.test(el.className));
      if (option) {
        option.click();
        await sleep(100);
        return text(input.value).toLowerCase() === wanted.toLowerCase() && input.getAttribute('aria-expanded') === 'false';
      }
      if (!filtered && attempt >= 2) {
        // Filter only the list owned by this combobox, never another open
        // Oracle Country/Province/Gender menu on the page.
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        if (setter) setter.call(input, wanted); else input.value = wanted;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new KeyboardEvent('keyup', { key: wanted.slice(-1), bubbles: true }));
        filtered = true;
      }
    }
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    return false;
  }

  async function fillEditor(open, record) {
    const from = record.from ? period(record.from) : null;
    const to = record.to && !record.current ? period(record.to) : null;
    if (!record.company) return { error: 'The resume is missing the employer name.' };
    if (record.from && !from || record.to && !record.current && !to) {
      return { error: 'The resume needs a complete month and year for this experience.' };
    }
    const root = open.content;
    if (!writeInput(root.querySelector('input[name="employerName"]'), record.company)) return { error: 'The employer name could not be filled.' };
    const title = root.querySelector('input[name="jobTitle"]');
    if (title && !writeInput(title, record.title)) return { error: 'The job title could not be filled.' };
    const current = root.querySelector('input[type="checkbox"][id*="currentJobFlag"]');
    if (current && current.checked !== record.current) current.click();
    if (record.current && (!current || !current.checked)) return { error: 'The Current Job checkbox could not be selected.' };
    await sleep(80);
    for (const [name, value] of [['startDate', from], ['endDate', to]]) {
      if (!value) continue;
      const year = root.querySelector(`input[id^="year-${name}-"]`);
      const month = root.querySelector(`input[id^="month-${name}-"]`);
      if (!await choose(year, String(value.year)) || !await choose(month, monthNames[value.month - 1])) {
        return { error: `The ${name === 'startDate' ? 'start' : 'end'} month/year could not be selected.` };
      }
    }
    const missingRequired = Array.from(root.querySelectorAll('input[aria-required="true"], input[required]'))
      .some(input => !input.disabled && !text(input.value));
    if (missingRequired || root.querySelector('[aria-invalid="true"]')) return { error: 'Oracle is asking for additional information in this experience.' };
    return { filled: 2 + (from ? 2 : 0) + (to ? 2 : 0) + (record.current ? 1 : 0) };
  }

  async function run(profile, resumeData, notify) {
    const container = section();
    const result = { handled: !!container, added: 0, filled: 0, warning: '' };
    if (!container) return result;
    container.dataset.jmOracleExperience = 'true';
    const records = recordsFrom(profile, resumeData);
    if (!records.length) return result;
    let index = -1;
    try {
      for (let attempt = 0; attempt <= records.length; attempt++) {
        const saved = cards(container);
        const missing = missingRecords(records, saved);
        let open = editor(container);
        if (!missing.length && !open) return result;
        index = missing[0] ?? 0;
        if (open) {
          const employer = text(open.content.querySelector('input[name="employerName"]')?.value);
          const title = text(open.content.querySelector('input[name="jobTitle"]')?.value);
          if (employer || title) {
            const candidates = [...missing, ...records.map((_, i) => i).filter(i => !missing.includes(i))];
            index = candidates.find(i => (!employer || key(employer) === key(records[i].company)) &&
              (!title || key(title) === key(records[i].title)));
            if (index === undefined) {
              result.warning = 'An unfinished Experience entry does not match this resume. Save or cancel it on the page, then run Auto-Fill again.';
              return result;
            }
          }
        } else {
          const invalidCard = saved.find(card => invalid(card) && matchesCard(records[index], card));
          const button = invalidCard?.querySelector('.apply-flow-profile-item-tile__edit-item-icon') ||
            Array.from(container.querySelectorAll('.profile-add-item .apply-flow-profile-item-tile__new-tile'))
              .find(el => visible(el) && !el.disabled && !el.closest('.profile-add-item--disabled'));
          if (!button) throw new Error('The Add Experience button is not available.');
          button.click();
          open = await until(() => editor(container));
          if (!open) throw new Error('The Experience editor did not open.');
        }
        notify?.(`Adding experience ${index + 1} of ${records.length}…`);
        const before = cards(container).length;
        const fill = await fillEditor(open, records[index]);
        if (fill.error) throw new Error(fill.error);
        if (!await until(() => !open.save.disabled, 20)) throw new Error('Oracle has not enabled the save button yet.');
        open.save.click();
        const committed = await until(() => !editor(container) && cards(container).some(card => !invalid(card) && matchesCard(records[index], card)));
        if (!committed) throw new Error('Oracle did not save this experience. Check the open entry on the page.');
        result.filled += fill.filled;
        result.added += Math.max(0, cards(container).length - before);
      }
      throw new Error('Some experience entries still need review.');
    } catch (error) {
      result.warning = `Experience ${Number.isInteger(index) ? index + 1 : ''}: ${error.message}`;
      return result;
    }
  }

  globalThis.JobMaidOracleHistory = Object.freeze({
    usesInlineSection: kind => !!section(kind),
    recordsFrom, period, missingRecords,
    fill(profile, resumeData, notify) {
      if (!activeRun) activeRun = run(profile, resumeData, notify).finally(() => { activeRun = null; });
      return activeRun;
    }
  });
})();
