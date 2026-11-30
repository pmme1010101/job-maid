// =============================================
// JOB MAID - Content Script
// Runs on job application pages
// =============================================

(() => {
  // ---- Page detection ----
  const url = window.location.href.toLowerCase();
  const isJobPage = (
    url.includes('linkedin.com/jobs') ||
    url.includes('myworkdayjobs.com') ||
    url.includes('greenhouse.io') ||
    url.includes('lever.co') ||
    url.includes('liepin.com') ||
    url.includes('jobs.') ||
    url.includes('/apply') ||
    url.includes('/career') ||
    url.includes('/job') ||
    url.includes('recruit') ||
    url.includes('mokahr') ||
    url.includes('moseeker') ||
    url.includes('beisen') ||
    url.includes('smartrecruiters') ||
    url.includes('icims') ||
    document.querySelectorAll('form input, form select').length > 3
  );
  if (!isJobPage) return;
  // Popup fallback injection can run after the manifest content script. Keep
  // one listener and one floating button per page, even after a retry.
  if (globalThis.__jobMaidContentLoaded) return;
  globalThis.__jobMaidContentLoaded = true;
  const contentVersion = chrome.runtime.getManifest().version;

  // ---- Floating Action Button ----
  const fab = document.createElement('div');
  fab.id = 'job-maid-fab';
  fab.innerHTML = '👩‍💼';
  fab.title = 'Job Maid - Click to auto-fill';
  document.body.appendChild(fab);

  const menu = document.createElement('div');
  menu.id = 'job-maid-menu';
  menu.innerHTML = `
    <div class="jm-menu-item" id="jm-autofill">⚡ Auto-Fill Fields</div>
    <div class="jm-menu-item" id="jm-read-jd">📄 Copy JD to Clipboard</div>
    <div class="jm-menu-item" id="jm-close">✕ Close</div>
  `;
  menu.style.display = 'none';
  document.body.appendChild(menu);

  fab.addEventListener('click', () => {
    menu.style.display = menu.style.display === 'none' ? 'flex' : 'none';
  });

  document.getElementById('jm-autofill').addEventListener('click', () => {
    menu.style.display = 'none';
    triggerAutoFill();
  });
  document.getElementById('jm-read-jd').addEventListener('click', () => {
    menu.style.display = 'none';
    const jd = extractJD();
    if (jd) {
      navigator.clipboard.writeText(jd).then(
        () => showToast('📋 JD copied! Open Job Maid to write a cover letter for this role.'),
        () => showToast('❌ Could not copy. Try selecting text manually.')
      );
    } else {
      showToast('⚠️ Could not detect JD on this page.');
    }
  });
  document.getElementById('jm-close').addEventListener('click', () => {
    menu.style.display = 'none';
  });

  // Listen to messages from popup
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg && msg.type === 'JOB_MAID_PING') {
      sendResponse({ ok: true, version: contentVersion });
      return false;
    }
    if (msg && msg.type === 'TRIGGER_AUTOFILL') {
      triggerAutoFill().then(sendResponse).catch(err => {
        console.error('Job Maid auto-fill failed:', err);
        showToast('❌ Auto-fill stopped: ' + err.message);
        sendResponse({ ok: false, error: err.message });
      });
      return true;
    }
    if (msg && msg.type === 'TRIGGER_RESUME_UPLOAD') {
      triggerResumeUpload().then(sendResponse).catch(err =>
        sendResponse({ ok: false, error: err.message }));
      return true;
    }
  });

  // =============================================
  // MAIN AUTOFILL FLOW
  // =============================================

  async function triggerAutoFill() {
    showToast('⚡ Auto-Fill started…');
    let profile, settings;
    try {
      profile = await chrome.runtime.sendMessage({ type: 'GET_PROFILE' });
      settings = await chrome.runtime.sendMessage({ type: 'GET_SETTINGS' });
    } catch (err) {
      showToast('❌ Could not load profile: ' + err.message);
      return { ok: false };
    }
    if (!profile || !Object.keys(profile).length) {
      showToast('⚠️ No profile data. Open Job Maid to set up your profile.');
      return { ok: false };
    }

    // If a resume was uploaded and parsed (pdf.js + AI), its jobs/education/
    // languages OVERRIDE the profile so the form matches THIS resume exactly
    // (one entry per source role). It also enables OVERWRITE:
    // pre-filled work/education/language fields (e.g. from a past application)
    // get rewritten to match the uploaded resume.
    let overwrite = false;
    let resumeData = null;
    try {
      ({ resumeData } = await new Promise(r => chrome.storage.local.get('resumeData', d => r(d || {}))));
      profile = applyResumeData(profile, resumeData);
      overwrite = !!(resumeData && Array.isArray(resumeData.jobs) && resumeData.jobs.length);
    } catch (_) {}

    // Log this job to the tracker (company / title / link / date).
    try { await recordApplication(); } catch (_) {}

    const oracleHistory = await (globalThis.JobMaidOracleHistory?.fill(profile, resumeData,
      message => showToast('➕ ' + message)) || Promise.resolve({ handled: false, filled: 0, warning: '' }));

    // 0. Create the repeated rows the resume needs before detecting fields.
    // Dayforce and several other ATS pages render no Employment / Education /
    // Language inputs until their Add button is clicked.
    try {
      const added = await ensureRepeatableRows(profile, resumeData);
      if (added.total > 0) {
        showToast(`➕ Added ${added.total} resume history row(s).`);
        await sleep(300);
      }
    } catch (e) { /* non-fatal; normal fill continues */ }

    // End-date controls may still be disabled by a previous application's
    // "currently work here" state. Reconcile before detecting period fields.
    let filled = (oracleHistory.filled || 0) + fillCurrentJobCheckboxes(profile);
    if (filled) await sleep(100);
    showToast('🔍 Detecting fields…');
    let fields = detectFields();
    // Workday can replace the step contents just after navigation. A click
    // during that brief render gap should retry instead of reporting success.
    if (!fields.length) {
      await sleep(650);
      fields = detectFields();
    }
    if (!fields.length) {
      if (oracleHistory.handled) {
        showToast(oracleHistory.warning ? '⚠️ ' + oracleHistory.warning : `✅ Experience entries saved. Filled ${filled} field(s).`);
        return { ok: true, filled, remaining: oracleHistory.warning ? 1 : 0, warning: oracleHistory.warning };
      }
      const error = 'No form fields detected yet. Wait for this Workday step to finish loading, then try again.';
      showToast('⚠️ ' + error);
      return { ok: false, error };
    }
    annotateListIndices(fields);

    // 1. Regex-based fill
    for (const f of fields) {
      if (!shouldFill(f, overwrite)) continue;
      const val = matchProfile(f, profile);
      if (val == null || val === '') continue;
      if (f.alreadyFilled && valuesEquivalent(currentValueOf(f), val, f)) continue;
      if (await applyValue(f, val)) filled++;
    }

    // 2. Consent checkboxes
    filled += fillConsentCheckboxes();

    // 3. Radio groups
    filled += fillRadioGroups(profile);

    // 4. Re-pass: forms often expand sub-fields after the top-level Yes/No is set
    // (e.g. "是否有工作经历"=Yes reveals company/title/dates). Wait one tick and refill.
    await sleep(450);
    // A first Add-row pass runs before field detection, but some ATS pages do
    // not reveal their Work / Education / Language sections until the Yes/No
    // answer above has been filled. Run it again after those controls settle.
    // This is intentionally idempotent: it only adds rows that are still
    // missing compared with the uploaded resume.
    try {
      const addedAfterReveal = await ensureRepeatableRows(profile, resumeData);
      if (addedAfterReveal.total > 0) {
        showToast(`➕ Added ${addedAfterReveal.total} resume history row(s).`);
        await sleep(350);
      }
    } catch (_) { /* non-fatal; normal fill continues */ }
    let secondPass = detectFields();
    annotateListIndices(secondPass);
    for (const f of secondPass) {
      if (!shouldFill(f, overwrite)) continue;
      const val = matchProfile(f, profile);
      if (val == null || val === '') continue;
      if (f.alreadyFilled && valuesEquivalent(currentValueOf(f), val, f)) continue;
      if (await applyValue(f, val)) filled++;
    }

    // 4b. Current-role toggles and period fields need all repeated rows to be
    // present first. Keep a current role's To field disabled; make sure ended
    // roles are unchecked so their end month can be filled.
    filled += fillCurrentJobCheckboxes(profile);
    // Envista/SmartDreamers readonly MM/YYYY datepickers. The normal field pass
    // now handles them too; this name-based pass is a deterministic fallback
    // for repeated rows whose labels or section headings are not accessible.
    filled += fillReadonlyMonthYearDates(profile);
    // Period (起止时间) year/month groups — needs the work rows to be present.
    filled += await fillDateGroups(profile);
    // 4c. Workday From/To dates (dateSectionMonth-input / dateSectionYear-input).
    filled += await fillWorkdayDates(profile);
    // 4d. "Type to Add Skills" multi-tag widgets — add key skills from the resume.
    filled += await fillSkills();

    // Re-scan
    let unfilled = detectFields();
    annotateListIndices(unfilled);
    unfilled = unfilled.filter(f => !f.alreadyFilled);
    // AI must not guess an address when the deterministic profile-based
    // selection could not be committed on this site's dropdown.
    // Contact values come only from Profile, never from AI guesses.
    const aiCandidates = unfilled.filter(f => !isEmailAddressField(f) && !isUrlAddressField(f) &&
      !profileLocationKind(f) && !/^lang-/.test(f.listPattern || '') &&
      !/^(?:work|edu)-(?:start|end)$/.test(f.listPattern || ''));

    // 4. AI fill (optional, if API key configured)
    if (settings && settings.apikey && aiCandidates.length > 0) {
      showToast(`🤖 Asking AI to help fill ${aiCandidates.length} remaining field(s)…`);
      try {
        const aiMap = await Promise.race([chrome.runtime.sendMessage({
          type: 'AI_FILL_FIELDS',
          fields: aiCandidates.map(serializeField),
          profile
        }), new Promise((_, reject) => setTimeout(() => reject(new Error('AI fill timed out')), 20000))]);
        if (aiMap && typeof aiMap === 'object' && !aiMap.error) {
          for (const f of aiCandidates) {
            const v = aiMap[f.fid];
            if (v == null || v === '' || v === 'null') continue;
            if (await applyValue(f, v)) filled++;
          }
        }
      } catch (err) {
        console.warn('Job Maid AI fill failed:', err);
      }
    }

    // Final unfilled
    unfilled = detectFields();
    annotateListIndices(unfilled);
    unfilled = unfilled.filter(f =>
      ((!f.alreadyFilled &&
        (f.required || (window.location.hostname.includes('myworkdayjobs.com') &&
          f.kind === 'custom-select' && f.label && !isPlaceholderText(f.label)))) ||
        (contactValueNeedsReview(f, profile)) ||
        ((profileLocationKind(f) || /^lang-/.test(f.listPattern || '') ||
          /^(?:work|edu)-(?:start|end)$/.test(f.listPattern || '')) &&
          matchProfile(f, profile) &&
          !valuesEquivalent(currentValueOf(f), matchProfile(f, profile), f))));

    if (filled > 0) {
      showToast(`✅ Filled ${filled} field(s).` + (unfilled.length ? ` ${unfilled.length} need your input.` : ''));
    }

    if (unfilled.length > 0) {
      await showReviewPanel(unfilled, profile);
    } else if (filled === 0) {
      showToast('⚠️ Nothing to fill — page may have already been filled.');
    }

    if (oracleHistory.warning) showToast('⚠️ ' + oracleHistory.warning);
    return { ok: true, filled, remaining: unfilled.length + (oracleHistory.warning ? 1 : 0), warning: oracleHistory.warning };
  }

  // =============================================
  // FIELD DETECTION
  // =============================================

  function isApplicationControl(el) {
    return globalThis.JobMaidApplicationFields.isControl(el);
  }

  // Detect visible application fields, excluding site navigation and search.
  function detectFields() {
    const fields = [];

    // Native inputs / selects / textareas
    document.querySelectorAll('input, select, textarea').forEach(el => {
      if (!isFillable(el)) return;
      assignFid(el);
      const type = inferType(el);
      const label = resolveLabel(el);
      const required = isRequired(el);
      const options = type === 'select' ? Array.from(el.options).map(o => o.text.trim()).filter(Boolean) : [];
      fields.push({
        el, fid: el.dataset.jmFid, type, label,
        hint: buildHint(el, label),
        options, required,
        alreadyFilled: hasValue(el),
        kind: 'native'
      });
    });

    // Custom selects (Ant Design, Element Plus, Moka/sd-Select, Workday buttons,
    // generic combobox)
    document.querySelectorAll(
      '.ant-select:not(.ant-select-disabled), [role="combobox"], [class*="el-select"], [class*="select-trigger"], [class*="selector"][data-placeholder], [class*="MuiSelect"], [class*="sd-Select-container"], [aria-haspopup="listbox"], [data-automation-id="selectWidget"], button[data-automation-id*="select" i]'
    ).forEach(el => {
      if (!isApplicationControl(el)) return;
      // Skip if it wraps a native select we already saw
      if (el.querySelector('select')) return;
      if (!isVisible(el)) return;
      // Skip nested matches (parent already a custom select)
      const dupSel = '.ant-select, [role="combobox"], [class*="sd-Select-container"], [data-automation-id="selectWidget"]';
      if (el.parentElement && el.parentElement.closest(dupSel) && el.parentElement.closest(dupSel) !== el) return;
      assignFid(el);
      const label = resolveLabel(el);
      const required = isRequired(el);
      const placeholder = (el.querySelector('.ant-select-selection-placeholder')?.textContent ||
        el.getAttribute('data-placeholder') || el.querySelector('[placeholder]')?.placeholder || '').trim();
      const selected = (
        el.querySelector('.ant-select-selection-item')?.textContent ||
        el.querySelector('[class*="single-value"]')?.textContent ||
        el.querySelector('[class*="selected"]:not(.ant-select-selection-placeholder)')?.textContent || ''
      ).trim();
      // The control's own text is the value (or a placeholder like "Select One"
      // / "请选择" / the required-error string when empty).
      const ctrlText = (el.innerText || '').trim();
      const looksEmpty = isPlaceholderText(ctrlText);
      const filled = !!(selected && !isPlaceholderText(selected)) || (!selected && !looksEmpty);
      fields.push({
        el, fid: el.dataset.jmFid, type: 'select', label,
        hint: buildHint(el, label, placeholder),
        options: [], required,
        alreadyFilled: filled,
        kind: 'custom-select',
        placeholder
      });
    });

    return fields;
  }

  function isFillable(el) {
    if (!isApplicationControl(el)) return false;
    const t = (el.type || '').toLowerCase();
    if (['hidden', 'submit', 'button', 'image', 'reset', 'file'].includes(t)) return false;
    if (t === 'checkbox' || t === 'radio') return false;
    if (el.disabled) return false;
    // Envista/SmartDreamers renders its MM/YYYY fields as readonly jQuery
    // datepickers. They are user-editable through the calendar widget and are
    // safe for auto-fill, but the old blanket readonly check discarded every
    // work-period field before matching could happen.
    if (el.readOnly && !isSupportedReadonlyDate(el) &&
        !(window.location.hostname === 'careers.roche.com' &&
          /^(?:from|to|start(?: date)?|end(?: date)?)$/i.test(resolveLabel(el)))) return false;
    if (!isVisible(el)) return false;
    return true;
  }
  function isSupportedReadonlyDate(el) {
    if (!el || el.tagName?.toLowerCase() !== 'input') return false;
    const signature = [
      el.type,
      el.name,
      el.id,
      el.className,
      el.placeholder,
      el.getAttribute('data-rule'),
      el.getAttribute('data-field-type')
    ].filter(Boolean).join(' ').toLowerCase();
    return el.getAttribute('data-rule') === 'date' ||
      /hasdatepicker|date.?picker|month.?picker/.test(signature) ||
      /(?:mm|month)\s*[\/-]\s*(?:yyyy|yy|year)/.test(signature);
  }
  function isVisible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return false;
    if (el.offsetParent === null && getComputedStyle(el).position !== 'fixed') return false;
    return true;
  }
  function inferType(el) {
    if (el.tagName.toLowerCase() === 'select') return 'select';
    if (el.tagName.toLowerCase() === 'textarea') return 'textarea';
    const t = (el.type || 'text').toLowerCase();
    return t;
  }
  // Text that means "no choice made yet" across ATS vendors (Workday's
  // "Select One", Moka/Ant "请选择 / Please select", Beisen's error string, etc.)
  function isPlaceholderText(t) {
    return !t || /^\s*$/.test(t) ||
      /请选择|please select|select one|select an option|select\.\.\.|make a selection|必填项未填写|required items? are not filled|^[\s\-—–]+$/i.test(t.trim());
  }
  function hasValue(el) {
    if (el.tagName.toLowerCase() === 'select') {
      const v = el.value;
      if (!v) return false;
      const opt = el.options[el.selectedIndex];
      if (opt && isPlaceholderText(opt.text)) return false;
      return true;
    }
    return el.value != null && String(el.value).trim() !== '';
  }
  function isRequired(el) {
    if (el.required) return true;
    if (el.getAttribute('aria-required') === 'true') return true;
    const associatedLabel = el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
    if (associatedLabel && /\*/.test(associatedLabel.textContent || '')) return true;
    if (window.location.hostname.includes('myworkdayjobs.com')) {
      let parent = el.parentElement;
      for (let i = 0; i < 6 && parent; i++, parent = parent.parentElement) {
        const label = parent.querySelector('[data-automation-id="formLabel"], label, legend');
        if (label && !label.contains(el)) {
          return label.getAttribute('aria-required') === 'true' || /\*/.test(label.textContent || '');
        }
      }
    }
    const cls = el.className || '';
    if (typeof cls === 'string' && /required|is-required/.test(cls)) return true;
    // Walk up to find a label/container with `*`
    let p = el.parentElement;
    for (let i = 0; i < 4 && p; i++) {
      const text = (p.textContent || '').trim();
      // Look for `*` near a short label
      if (text.length < 200 && /\*\s*$|\*\s|\*\s*\/|\*\s*<|\*$/.test(text.split('\n')[0])) {
        // Check it's actually a required-marker, not just text
        const star = p.querySelector(':scope > [class*="required"], :scope > .star, :scope > [style*="red"]');
        if (star) return true;
        // Many forms use a leading * styled red. Heuristic: a `*` immediately after the label.
        if (/[一-鿿\w].*\*\s*$/.test(text.split('\n')[0])) return true;
      }
      p = p.parentElement;
    }
    return false;
  }
  function assignFid(el) {
    if (!el.dataset.jmFid) {
      el.dataset.jmFid = 'jm_' + Math.random().toString(36).slice(2, 9);
    }
  }
  function resolveLabel(el) {
    // Phenom's React date inputs point aria-labelledby at a changing live
    // announcement, not the From/To label. Their stable ids retain row/side.
    const historyDate = historyDateFieldInfo(el);
    if (historyDate) return historyDate.listPattern.endsWith('-start') ? 'From' : 'To';
    // Roche/Phenom lays out labels and inputs in separate columns. The label
    // is often nested inside the same field row rather than a direct sibling
    // or a <label for=...> target, so generic label lookup misses From/To.
    if (window.location.hostname === 'careers.roche.com' && el.tagName?.toLowerCase() === 'input') {
      let row = el.parentElement;
      for (let depth = 0; depth < 5 && row; depth++, row = row.parentElement) {
        const controls = row.querySelectorAll('input:not([type="hidden"]), select, textarea');
        if (controls.length !== 1 || controls[0] !== el) continue;
        const label = Array.from(row.querySelectorAll('label, [class*="label" i]'))
          .find(node => !node.contains(el) && /^(?:from|to|start(?: date)?|end(?: date)?)$/i.test(clean(node.textContent)));
        if (label) return clean(label.textContent);
      }
    }
    // Workday's select button often says only "Select One" in aria-label. The
    // actual question lives in the adjacent form label; use that first.
    if (window.location.hostname.includes('myworkdayjobs.com') &&
        (el.matches('[data-automation-id="selectWidget"]') || el.closest('[data-automation-id="selectWidget"]'))) {
      let parent = el.parentElement;
      for (let i = 0; i < 6 && parent; i++, parent = parent.parentElement) {
        const candidates = parent.querySelectorAll('[data-automation-id="formLabel"], [data-automation-id="questionText"], label, legend');
        const question = Array.from(candidates).find(node =>
          !node.contains(el) && clean(node.textContent).length > 2 && clean(node.textContent).length < 200);
        if (question) return clean(question.textContent);
      }
    }
    // Direct aria-label
    const aria = el.getAttribute('aria-label');
    if (aria) return aria.trim();
    // <label for=id>
    if (el.id) {
      const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (lbl) return clean(lbl.textContent);
    }
    // Wrapping <label>
    const wrap = el.closest('label');
    if (wrap) return clean(wrap.textContent);
    // Walk up looking for label-like sibling above
    let p = el.parentElement;
    for (let i = 0; i < 5 && p; i++) {
      // sibling label-class element (incl. Moka's "title-*" field headers)
      const cand = p.querySelector(':scope > label, :scope > .form-label, :scope > [class*="label"], :scope > [class*="title"], :scope > legend');
      if (cand && cand.contains(el) === false) {
        const txt = clean(cand.textContent);
        if (txt && txt.length < 120) return txt;
      }
      // Inspect previous sibling text
      const prev = p.previousElementSibling;
      if (prev && /label|legend|title|name/i.test(prev.className + ' ' + prev.tagName)) {
        const txt = clean(prev.textContent);
        if (txt && txt.length < 120) return txt;
      }
      p = p.parentElement;
    }
    // Fallback: placeholder / name / id
    return clean(el.placeholder || el.name || el.id || '');
  }
  function clean(t) {
    return (t || '').replace(/\s+/g, ' ').replace(/\*/g, '').replace(/必填项未填写.*$/i, '').replace(/required items? are not filled in/i, '').trim();
  }
  function buildHint(el, label, extra) {
    return [
      label || '',
      el.getAttribute('aria-label') || '',
      el.name || '',
      el.id || '',
      el.placeholder || '',
      el.autocomplete || '',
      extra || ''
    ].join(' ').toLowerCase();
  }
  function serializeField(f) {
    return {
      fid: f.fid,
      // Repeated fields often have identical labels (for example, three
      // Workday controls all named "Language"). Keep their row identity so
      // the AI fallback cannot answer English for every row.
      label: f.listPattern && f.listIndex
        ? `${f.label} (entry ${f.listIndex})`
        : f.label,
      type: f.type,
      kind: f.kind,
      required: !!f.required,
      placeholder: f.placeholder || '',
      options: f.options || [],
      listPattern: f.listPattern || '',
      listIndex: f.listIndex || null
    };
  }

  // =============================================
  // FIELD MATCHING (regex + profile)
  // =============================================

  function historyDateFieldInfo(el) {
    const match = String(el?.id || '').match(/^(experienceData|educationData)\[(\d+)\]\.fromTo\.(startDate|endDate)$/i);
    if (!match) return null;
    const kind = /^experience/i.test(match[1]) ? 'work' : 'edu';
    return {
      listPattern: `${kind}-${/^start/i.test(match[3]) ? 'start' : 'end'}`,
      listIndex: Number(match[2]) + 1
    };
  }

  // Annotate fields with listPattern + listIndex (1-based) when their labels
  // match a known repeating-section pattern. Mutates `fields` in place.
  function annotateListIndices(fields) {
    const listPatterns = [
      // Work experience top-level Yes/No
      { id: 'work-yesno',    re: /是否有.*工作.*经[历验]|any.*work.*experience/i },
      // Work-experience sub-fields (only after expansion)
      { id: 'work-company',  re: /(公司|公司名称|单位|company|employer)/i, neg: /current|当前|最近|previous|曾.*公司/i },
      { id: 'work-title',    re: /(职位|岗位|职务|title|position)/i,        neg: /current|当前|最近/i },
      { id: 'work-start',    re: /^(?:from|start|start.?date)$|(入职|开始|起[始止])(时间|日期|year)|起始日期/i, section: 'employment' },
      { id: 'work-end',      re: /^(?:to|end|end.?date)$|(离职|结束|至今|终止)(时间|日期|year)|终止日期/i, section: 'employment' },
      { id: 'work-location', re: /(工作)?(地点|地址|城市|location|city)/i, neg: /家|居住|户籍|出生|hukou|home/i },
      { id: 'work-type',     re: /(工作|职位|聘用|雇佣)?类型|employment.?type|job.?type/i },
      { id: 'work-desc',     re: /(工作描述|工作内容|主要工作|岗位职责|description|responsibilities|achievement)/i },
      // Languages list
      { id: 'lang-name',     re: /^(语言|language)(?:\s+(?:required|optional|select(?: one)?|please select|请选择))*$/i },
      { id: 'lang-overall',  re: /(整体|overall)(.*语言|.*level)?|^整体$|^overall$/i },
      { id: 'lang-comprehension', re: /^comprehension$|理解|听力|listening/i },
      { id: 'lang-reading',  re: /^读$|reading|阅读/i },
      { id: 'lang-writing',  re: /^写$|writing|写作/i },
      { id: 'lang-speaking', re: /^说$|speaking|口语/i },
      // Education sub-fields (multi-degree)
      { id: 'edu-school',    re: /^(学校|学校名称|school)$/i },
      { id: 'edu-degree',    re: /^(学位|degree)$/i },
      { id: 'edu-major',     re: /^(专业|major|field of study)$/i },
      { id: 'edu-start',     re: /^(from|start|start.?date|开始日期|起始日期)$/i, section: 'education' },
      { id: 'edu-end',       re: /^(to|end|end.?date|结束日期|终止日期)$/i, section: 'education' }
    ];
    const counts = {};
    for (const f of fields) {
      const historyDate = historyDateFieldInfo(f.el);
      if (historyDate) {
        Object.assign(f, historyDate);
        continue;
      }
      const label = (f.label || '').trim();
      if (!label) continue;
      const section = sectionKindForField(f.el);
      for (const p of listPatterns) {
        // Employment and Education both use generic labels such as
        // "Start Date" and "End Date". Use the nearest preceding section
        // heading to keep their independent row indices. If a site has no
        // useful headings, preserve the old work-date fallback.
        if (p.section && section && p.section !== section) continue;
        if (p.section === 'education' && !section) continue;
        if (p.re.test(label) && (!p.neg || !p.neg.test(label))) {
          counts[p.id] = (counts[p.id] || 0) + 1;
          f.listPattern = p.id;
          // Workday renders several controls for one row, some of which are
          // duplicated/hidden. Their DOM order is not the language row number.
          f.listIndex = p.id.startsWith('lang-')
            ? (languageRowIndexForField(f.el) || counts[p.id])
            : counts[p.id];
          break;
        }
      }
    }
  }

  function languageRowIndexForField(el) {
    if (!el) return 0;
    const selector = 'h1,h2,h3,h4,h5,h6,legend,[role="heading"]';
    const rowNumber = heading => {
      const match = clean(heading.textContent || '').match(/^languages?\s*#?\s*(\d+)$/i);
      return match ? Number(match[1]) : 0;
    };
    // Prefer a heading inside the field's own smallest repeatable-row wrapper.
    for (let parent = el.parentElement, depth = 0; parent && depth < 10; parent = parent.parentElement, depth++) {
      const headings = Array.from(parent.querySelectorAll(selector))
        .filter(heading => rowNumber(heading) &&
          (heading.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING));
      if (headings.length === 1) return rowNumber(headings[0]);
    }
    // Some ATS layouts keep row headings and fields in sibling containers.
    let last = 0;
    for (const heading of document.querySelectorAll(selector)) {
      if (!(heading.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
      const number = rowNumber(heading);
      if (number) last = number;
      else if (/^(?:skills?|education|work experience|employment history)$/i.test(clean(heading.textContent || ''))) last = 0;
    }
    return last;
  }

  function sectionKindForField(el) {
    if (!el) return '';
    const headings = Array.from(document.querySelectorAll(
      [
        'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'legend', '[role="heading"]',
        '[class*="section-title" i]', '[class*="sectionTitle" i]',
        '[class*="section-heading" i]', '[class*="sectionHeading" i]'
      ].join(', ')
    )).filter(isApplicationControl);
    let kind = '';
    for (const heading of headings) {
      const text = clean(heading.textContent || '');
      let headingKind = '';
      if (/employment history|(?:work|professional) (history|experience)|工作经历|工作经验|任职经历/i.test(text)) headingKind = 'employment';
      else if (/education history|education|academic history|教育经历|教育背景|学历/i.test(text)) headingKind = 'education';
      else if (/^languages?(?:\s+\d+)?$|语言(?:能力|经历)?/i.test(text)) headingKind = 'language';
      if (!headingKind) continue;
      if (heading === el || (heading.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) {
        kind = headingKind;
      }
    }
    return kind;
  }

  function isEmailAddressField(f) {
    return globalThis.JobMaidContactFields.kind(f) === 'email';
  }

  function isUrlAddressField(f) {
    return globalThis.JobMaidContactFields.kind(f) === 'url';
  }

  function contactValueNeedsReview(f, profile) {
    if (!isEmailAddressField(f) && !isUrlAddressField(f)) return false;
    const current = currentValueOf(f);
    const expected = globalThis.JobMaidContactFields.profileValue(f, profile);
    return (!!current && !globalThis.JobMaidContactFields.normalizeValue(f, current)) ||
      (!!expected && !valuesEquivalent(current, expected, f));
  }

  // Address fields belong to the saved profile, even when an ATS or an old
  // application has already selected a different country. Keep phone country
  // codes, work-authorization questions and repeated job locations separate.
  function profileLocationKind(f) {
    if (!f || f.listPattern) return '';
    // "Email Address" and "URL Address" are never street addresses, including
    // Workday text inputs whose name/id is urlAddress.
    if (isEmailAddressField(f) || isUrlAddressField(f)) return '';
    // A school or employer can be in a different country from the candidate.
    if (f.el && /^(employment|education)$/.test(sectionKindForField(f.el))) return '';
    const label = clean(f.label || '');
    const hint = String(f.hint || '');
    const text = (label && !isPlaceholderText(label) ? label : hint).toLowerCase();
    if (/country\s*(?:calling\s*)?code|dial(?:ling|ing)?\s*code|phone|mobile|telephone|区号|电话|手机/i.test(text)) return '';
    if (/nationality|citizenship|passport|birth|work\s*auth|authorized|eligible|sponsor|relocat|国籍|护照|出生|工作许可|工作资格/i.test(text)) return '';
    if (/country|国家|国别/i.test(text)) return 'country';
    if (/\bprovince\b|\bstate\b|\bregion\b|省|州|地区/i.test(text)) return 'state';
    if (/\bcity\b|城市|所在市/i.test(text)) return 'city';
    if (/postal|zip|邮编|邮政编码/i.test(text)) return 'postal';
    if (/address|street|住址|地址/i.test(text)) return 'address';
    return '';
  }

  function profileLocationValue(f, profile) {
    switch (profileLocationKind(f)) {
      case 'country': return profile['prof-country'] || '';
      case 'state':
      case 'city': return profile['prof-city'] || '';
      case 'postal': return profile['prof-postal'] || '';
      case 'address': return /address.?2|address.?line.?2|apt|unit|suite|门牌/i.test(f.hint || '')
        ? (profile['prof-address2'] || '') : (profile['prof-address1'] || '');
      default: return null;
    }
  }

  function matchProfile(f, profile) {
    // Identity values take precedence over old learned answers and broad
    // address matching. An invalid Profile email must not be auto-filled.
    if (isEmailAddressField(f) || isUrlAddressField(f)) {
      return globalThis.JobMaidContactFields.profileValue(f, profile);
    }
    const hint = f.hint;
    const location = profileLocationValue(f, profile);
    if (location != null) return location;
    // Learned answers (from previous "remember" actions) — match by stored label hash
    const learned = profile._learned || {};
    // Never use a label-only learned answer for a repeated row. Every Workday
    // language-name control has the same label, so a remembered
    // "Language = English" used to override Chinese and French as well.
    if (!f.listPattern && sectionKindForField(f.el) !== 'language' && f.label && learned[labelKey(f.label)]) {
      return learned[labelKey(f.label)];
    }

    // Common legal / compliance disclosure questions — these are
    // near-universal across jobs, so default them rather than ask the user
    // every single time. Override via _learned if you want a different answer.
    const legal = matchLegalDisclosure(hint);
    if (legal != null) return legal;

    // Index-aware: when a field is part of a list (multiple work entries / languages / degrees),
    // pick from the matching profile entry rather than the single "current" value.
    if (f.listPattern) {
      const idx = f.listIndex || 1;
      const j = `prof-job${idx}-`;
      const l = `prof-lang${idx}-`;
      const e = `prof-edu${idx}-`;
      switch (f.listPattern) {
        case 'work-yesno':    return profile['prof-has-experience'] || '';
        case 'work-company':  return profile[j + 'company'];
        case 'work-title':    return profile[j + 'title'];
        case 'work-start':    return profile[j + 'start'];
        case 'work-end':      return profile[j + 'end'];
        case 'work-location': return profile[j + 'location'];
        case 'work-type':     return profile[j + 'type'];
        case 'work-desc':     return profile[j + 'description'];
        case 'lang-name': {
          const preferred = String(profile['prof-languages'] || '')
            .split(/[,，;；]/).map(name => name.trim()).filter(Boolean);
          return preferred[idx - 1] || profile[l + 'name'] ||
            (idx === 1 ? profile['prof-lang-primary'] : '');
        }
        case 'lang-overall':  return profile[l + 'overall'] || profile['prof-lang-overall'];
        case 'lang-comprehension': return profile[l + 'overall'] || profile['prof-lang-overall'];
        case 'lang-reading':  return profile[l + 'reading'] || profile['prof-lang-reading'];
        case 'lang-writing':  return profile[l + 'writing'] || profile['prof-lang-writing'];
        case 'lang-speaking': return profile[l + 'speaking'] || profile['prof-lang-speaking'];
        case 'edu-school':    return e && profile[e + 'school'];
        case 'edu-degree':    return e && profile[e + 'degree'];
        case 'edu-major':     return e && profile[e + 'major'];
        case 'edu-start':     return profile[e + 'start'] || educationRangePart(profile[e + 'dates'], false);
        case 'edu-end':       return profile[e + 'end'] || educationRangePart(profile[e + 'dates'], true);
      }
    }

    // Names
    if (/legal.*first|法定.*名|名\s*\(.*英.*\)|given.?name|first.?name|fname/i.test(hint) && !/last|family|sur/.test(hint)) return profile['prof-firstname'];
    if (/legal.*last|法定.*姓|姓\s*\(.*英.*\)|family.?name|last.?name|surname|lname/i.test(hint)) return profile['prof-lastname'];
    if (/middle.?name|中间名/i.test(hint)) return '';
    if (/preferred.*name|首选名|昵称|nickname/i.test(hint)) return profile['prof-firstname'];
    if (/full.?name|姓名|your.?name/i.test(hint) && !/family|给定/.test(hint)) return `${profile['prof-firstname'] || ''} ${profile['prof-lastname'] || ''}`.trim();
    // Bare "Name" (European forms pair it with "Surname") → first name.
    if (/^\s*name\b/i.test(hint.trim()) && !/last|family|sur|user|full|company|nick|昵称|公司/i.test(hint)) return profile['prof-firstname'];

    // Contact
    // Phone extension — leave blank (no landline extension). Must come BEFORE
    // the generic phone rule so it isn't filled with the mobile number.
    if (/extension|分机|ext\.?\b/i.test(hint)) return '';
    if (/(country.*code|国家.*区号|区号)/i.test(hint)) {
      // On a dropdown, match the exact "China (+86)" option so it never lands on
      // another country (e.g. Japan). Plain text field → just the code.
      const code = profile['prof-country-code'] || '';
      return code && profile['prof-country'] && (f.type === 'select' || f.kind === 'custom-select') ? `${profile['prof-country']} (${code})` : code;
    }
    if (/(phone.*device|电话设备|设备类型)/i.test(hint)) return profile['prof-phone-device'] || '';
    if (/(mobile|cellphone|手机号|手机)/i.test(hint) && !/区号|country|device|设备|extension|分机/.test(hint)) {
      return stripCountryCode(profile['prof-phone']);
    }
    if (/phone|tel|联系电话|电话(?!.*区号)/i.test(hint)) return stripCountryCode(profile['prof-phone']);

    // Location
    if (/postal|zip|邮编|邮政编码/i.test(hint)) return profile['prof-postal'];
    if (/city|城市/i.test(hint) && !/province|省/i.test(hint)) return profile['prof-city'];
    if (/province|state|省市?|州/i.test(hint)) return profile['prof-city']; // try city name; fuzzy match in select picks 上海
    if (/nationality|国籍/i.test(hint)) return profile['prof-nationality'] || '';
    if (/address.?2|address.?line.?2|apt|unit|suite|门牌/i.test(hint)) return profile['prof-address2'];
    if (/address|street|地址|住址/i.test(hint)) return profile['prof-address1'];

    // Source / referral
    if (/source|渠道|来源|how.*hear|how.*find|从何|得知/i.test(hint)) return profile['prof-source'] || '';

    // Demographics
    if (/gender|性别/i.test(hint)) return profile['prof-gender'];
    if (/ethnic|race|民族|种族/i.test(hint)) return profile['prof-ethnicity'];
    if (/nationality|国籍/i.test(hint)) return profile['prof-nationality'] || '';
    if (/disability|残疾|残障/i.test(hint)) return profile['prof-disability'];
    if (/veteran|退伍|军人/i.test(hint)) return profile['prof-veteran'];
    if (/sponsor/i.test(hint)) return profile['prof-sponsorship'];
    if (/lgbtq|sexual.*orientation|性取向/i.test(hint)) return profile['prof-lgbtq'];
    if (/marital|婚姻|婚否|^是否已婚/i.test(hint)) return profile['prof-marital'];
    if (/hukou|户籍|户口/i.test(hint)) return profile['prof-hukou'];
    if (/place.*of.*birth|出生地|籍贯/i.test(hint)) return profile['prof-place-of-birth'];
    if (/wechat|微信|weixin/i.test(hint)) return profile['prof-wechat'];
    if (/(id|证件).*(type|类型)|证件类型|身份证件/i.test(hint)) return profile['prof-id-type'];
    if (/(id|证件).*(number|号码|号)|身份证号|护照号/i.test(hint)) return profile['prof-id-number'];
    if (/birth(?!.*place)|生日|出生日期|date.*birth/i.test(hint)) return profile['prof-birthday'];

    // Work-experience block (Chinese forms commonly have a yes/no select)
    if (/是否有.*工作.*经[历验]|any.*work.*experience|work.?experience\?/i.test(hint)) return profile['prof-has-experience'] || '';
    if (/曾.*受雇|曾.*任职.*公司|previously.*employed|former.*employee/i.test(hint)) return profile['prof-prev-employed-target'] || '';

    // Education
    if (/school|university|院校|学校|大学/i.test(hint)) return profile['prof-edu1-school'];
    if (/degree|学历|学位|highest.*(?:education|academic)|education.*(?:completed|level)/i.test(hint)) return profile['prof-edu1-degree'];
    if (/major|专业|field.*study|学科/i.test(hint)) return profile['prof-edu1-major'] || '';
    if (/gpa|绩点/i.test(hint)) return profile['prof-gpa'] || '';
    if (/graduation.*year|毕业年份|毕业时间/i.test(hint)) return profile['prof-graduation-year'] || '';

    // Work
    if (/current.*company|当前.*公司|最近.*公司|most.*recent.*employer|公司名称/i.test(hint)) return profile['prof-current-company'] || '';
    if (/current.*title|当前.*职位|最近.*职位|most.*recent.*title|job.*title|职位名称|岗位名称/i.test(hint)) return profile['prof-current-title'] || '';
    if (/years.*experience|工作年限|经验年数|工作年数/i.test(hint)) return profile['prof-years-experience'] || '';
    if (/notice.*period|到岗时间|入职时间|可入职/i.test(hint)) return profile['prof-notice-period'] || '';
    if (/(salary.*expect|期望薪资|expected.*salary)/i.test(hint)) return profile['prof-expected-salary'] || '';
    if (/(current.*salary|目前薪资|当前薪资)/i.test(hint)) return profile['prof-current-salary'] || '';

    // Languages (single-language fields)
    if (/^|.*?(语言|language)(?!.*(读|写|说|reading|writing|speaking|overall|整体)).*$/i.test(hint) && /(language|语言)/i.test(hint)) {
      return profile['prof-lang-primary'] || '';
    }
    if (/(overall|整体).*?(language|语言)|(language|语言).*?(overall|整体)|^整体$|^overall$/i.test(hint)) {
      return profile['prof-lang-overall'] || profile['prof-lang-primary-level'] || '';
    }
    if (/reading|阅读|^读$/i.test(hint)) return profile['prof-lang-reading'] || profile['prof-lang-overall'] || '';
    if (/writing|写作|^写$/i.test(hint)) return profile['prof-lang-writing'] || profile['prof-lang-overall'] || '';
    if (/speaking|口语|^说$/i.test(hint)) return profile['prof-lang-speaking'] || profile['prof-lang-overall'] || '';

    // Equal-opportunity / diversity monitoring select — optional demographic
    // section. Default to the privacy-preserving "prefer not to say".
    if (/equal opportunit|diversity|ethnic.*(monitor|origin)|monitor.*(equal|polic)|statistical purpose|prefer not to (say|answer)|gender identity|平等机会|不愿(透露|回答)|monitor.*effectiveness.*polic/i.test(hint)) {
      return 'prefer not';
    }

    // Cover letter
    if (/cover.*letter|求职信/i.test(hint)) return null;

    // Yes/No screening questions that arrive as a dropdown rather than radios
    // (e.g. Workday "Are you eligible to work…", "Are you 18 or older?").
    const yn = answerYesNoQuestion(hint, profile);
    if (yn) return yn;

    return null;
  }

  // Public edition: consent and legal declarations require an explicit user answer.
  function matchLegalDisclosure() { return null; }

  function labelKey(label) {
    return (label || '').toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 120);
  }
  function stripCountryCode(phone) {
    if (!phone) return phone;
    return String(phone).replace(/[^\d+]/g, '');
  }
  function educationRangePart(range, wantEnd) {
    if (!range) return '';
    const yearRange = String(range).match(/\b((?:19|20)\d{2})\s*[-–—]\s*((?:19|20)\d{2})\b/);
    if (yearRange) return wantEnd ? yearRange[2] : yearRange[1];
    const monthName = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
    const tokenRe = new RegExp(`${monthName}\\s+\\d{4}|(?:19|20)\\d{2}[-/.]\\d{1,2}(?:[-/.]\\d{1,2})?|(?:19|20)\\d{2}`, 'gi');
    const parts = String(range).match(tokenRe) || [];
    return wantEnd ? (parts[1] || parts[0] || '') : (parts[0] || '');
  }
  function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

  // =============================================
  // VALUE APPLICATION
  // =============================================

  async function applyValue(f, value) {
    if (value == null || value === '') return false;
    if (!isApplicationControl(f.el)) return false;
    // Last line of protection for regex, AI and review-panel writes alike.
    if (isEmailAddressField(f) || isUrlAddressField(f)) {
      value = globalThis.JobMaidContactFields.normalizeValue(f, value);
      if (!value) return false;
    }
    if (f.kind === 'custom-select') {
      // Try to interact with Ant Design / Beisen / generic combobox
      return await applyCustomSelect(f, value);
    }
    if (f.type === 'select') {
      return selectNativeOption(f.el, value, profileLocationKind(f) === 'country');
    }
    // Phenom/React and Roche render From/To as month-picker inputs. State is
    // updated by choosing a year and month in the popup, not by assigning the
    // input's text (even a correctly formatted value is cleared on blur).
    if (isPhenomMonthDateField(f) || (window.location.hostname === 'careers.roche.com' &&
        /^(?:work|edu)-(?:start|end)$/.test(f.listPattern || '') &&
        f.el?.tagName?.toLowerCase() === 'input' && f.type !== 'date' && f.type !== 'month')) {
      return applyRocheMonthPicker(f, value);
    }
    const appliedValue = isDateField(f) ? formatDateForField(f, value) : value;
    if (appliedValue == null || appliedValue === '') return false;
    return setNativeValue(f.el, appliedValue);
  }

  function yearMonthParts(value) {
    const text = String(value || '').trim();
    let m = text.match(/\b((?:19|20)\d{2})[-/.](\d{1,2})\b/);
    if (m) return { year: Number(m[1]), month: Number(m[2]) };
    m = text.match(/\b(\d{1,2})[-/.]\d{1,2}[-/.]((?:19|20)\d{2})\b/);
    if (m) return { year: Number(m[2]), month: Number(m[1]) };
    m = text.match(/\b(\d{1,2})[-/.]((?:19|20)\d{2})\b/);
    if (m) return { year: Number(m[2]), month: Number(m[1]) };
    const months = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');
    m = text.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+((?:19|20)\d{2})\b/i);
    if (m) return { year: Number(m[2]), month: months.indexOf(m[1].toLowerCase()) + 1 };
    m = text.match(/\b((?:19|20)\d{2})\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/i);
    if (m) return { year: Number(m[1]), month: months.indexOf(m[2].toLowerCase()) + 1 };
    return null; // Do not guess a month from a year-only resume date.
  }

  function isPhenomMonthDateField(f) {
    return !!(historyDateFieldInfo(f?.el) && f.el.closest?.('.react-datepicker-wrapper'));
  }

  function rocheMonthCells(scope) {
    const months = /^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)(?:uary|ruary|ch|il|e|y|ust|tember|ober|ember)?$/i;
    return Array.from(scope.querySelectorAll('span, button, td, [role="gridcell"], [class*="month" i]'))
      .filter(el => isVisible(el) && months.test(clean(el.textContent)) &&
        !Array.from(el.children).some(child => months.test(clean(child.textContent))));
  }

  function visibleRocheMonthPicker(input) {
    const reactWrapper = input?.closest?.('.react-datepicker-wrapper');
    if (reactWrapper) {
      // Each Phenom date field owns its popup. Never select a month in another
      // work/education row or mistake the year dropdown for a separate field.
      return Array.from(reactWrapper.parentElement?.querySelectorAll('.react-datepicker') || [])
        .find(picker => isVisible(picker) && rocheMonthCells(picker).length >= 10) || null;
    }
    // Use the actual twelve-month popup, not the date input's surrounding row.
    const jan = rocheMonthCells(document).find(el => /^jan/i.test(clean(el.textContent)));
    if (!jan) return null;
    let parent = jan.parentElement;
    for (let i = 0; i < 8 && parent; i++, parent = parent.parentElement) {
      if (rocheMonthCells(parent).length >= 10 &&
          (parent.querySelector('select') || parent.querySelector('.prev, .next, [class*="navigation" i]') ||
           Array.from(parent.querySelectorAll('button, [role="button"], th')).some(el => /^(<|>|‹|›|«|»)\s*$/.test(clean(el.textContent))))) {
        return parent;
      }
    }
    return null;
  }

  function rochePickerYear(picker) {
    const yearSelect = Array.from(picker.querySelectorAll('select')).find(sel =>
      Array.from(sel.options).some(opt => /^(?:19|20)\d{2}$/.test(opt.text.trim())));
    if (yearSelect) return { year: Number(yearSelect.selectedOptions[0]?.text || yearSelect.value), select: yearSelect };
    const heading = Array.from(picker.querySelectorAll('[class*="year" i], [class*="switch" i], th, button, span'))
      .find(el => isVisible(el) && /^(?:19|20)\d{2}$/.test(clean(el.textContent)));
    return { year: heading ? Number(clean(heading.textContent)) : null, select: null };
  }

  function rochePickerNavigation(picker, direction) {
    const selector = direction < 0
      ? '.prev, [class*="previous" i], [aria-label*="previous" i], [aria-label*="prev" i]'
      : '.next, [class*="next" i], [aria-label*="next" i]';
    return Array.from(picker.querySelectorAll(selector + ', button, [role="button"], th'))
      .find(el => isVisible(el) && !el.disabled &&
        (el.matches(selector) || clean(el.textContent) === (direction < 0 ? '<' : '>') ||
         clean(el.textContent) === (direction < 0 ? '‹' : '›')));
  }

  async function applyRocheMonthPicker(f, value) {
    const target = yearMonthParts(value);
    if (!target || target.month < 1 || target.month > 12 || !f.el) return false;
    const input = f.el;
    if (yearMonthParts(input.value)?.year === target.year &&
        yearMonthParts(input.value)?.month === target.month) return true;

    input.click();
    let picker = null;
    for (let attempt = 0; attempt < 5 && !picker; attempt++) {
      await sleep(100);
      picker = visibleRocheMonthPicker(input);
    }
    // Do not repeat the old direct-text fallback: this control's visible text
    // can change briefly without committing the date to the application.
    if (!picker) return false;

    let { year, select } = rochePickerYear(picker);
    if (select && Array.from(select.options).some(opt => Number(opt.value) === target.year || Number(opt.text) === target.year)) {
      selectNativeOption(select, String(target.year));
      await sleep(100);
    } else if (year && Math.abs(target.year - year) <= 40) {
      // Some versions show arrows instead of a year dropdown. Each click in
      // the 12-month view moves one year; stop if navigation does not advance.
      for (let attempt = 0; attempt < 40 && year !== target.year; attempt++) {
        const direction = target.year < year ? -1 : 1;
        const nav = rochePickerNavigation(picker, direction);
        if (!nav) break;
        nav.click();
        await sleep(70);
        picker = visibleRocheMonthPicker(input) || picker;
        const nextYear = rochePickerYear(picker).year;
        if (!nextYear || nextYear === year) break;
        year = nextYear;
      }
    }
    picker = visibleRocheMonthPicker(input) || picker;
    if (rochePickerYear(picker).year !== target.year) return false;
    const monthName = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ')[target.month - 1];
    const month = rocheMonthCells(picker).find(el => clean(el.textContent).toLowerCase().startsWith(monthName) &&
      !el.disabled && el.getAttribute('aria-disabled') !== 'true' &&
      !/(?:^|\s)(?:disabled|unavailable)(?:\s|$)|react-datepicker__month-text--disabled/i.test(String(el.className || '')) &&
      !/^not available/i.test(el.getAttribute('aria-label') || ''));
    if (!month) return false;
    month.click();
    await sleep(180);
    input.blur?.();
    await sleep(80);
    const actual = yearMonthParts(input.value);
    return actual?.year === target.year && actual?.month === target.month;
  }
  function isDateField(f) {
    if (f.type === 'date') return true;
    if (/-(start|end)$/.test(f.listPattern || '')) return true;
    return false;
  }
  function formatDateForField(f, value) {
    const raw = String(value || '').trim();
    if (!raw) return '';
    const isEnd = /-end$/.test(f.listPattern || '') || /end|结束|终止/i.test(f.label || '');
    let year, month, day;

    let match = raw.match(/\b(19\d{2}|20\d{2})[-/.](\d{1,2})(?:[-/.](\d{1,2}))?\b/);
    if (match) {
      year = Number(match[1]);
      month = Number(match[2]);
      day = match[3] ? Number(match[3]) : (isEnd ? new Date(year, month, 0).getDate() : 1);
    } else {
      const monthNames = {
        jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3,
        apr: 4, april: 4, may: 5, jun: 6, june: 6, jul: 7, july: 7,
        aug: 8, august: 8, sep: 9, september: 9, oct: 10, october: 10,
        nov: 11, november: 11, dec: 12, december: 12
      };
      match = raw.match(/\b([a-z]+)\s+(19\d{2}|20\d{2})\b/i);
      if (match && monthNames[match[1].toLowerCase()]) {
        year = Number(match[2]);
        month = monthNames[match[1].toLowerCase()];
        day = isEnd ? new Date(year, month, 0).getDate() : 1;
      } else {
        match = raw.match(/\b(19\d{2}|20\d{2})\b/);
        if (!match) return raw;
        year = Number(match[1]);
        month = isEnd ? 12 : 1;
        day = isEnd ? 31 : 1;
      }
    }

    const yyyy = String(year);
    const mm = String(month).padStart(2, '0');
    const dd = String(day).padStart(2, '0');
    if (f.type === 'month') return `${yyyy}-${mm}`;
    // Native date inputs require ISO. Masked text inputs follow the placeholder.
    const placeholder = (f.el?.getAttribute('placeholder') || '').toLowerCase();
    if (f.type !== 'date' && /mm\s*\/\s*dd\s*\/\s*yyyy/.test(placeholder)) return `${mm}/${dd}/${yyyy}`;
    // Month/year-only fields reject ISO full dates. This is the format used by
    // the orange "Work Experience" / "Education" form (placeholder MM/YYYY).
    if (f.type !== 'date' && /mm\s*\/\s*yyyy/.test(placeholder)) return `${mm}/${yyyy}`;
    if (f.type !== 'date' && /yyyy\s*\/\s*mm/.test(placeholder)) return `${yyyy}/${mm}`;
    if (f.type !== 'date' && /mm\s*-\s*yyyy/.test(placeholder)) return `${mm}-${yyyy}`;
    if (f.type !== 'date' && /yyyy\s*-\s*mm/.test(placeholder)) return `${yyyy}-${mm}`;
    // Roche's Phenom work/education history fields use a month-year value
    // (MM-yyyy) even when the input has no placeholder. A full ISO date is
    // rejected and the field appears empty after blur.
    if (window.location.hostname === 'careers.roche.com' && f.type !== 'date' &&
        /^(?:work|edu)-(?:start|end)$/.test(f.listPattern || '')) {
      return /^\d{4}$/.test(raw) ? yyyy : `${mm}-${yyyy}`;
    }
    return `${yyyy}-${mm}-${dd}`;
  }
  function setNativeValue(el, value) {
    if (value == null) return false;
    const v = String(value);
    const proto = el.tagName.toLowerCase() === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, v); else el.value = v;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new Event('blur', { bubbles: true }));
    return true;
  }
  function selectNativeOption(selectEl, value, strictCountry = false) {
    if (!value) return false;
    const wanted = String(value).trim().toLowerCase();
    const options = Array.from(selectEl.options);
    if (strictCountry) {
      const match = options.find(o => countryValuesEquivalent(o.text, wanted)) ||
        options.find(o => countryValuesEquivalent(o.value, wanted));
      if (!match) return false;
      selectEl.value = match.value;
      selectEl.dispatchEvent(new Event('input', { bubbles: true }));
      selectEl.dispatchEvent(new Event('change', { bubbles: true }));
      return countryValuesEquivalent(selectEl.options[selectEl.selectedIndex]?.text, wanted);
    }
    // 1. Exact text match
    let match = options.find(o => o.text.trim().toLowerCase() === wanted);
    // 2. Exact value match
    if (!match) match = options.find(o => o.value.trim().toLowerCase() === wanted);
    // 3. Substring match (text or value contains wanted)
    if (!match) match = options.find(o => o.text.toLowerCase().includes(wanted) || o.value.toLowerCase().includes(wanted));
    // 4. Reverse: wanted contains option text/value (e.g. wanted="Master's MBA", option text="Master")
    if (!match) match = options.find(o => o.text && wanted.includes(o.text.toLowerCase().trim()) && o.text.trim().length > 1);
    // 5. Synonym match (Chinese ↔ English)
    if (!match) {
      const syns = synonymsFor(wanted);
      match = syns.map(s => options.find(o => o.text.toLowerCase().includes(s) ||
        o.value.toLowerCase().includes(s))).find(Boolean);
    }
    if (!match) return false;
    selectEl.value = match.value;
    selectEl.dispatchEvent(new Event('input', { bubbles: true }));
    selectEl.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }
  // Containers that hold dropdown option lists, across UI frameworks.
  const DROPDOWN_CONTAINER_SEL = [
    '[role="listbox"]', '.ant-select-dropdown', '.el-select-dropdown',
    '[class*="dropdown"]', '[class*="Dropdown"]', '[class*="select-menu"]',
    '[class*="option-list"]', '[class*="options"]', '[class*="popover"]',
    '[class*="popup"]', '[class*="menu"]',
    // Moka (mokahr.com / sd-* components)
    '[class*="sd-Dropdown-dropdown"]', '[class*="sd-Select-menu"]', '[class*="sd-Menu-container"]',
    // Workday
    '[data-automation-id="activeListContainer"]', '[data-automation-id="selectListContainer"]'
  ].join(', ');
  const OPTION_LEAF_SEL = [
    '[role="option"]', '.ant-select-item-option', '.el-select-dropdown__item',
    'li[class*="option"]', '[class*="option-item"]', '[class*="select-item"]',
    '[class*="dropdown-item"]', '[class*="menu-item"]',
    // Moka option rows (the element that actually commits on click)
    '[class*="sd-Menu-content-item"]', '[class*="sd-Select-common-item"]',
    // Workday options
    '[data-automation-id="promptOption"]', 'li[role="option"]', 'li'
  ].join(', ');
  // The clickable option ROW (commits the selection) — used to retarget a match
  // that landed on an inner label span.
  const OPTION_ROW_SEL = '[data-automation-id="promptOption"], [class*="sd-Menu-content-item"], [role="option"], [class*="option-item"], [class*="select-item"], [class*="el-select-dropdown__item"], .ant-select-item-option, li';

  // Dispatch a realistic event sequence. Moka commits only on a full
  // pointer+mouse sequence, not a bare click. PointerEvent for pointer* types.
  function fireSeq(el, types) {
    types.forEach(t => {
      const Ctor = t.startsWith('pointer') ? PointerEvent : MouseEvent;
      try { el.dispatchEvent(new Ctor(t, { bubbles: true, cancelable: true })); } catch (_) {}
    });
  }

  async function applyCustomSelect(f, value) {
    // Robust, framework-agnostic select: open the control, find the option list
    // that ACTUALLY appears (so we don't match a stale/unrelated portal), match
    // by text + synonyms, type-to-filter, and fall back to keyboard.
    const root = f.el;
    if (!root) return false;
    const wanted = String(value).trim();
    const wantedLc = wanted.toLowerCase();
    const syns = synonymsFor(wantedLc);
    const strictCountry = profileLocationKind(f) === 'country';

    try {
      // Snapshot dropdown containers already visible — the new one is this select's.
      const before = new Set(Array.from(document.querySelectorAll(DROPDOWN_CONTAINER_SEL)).filter(isVisible));

      const trigger = root.querySelector(
        '[data-automation-id="selectWidget"], .ant-select-selector, [role="combobox"], input:not([type="hidden"]), [class*="selector"], [class*="select-trigger"], [class*="placeholder"], [class*="selected"]'
      ) || root;
      fireSeq(trigger, ['pointerdown', 'mousedown', 'mouseup']);
      trigger.click();
      try { trigger.focus(); } catch (_) {}

      const matchOption = (opts) =>
        (strictCountry && opts.find(o => countryValuesEquivalent(o.textContent, wanted) ||
          countryValuesEquivalent(o.getAttribute('title'), wanted)))
        || (!strictCountry && (opts.find(o => o.textContent.trim().toLowerCase() === wantedLc)
        || opts.find(o => (o.getAttribute('title') || '').toLowerCase() === wantedLc)
        || opts.find(o => wantedLc.length >= 2 && o.textContent.trim().toLowerCase().includes(wantedLc))
        // Candidate preference matters for proficiency: Native should choose
        // Expert/C2 when available, not the first Advanced/C1 option in DOM.
        || syns.map(s => opts.find(o => o.textContent.trim().toLowerCase().includes(s)))
          .find(Boolean)));

      const collectOptions = () => {
        // Prefer options inside newly-opened containers; fall back to explicit roles.
        const newContainers = Array.from(document.querySelectorAll(DROPDOWN_CONTAINER_SEL))
          .filter(c => isVisible(c) && !before.has(c));
        let opts = [];
        newContainers.forEach(c => opts.push(...c.querySelectorAll(OPTION_LEAF_SEL)));
        if (!opts.length) opts.push(...document.querySelectorAll('[data-automation-id="promptOption"], [role="option"], .ant-select-item-option, .el-select-dropdown__item'));
        // visible, non-empty, short (real options, not paragraphs), de-duped
        return Array.from(new Set(opts)).filter(o => {
          const t = (o.textContent || '').trim();
          return isVisible(o) && t.length > 0 && t.length < 60;
        });
      };

      const selectionCommitted = expectedOption => {
        if (strictCountry) {
          const selected = root.querySelector && root.querySelector(
            '[data-automation-id="selectWidget"], .ant-select-selection-item, [class*="single-value"], [class*="selected"]'
          );
          const shown = selected || root;
          return countryValuesEquivalent(shown.getAttribute?.('data-value'), wanted) ||
            countryValuesEquivalent(shown.innerText || shown.textContent, wanted) ||
            countryValuesEquivalent(shown.value, wanted);
        }
        // Check the selected-value display, never a search box or the entire
        // dropdown. Otherwise an open menu containing Chinese/French can be
        // mistaken for a committed choice while English remains selected.
        const selected = root.querySelector && root.querySelector(
          '.ant-select-selection-item, [class*="single-value"], [data-automation-id="selectWidget"]'
        );
        const shown = String(selected?.innerText || selected?.textContent ||
          root.getAttribute?.('data-value') || root.innerText || root.textContent || '').trim();
        if (isPlaceholderText(shown)) return false;
        if (f.listPattern === 'lang-name') return valuesEquivalent(shown, wanted, f);
        if (f.listPattern?.startsWith('lang-')) return valuesEquivalent(shown, wanted, f);
        const expected = String(expectedOption || wanted).trim().toLowerCase();
        return !!expected && shown.toLowerCase().includes(expected);
      };

      const setSearchValue = (el, text) => {
        const proto = el.tagName.toLowerCase() === 'textarea'
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(el, text); else el.value = text;
        // Searchable selects must stay focused and open while filtering.
        // Dispatching change/blur here closes some Workday dropdowns before
        // Chinese or French can be chosen.
        el.dispatchEvent(new Event('input', { bubbles: true }));
      };

      // Poll for options (they render async), try type-to-filter midway.
      let pick = null, search = null, typed = false;
      for (let attempt = 0; attempt < 10 && !pick; attempt++) {
        await sleep(140);
        pick = matchOption(collectOptions());
        if (!pick && !typed && attempt >= 1) {
          // Searchable dropdown (e.g. Workday Country): type to filter a long/
          // virtualized list so the option renders.
          search = document.querySelector(
            '[data-automation-id="searchBox"], [data-automation-id="activeListContainer"] input:not([type="hidden"]), [role="listbox"] input:not([type="hidden"]), [role="dialog"] input:not([type="hidden"]), .ant-select-dropdown input:not([type="hidden"]), [class*="dropdown"] input:not([type="hidden"]), [class*="popup"] input:not([type="hidden"]), [class*="select"] input:not([type="hidden"])'
          ) || (trigger && trigger.tagName === 'INPUT' ? trigger : null)
            || (root.querySelector && root.querySelector('input:not([type="hidden"])'));
          if (search && isVisible(search)) {
            search.focus();
            // Type the country/plain name (not "China (+86)") so the filter matches.
            setSearchValue(search, wanted.replace(/\s*\(.*\)\s*$/, ''));
            typed = true;
          }
        }
      }

      if (pick) {
        // Retarget to the clickable row (a match may be on an inner label span)
        // and fire the full sequence Moka needs to commit.
        const row = pick.closest(OPTION_ROW_SEL) || pick;
        fireSeq(row, ['pointerover', 'mousedown', 'mouseup']);
        row.click();
        await sleep(220);
        if (selectionCommitted(pick.textContent)) return true;
      }

      // Keyboard fallback: if we typed a filter, the right item is usually
      // highlighted first — ArrowDown + Enter commits it.
      if (typed && search) {
        ['ArrowDown', 'Enter'].forEach(key =>
          search.dispatchEvent(new KeyboardEvent('keydown', { key, code: key, bubbles: true })));
        await sleep(100);
        // Treat as success only if the trigger now shows a non-placeholder value.
        if (selectionCommitted()) return true;
      }

      document.body.click(); // close if we failed
      return false;
    } catch (e) {
      return false;
    }
  }

  function synonymsFor(value) {
    const v = String(value).toLowerCase().trim();
    const map = {
      "yes": ["yes", "y", "是", "有", "有过"],
      "no":  ["no", "n", "否", "无", "没有"],
      "female": ["female", "f", "女", "女性"],
      "male":   ["male", "m", "男", "男性"],
      "master": ["master", "硕士", "mba", "ma", "msc"],
      "master's": ["master", "硕士", "mba", "ma", "msc"],
      "master's, business administration (mba)": ["master", "硕士", "mba"],
      "bachelor": ["bachelor", "本科", "学士", "ba", "bsc"],
      "bachelor's": ["bachelor", "本科", "学士", "ba", "bsc"],
      "phd": ["phd", "博士"],
      "doctor": ["phd", "博士"],
      "high school": ["high school", "高中"],
      "associate": ["associate", "大专", "专科"],
      "english": ["english", "英语", "英文"],
      "chinese": ["chinese", "中文", "汉语", "普通话", "mandarin"],
      "mandarin": ["mandarin", "chinese", "中文", "普通话"],
      "french": ["french", "法语", "法文"],
      // Proficiency levels — map the candidate's scale (Native/Proficient/Fluent/
      // Professional/Conversational/Basic) onto whatever scale the form uses,
      // including Workday's Beginner/Intermediate/Advanced/Expert.
      "native": ["native", "母语", "bilingual", "expert", "c2", "fluent", "advanced"],
      "proficient": ["proficient", "advanced", "c1", "熟练", "高级", "expert", "high"],
      "fluent": ["fluent", "流利", "advanced", "expert", "full professional"],
      "conversational": ["conversational", "会话", "会话流利", "口语流利", "intermediate", "limited"],
      "professional": ["professional", "professional working", "工作熟练", "工作", "advanced", "intermediate"],
      "advanced": ["advanced", "高级", "proficient", "expert"],
      "expert": ["expert", "精通", "native", "advanced"],
      "beginner": ["beginner", "basic", "elementary", "初级", "入门"],
      "working": ["working", "工作熟练", "熟练", "advanced", "intermediate"],
      "intermediate": ["intermediate", "中级", "中等"],
      "basic": ["basic", "elementary", "初级", "基础", "入门", "beginner"],
      "single": ["single", "未婚", "unmarried"],
      "married": ["married", "已婚"],
      "divorced": ["divorced", "离异", "离婚"],
      "身份证": ["身份证", "national id", "id card", "中国身份证"],
      "护照": ["护照", "passport"],
      "business administration": ["business administration", "工商管理", "管理"],
      "business english": ["business english", "商务英语", "英语"],
      "marketing": ["marketing", "市场营销", "营销"],
      "shanghai": ["shanghai", "上海", "上海市"],
      "china": ["china", "中国", "中华人民共和国"],
      "chinese (simplified)": ["chinese", "中文", "简体中文"],
      "linkedin": ["linkedin", "领英"],
      "+86": ["+86", "86", "中国", "china"],
      "手机": ["手机", "mobile", "移动电话", "cell"],
      "mobile": ["mobile", "手机", "移动电话"],
      "marketing manager": ["marketing manager", "市场经理", "营销经理"],
      "east asian": ["east asian", "asian", "亚洲", "东亚"],
      "prefer not": ["prefer not", "rather not", "decline", "not to say", "not to answer", "not disclose", "不愿", "不方便透露", "保密"],
      "prefer not to say": ["prefer not", "rather not", "decline", "not to say", "not to answer", "不愿透露"]
    };
    if (map[v]) return map[v];
    // Fallback: synonyms keyed by substring
    for (const k of Object.keys(map)) {
      if (v.includes(k)) return map[k];
    }
    return [v];
  }

  // =============================================
  // REPEATED RESUME SECTIONS — create empty ATS rows before filling.
  // Dayforce, Workday and similar forms hide Employment / Education /
  // Language inputs until the matching "Add ..." button is pressed.
  // =============================================
  async function ensureRepeatableRows(profile, resumeData) {
    const countProfileEntries = (prefix, key) => {
      let count = 0;
      for (let i = 1; i <= 12; i++) {
        if (String(profile[`${prefix}${i}-${key}`] || '').trim()) count = i;
      }
      return count;
    };

    const targets = {
      employment: Array.isArray(resumeData?.jobs) && resumeData.jobs.length
        ? resumeData.jobs.length
        : countProfileEntries('prof-job', 'company'),
      education: Array.isArray(resumeData?.education) && resumeData.education.length
        ? resumeData.education.length
        : countProfileEntries('prof-edu', 'school'),
      language: Math.max(
        Array.isArray(resumeData?.languages) ? resumeData.languages.length : 0,
        countProfileEntries('prof-lang', 'name')
      )
    };

    const added = { employment: 0, education: 0, language: 0, total: 0 };
    for (const kind of ['employment', 'education', 'language']) {
      // Oracle's tile editor must be saved one item at a time, not repeatedly
      // clicked as though every Add button creates another blank row.
      if (globalThis.JobMaidOracleHistory?.usesInlineSection(kind)) continue;
      const target = Math.min(Math.max(targets[kind] || 0, 0), 12);
      if (!target) continue;

      const markerKey = `jm${kind[0].toUpperCase()}${kind.slice(1)}Rows`;
      const previouslyCreated = Number(document.documentElement.dataset[markerKey] || 0);
      let current = Math.max(countRepeatableRows(kind), previouslyCreated);
      let attempts = 0;
      while (current < target && attempts < target && attempts < 12) {
        const button = findAddHistoryButton(kind);
        if (!button) break;

        const before = current;
        // Use the element's native click for framework handlers and default
        // actions, preceded by the pointer/mouse events required by a few ATS
        // component libraries. Dispatching a synthetic `click` event alone is
        // ignored by some React/Vue implementations.
        fireSeq(button, ['pointerdown', 'mousedown', 'mouseup']);
        try { button.click(); } catch (_) {
          fireSeq(button, ['click']);
        }
        attempts++;
        added[kind]++;
        added.total++;

        // Wait for React/Angular to render the newly-created controls. Some
        // hosted application forms take more than a second to mount a row.
        for (let poll = 0; poll < 12; poll++) {
          await sleep(125);
          current = countRepeatableRows(kind);
          if (current > before) break;
        }
        // Some ATS widgets create an empty card before its inputs become
        // measurable. Count the successful click so we do not click forever.
        if (current <= before) current = before + 1;
        document.documentElement.dataset[markerKey] = String(current);
      }
    }
    return added;
  }

  function findAddHistoryButton(kind) {
    const patterns = {
      employment: [
        /\badd\b.*\b(employment|work)(?:\s+(history|experience))?\b/i,
        /\badd\b.*\bexperience\b/i,
        /(新增|添加).*(工作经历|工作经验|任职经历|就业经历)/i
      ],
      education: [
        /\badd\b.*\b(education|academic|school)(?:\s+history)?\b/i,
        /(新增|添加).*(教育经历|教育背景|学历)/i
      ],
      language: [
        /\badd\b.*\blanguage\b/i,
        /(新增|添加).*语言/i
      ]
    };
    const candidates = Array.from(document.querySelectorAll([
      'button', '[role="button"]', 'input[type="button"]',
      'input[type="submit"]', 'a', '[data-action*="add" i]',
      '[class*="add-another" i]', '[class*="addAnother" i]',
      '[onclick]', '[tabindex]:not(input):not(textarea):not(select)'
    ].join(', ')));
    const usable = candidates.filter(el => {
      if (!isApplicationControl(el)) return false;
      if (el.getAttribute('data-qa') === 'profileItemInlineSaveButton') return false;
      if (!isVisible(el) || el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
      const text = historyButtonText(el);
      return text && text.length <= 120;
    });

    // Prefer an explicitly named button when the ATS provides one.
    const explicit = usable.find(el => {
      const text = historyButtonText(el);
      return patterns[kind].some(re => re.test(text));
    });
    if (explicit) return explicit;

    // Some forms (including the one shown by the user) label every repeated
    // section button only "+ Add Another". Associate such a generic button
    // with the nearest preceding Work / Education / Language heading instead
    // of requiring the kind to appear in the button text itself.
    const genericAdd = /^(?:\+\s*)?(?:add another|add more|add additional|新增一项|继续添加)$/i;
    return usable.find(el =>
      genericAdd.test(historyButtonText(el)) && sectionKindForField(el) === kind
    ) || null;
  }

  function historyButtonText(el) {
    // innerText and textContent usually contain the same string. Pick the
    // first value rather than joining them, otherwise "+ Add Another" becomes
    // duplicated and no longer matches the exact generic-button pattern.
    return clean([
      el.innerText,
      el.textContent,
      el.value,
      el.getAttribute('aria-label'),
      el.getAttribute('title')
    ].find(value => String(value || '').trim()) || '');
  }

  function countRepeatableRows(kind) {
    const fields = detectFields();
    // Prefer the resolved label alone. `hint` repeats that label plus ids and
    // placeholders, which would turn an exact "Language" label into a string
    // that no longer matches the language-name pattern.
    const labels = fields.map(f => clean(f.label || f.hint || ''));
    const patterns = {
      employment: /\b(employer|company)(?:\s+name)?\b|公司名称|雇主/i,
      education: /\b(school|institution|university|college)(?:\s+name)?\b|学校|院校|大学/i,
      language: /^(language|语言)(?:\s+(required|optional|select(?: one)?|please select|请选择))*$/i
    };
    const exclusions = {
      employment: /current|present|target|当前|目前|最近|目标/i,
      education: /current|present|当前|目前/i,
      language: /reading|writing|speaking|overall|proficiency|level|读|写|说|整体|熟练度/i
    };
    const fieldCount = labels.filter(label =>
      patterns[kind].test(label) && !exclusions[kind].test(label)).length;

    // Several ATS forms use identical or poorly-associated field labels, but
    // give every card a reliable heading such as "Work Experience 1" and
    // "Education 2". Counting those headings prevents the row-creation loop
    // from assuming that a successful Add Another click did nothing.
    const headingPatterns = {
      employment: /^(?:work experience|employment(?: history)?)\s*#?\s*\d+$/i,
      education: /^(?:education|education history|academic history)\s*#?\s*\d+$/i,
      language: /^(?:language|languages)\s*#?\s*\d+$/i
    };
    const headingCount = Array.from(document.querySelectorAll(
      'h1, h2, h3, h4, h5, h6, legend, [role="heading"]'
    )).filter(el => isApplicationControl(el) && headingPatterns[kind].test(clean(el.textContent || ''))).length;

    // Language widgets can expose both a search input and a select trigger
    // for one card. When numbered row headings exist, count cards, not controls.
    if (kind === 'language' && headingCount) return headingCount;
    return Math.max(fieldCount, headingCount);
  }

  // =============================================
  // RESUME FILE UPLOAD — attach the stored PDF/DOC to the page's file input
  // only after an explicit click in the side panel.
  // =============================================
  async function triggerResumeUpload() {
    const result = await uploadResumeFile();
    if (result.ok) {
      showToast('📎 Resume uploaded to this page.');
    } else if (result.reason === 'no-resume') {
      showToast('⚠️ Choose a resume in Job Maid first.');
    } else if (result.reason === 'no-upload-field') {
      showToast('⚠️ No Resume Upload field found on this page.');
    } else {
      showToast('❌ Could not upload the resume on this page.');
    }
    return result;
  }

  async function uploadResumeFile() {
    const { resumeFile } = await new Promise(r =>
      chrome.storage.local.get('resumeFile', d => r(d || {})));
    if (!resumeFile || !resumeFile.dataUrl) return { ok: false, reason: 'no-resume' };

    const input = findResumeFileInput();
    if (!input) return { ok: false, reason: 'no-upload-field' };

    try {
      const blob = await (await fetch(resumeFile.dataUrl)).blob();
      const file = new File([blob], resumeFile.name || 'resume.pdf',
        { type: resumeFile.type || blob.type || 'application/pdf' });
      const dt = new DataTransfer();
      dt.items.add(file);
      input.files = dt.files;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true };
    } catch (e) {
      console.warn('Job Maid resume upload failed:', e);
      return { ok: false, reason: 'upload-failed' };
    }
  }

  // Find the most likely "upload resume" file input. File inputs are usually
  // visually hidden behind a styled button, so we do NOT require visibility.
  function findResumeFileInput() {
    const inputs = Array.from(document.querySelectorAll('input[type="file"]')).filter(isApplicationControl);
    if (!inputs.length) return null;

    const scored = inputs.map(inp => {
      const accept = (inp.accept || '').toLowerCase();
      const direct = [
        inp.name, inp.id, inp.getAttribute('aria-label'), inp.getAttribute('title'), inp.placeholder,
        inp.id && document.querySelector(`label[for="${CSS.escape(inp.id)}"]`)?.textContent
      ].filter(Boolean).join(' ').toLowerCase();
      const container = inp.closest(
        '[class*="resume" i], [class*="upload" i], [class*="attachment" i], fieldset, [role="group"], section, .form-item, .field'
      ) || inp.parentElement;
      const ctx = ((container && container.textContent) || '').toLowerCase().slice(0, 600);
      const combined = `${direct} ${ctx}`;
      const hasResumeContext = /\bresume\b|\bcv\b|简历/.test(combined);
      let score = 0;
      if (/\b(import|upload|attach|add)\s+(a\s+)?(resume|cv)\b|上传.*简历|导入.*简历/.test(combined)) score += 6;
      else if (hasResumeContext) score += 4;
      if (/resume|cv|简历/.test(direct)) score += 4;
      if (/pdf|msword|wordprocessing|document|\.doc/.test(accept)) score += 2;
      if (/cover\s*letter|additional\s*document|photo|portfolio|求职信|其他附件/.test(ctx) && !/resume|cv|简历/.test(direct)) score -= 6;
      return { inp, score, hasResumeContext };
    }).sort((a, b) => b.score - a.score);

    // Never fall back to an arbitrary file input. On later application pages
    // the only file control may be Cover Letter / Additional Documents.
    return scored[0].hasResumeContext && scored[0].score >= 4 ? scored[0].inp : null;
  }

  // =============================================
  // CONSENT CHECKBOXES & RADIO GROUPS
  // =============================================

  function fillConsentCheckboxes() {
    let count = 0;
    document.querySelectorAll('input[type="checkbox"]').forEach(cb => {
      if (!isApplicationControl(cb)) return;
      if (cb.checked || cb.disabled) return;
      // NOTE: do NOT require the <input> itself to be visible — Beisen/北森 and
      // many ATS hide the real input (0×0) behind a styled box. Require the
      // surrounding label/container to be visible instead.
      const container = cb.closest('label, .checkbox, [class*="checkbox"], .form-item, li, div') || cb.parentElement;
      if (container && !isVisible(container) && !isVisible(cb)) return;
      const hint = (resolveLabel(cb) + ' ' + (cb.getAttribute('aria-label') || '') + ' ' + ((container || cb).textContent || '')).toLowerCase();
      if (!isConsent(hint)) return;

      // Prefer clicking the styled label/container (drives the framework);
      // fall back to setting checked directly.
      const clickTarget = cb.closest('label') || container;
      if (clickTarget && clickTarget !== cb) {
        clickTarget.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        clickTarget.click();
      }
      if (!cb.checked) {
        cb.checked = true;
        cb.dispatchEvent(new Event('change', { bubbles: true }));
        cb.dispatchEvent(new Event('click', { bubbles: true }));
      }
      count++;
    });

    // Custom checkbox widgets (no underlying <input>)
    document.querySelectorAll('[role="checkbox"], [role="switch"], .ant-checkbox, [class*="checkbox-wrapper"], [class*="Checkbox"]').forEach(el => {
      if (!isApplicationControl(el)) return;
      if (el.querySelector('input[type="checkbox"]')) return; // handled above
      if (!isVisible(el)) return;
      if (el.getAttribute('aria-checked') === 'true' || el.className.includes('checked')) return;
      const hint = ((el.textContent || '') + ' ' + (el.getAttribute('aria-label') || '')).toLowerCase();
      if (isConsent(hint)) {
        el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        el.click();
        count++;
      }
    });
    return count;
  }
  function isConsent(hint) {
    // Agreement links are written as 《...协议/声明/政策/函》 — a checkbox next to
    // one of those is almost always a consent box.
    if (/《[^》]*(协议|声明|政策|须知|函|条款|隐私)[^》]*》/.test(hint)) return true;
    return [
      /i agree/i, /i consent/i, /i confirm/i, /i acknowledge/i, /i accept/i,
      /i understand/i, /i certify/i, /i authorize/i, /i have read/i,
      /我已阅读/i, /我同意/i, /我确认/i, /我了解/i, /我授权/i, /已阅读并同意/i, /confirmed/i,
      /同意.*(隐私|条款|声明|政策|传输|处理|收集|使用|协议)/i,
      /(隐私|条款|声明|政策|传输|处理|收集|使用|协议).*同意/i,
      /真实准确/i, /真实有效/i, /信息属实/i, /阅读.*同意/i,
      /terms.*conditions/i, /privacy.*policy/i, /data.*processing/i,
      /data.*transfer/i, /accurate.*complete/i, /true.*correct/i
    ].some(p => p.test(hint));
  }

  // =============================================
  // PERIOD (起止时间) DATE GROUPS — year/month dropdowns can't be matched
  // per-field (their only label is a generic 年/月), so we find each period
  // block, map it to a job by order, and fill year/month from job dates.
  // =============================================
  function fillCurrentJobCheckboxes(profile) {
    const controls = Array.from(document.querySelectorAll(
      'input[type="checkbox"], [role="checkbox"]'
    )).filter(el => {
      if (!isApplicationControl(el)) return false;
      if (!isVisible(el)) return false;
      const label = el.id
        ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`)
        : null;
      const context = clean([
        label?.textContent,
        el.closest('label')?.textContent,
        el.getAttribute('aria-label'),
        el.parentElement?.textContent
      ].find(value => String(value || '').trim()) || '');
      return /^(?:i\s+)?currently work here$|^current job$|至今|目前仍在职/i.test(context);
    });

    let changed = 0;
    controls.forEach((control, index) => {
      const start = String(profile[`prof-job${index + 1}-start`] || '').trim();
      if (!start) return;
      const end = String(profile[`prof-job${index + 1}-end`] || '').trim();
      const sourceCurrent = profile[`prof-job${index + 1}-current`];
      const shouldBeCurrent = typeof sourceCurrent === 'boolean'
        ? sourceCurrent : !end || /present|current|now|至今/i.test(end);
      const isChecked = control.tagName === 'INPUT'
        ? !!control.checked
        : control.getAttribute('aria-checked') === 'true';
      if (isChecked === shouldBeCurrent) return;

      try { control.click(); } catch (_) { fireSeq(control, ['click']); }
      // Native inputs normally update themselves on click. The fallback keeps
      // plain/custom checkbox implementations synchronized for the form app.
      if (control.tagName === 'INPUT' && control.checked !== shouldBeCurrent) {
        control.checked = shouldBeCurrent;
        control.dispatchEvent(new Event('input', { bubbles: true }));
        control.dispatchEvent(new Event('change', { bubbles: true }));
      }
      changed++;
    });
    return changed;
  }

  // Fill readonly month/year datepicker inputs by their stable repeated-row
  // names. Envista/SmartDreamers uses names such as
  // experience[0][work_start] and experience[0][work_end].
  function fillReadonlyMonthYearDates(profile) {
    let changed = 0;
    const inputs = Array.from(document.querySelectorAll('input[readonly]:not(:disabled)'))
      .filter(el => isApplicationControl(el) && isVisible(el) && isSupportedReadonlyDate(el));

    inputs.forEach(el => {
      const name = String(el.name || '');
      let index;
      let isEnd = false;
      let profileValue = '';
      let listPattern = '';

      let match = name.match(/^(?:experience|employment|work)\[(\d+)\]\[(work_)?(start|from|end|to)(?:_date)?\]$/i);
      if (match) {
        index = Number(match[1]) + 1;
        isEnd = /^(end|to)$/i.test(match[3]);
        listPattern = isEnd ? 'work-end' : 'work-start';
        profileValue = profile[`prof-job${index}-${isEnd ? 'end' : 'start'}`] || '';
      } else {
        match = name.match(/^education\[(\d+)\]\[(?:education_|school_)?(start|from|end|to)(?:_date)?\]$/i);
        if (!match) return;
        index = Number(match[1]) + 1;
        isEnd = /^(end|to)$/i.test(match[2]);
        listPattern = isEnd ? 'edu-end' : 'edu-start';
        profileValue = profile[`prof-edu${index}-${isEnd ? 'end' : 'start'}`] ||
          educationRangePart(profile[`prof-edu${index}-dates`], isEnd);
      }

      if (!profileValue) return;
      const wanted = formatDateForField({
        el,
        type: (el.type || 'text').toLowerCase(),
        label: isEnd ? 'To' : 'From',
        listPattern
      }, profileValue);
      if (!wanted || String(el.value || '').trim() === wanted) return;

      if (setNativeValue(el, wanted) && String(el.value || '').trim() === wanted) {
        changed++;
      }
    });
    return changed;
  }

  async function fillDateGroups(profile) {
    let count = 0;
    const anchors = Array.from(document.querySelectorAll(
      'label, legend, .form-label, [class*="label"], [class*="title"], dt, th'
    )).filter(el => isApplicationControl(el) && isVisible(el) &&
      /起止时间|起止日期|工作时间|在职时间|起始.*(结束|至今)|employ(ment)?\s*(date|period)|date\s*range|period/i.test((el.textContent || '').trim()) &&
      (el.textContent || '').trim().length < 40);

    let jobIdx = 0;
    for (const anchor of anchors) {
      jobIdx++;
      const start = (profile[`prof-job${jobIdx}-start`] || '').trim(); // "YYYY-MM"
      const end = (profile[`prof-job${jobIdx}-end`] || '').trim();
      if (!start && !end) continue;
      const [sy, sm] = start.split(/[-/.]/);
      const [ey, em] = end.split(/[-/.]/);

      // Find the container that actually holds the date controls.
      let container = anchor.closest('.form-item, .field, [class*="form-item"], [class*="field"], [class*="row"], li, tr') || anchor.parentElement;
      for (let up = 0; up < 4 && container; up++) {
        const ctrls = dateControlsIn(container);
        if (ctrls.length >= 2) break;
        container = container.parentElement;
      }
      if (!container) continue;

      const controls = dateControlsIn(container);
      // Classify by placeholder/text: year vs month, in document order.
      const years = [], months = [];
      controls.forEach(c => {
        const txt = controlPlaceholder(c).toLowerCase();
        if (/年|year/.test(txt)) years.push(c);
        else if (/月|month/.test(txt)) months.push(c);
      });

      const setOne = async (ctrl, val) => {
        if (!ctrl || !val) return;
        const pseudo = pseudoFieldFor(ctrl);
        if (await applyValue(pseudo, val)) count++;
      };
      // Order: [startYear, endYear], [startMonth, endMonth]
      if (sy) await setOne(years[0], String(parseInt(sy, 10)));
      if (ey) await setOne(years[1], String(parseInt(ey, 10)));
      if (sm) await setOne(months[0], String(parseInt(sm, 10)));
      if (em) await setOne(months[1], String(parseInt(em, 10)));

      // "至今 / Present" — if no end date, tick the present checkbox in this block.
      if (!end && profile[`prof-job${jobIdx}-current`] !== false) {
        const present = Array.from(container.querySelectorAll('input[type="checkbox"], [role="checkbox"]'))
          .find(cb => /至今|present|current|now/i.test((cb.closest('label')?.textContent || cb.parentElement?.textContent || '')));
        if (present && !present.checked) {
          (present.closest('label') || present).click();
          if (present.tagName === 'INPUT' && !present.checked) { present.checked = true; present.dispatchEvent(new Event('change', { bubbles: true })); }
          count++;
        }
      }
    }
    return count;
  }
  // "Type to Add Skills" widgets (Workday etc.): type each skill, wait for the
  // suggestion list, click the matching suggestion (or press Enter) to add a tag.
  async function fillSkills() {
    const { resumeData } = await new Promise(r => chrome.storage.local.get('resumeData', d => r(d || {})));
    const skills = (resumeData && Array.isArray(resumeData.skills)) ? resumeData.skills : [];
    if (!skills.length) return 0;

    // Find the skills input (label/placeholder mentions "skill" / "type to add").
    const input = Array.from(document.querySelectorAll('input:not([type="hidden"]), textarea')).find(e => {
      if (!isApplicationControl(e)) return false;
      if (!isVisible(e)) return false;
      const ctx = (resolveLabel(e) + ' ' + (e.getAttribute('aria-label') || '') + ' ' + (e.placeholder || '')).toLowerCase();
      return /skill|type to add|添加技能|技能/.test(ctx);
    });
    if (!input) return 0;
    // If tags already exist, don't pile more on.
    const container = input.closest('[data-automation-id], .form-item, div') || input.parentElement;
    if (container && /×|✕/.test(container.textContent || '') && (container.textContent || '').length > 30) return 0;

    let count = 0;
    for (const skill of skills.slice(0, 8)) {
      input.focus();
      setNativeValue(input, skill);
      input.dispatchEvent(new KeyboardEvent('keydown', { key: skill.slice(-1), bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keyup', { key: skill.slice(-1), bubbles: true }));
      await sleep(700);
      const sk = skill.toLowerCase().replace(/\s*\(.*\)\s*/g, '').trim();
      const opt = Array.from(document.querySelectorAll('[role="option"], [data-automation-id="promptOption"], li[role="option"], li'))
        .filter(isVisible).find(o => o.textContent.trim().toLowerCase().includes(sk.slice(0, 10)));
      if (opt) {
        fireSeq(opt.closest(OPTION_ROW_SEL) || opt, ['pointerover', 'mousedown', 'mouseup', 'click']);
        count++;
      } else {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
        input.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', bubbles: true }));
      }
      await sleep(300);
      setNativeValue(input, ''); // clear for the next skill
    }
    return count;
  }

  // Workday From/To dates: pairs of spinbutton inputs
  // (dateSectionMonth-input + dateSectionYear-input). Scoped to Work Experience
  // (before the Education section) so we don't fill education dates by mistake.
  async function fillWorkdayDates(profile) {
    let count = 0;
    let months = Array.from(document.querySelectorAll('input[data-automation-id="dateSectionMonth-input"]')).filter(el => isApplicationControl(el) && isVisible(el));
    let years = Array.from(document.querySelectorAll('input[data-automation-id="dateSectionYear-input"]')).filter(el => isApplicationControl(el) && isVisible(el));
    if (!months.length || !years.length) return 0;

    // Bound to the Work Experience region (stop at the Education heading).
    const eduHeading = Array.from(document.querySelectorAll('h1,h2,h3,h4,label,legend,div,span'))
      .find(e => isApplicationControl(e) && isVisible(e) && /^\s*Education\s*$/i.test((e.textContent || '').trim()));
    const beforeEdu = el => !eduHeading || !!(el.compareDocumentPosition(eduHeading) & Node.DOCUMENT_POSITION_FOLLOWING);
    months = months.filter(beforeEdu);
    years = years.filter(beforeEdu);

    const setSpin = (input, num) => {
      if (!input || !num) return false;
      try { input.focus(); } catch (_) {}
      setNativeValue(input, String(parseInt(num, 10)));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      try { input.blur(); } catch (_) {}
      return true;
    };

    const n = Math.min(months.length, years.length);
    for (let i = 0; i < n; i++) {
      const jobIdx = Math.floor(i / 2) + 1;          // widget pair per job
      const isFrom = i % 2 === 0;                      // From then To
      const date = (isFrom ? profile[`prof-job${jobIdx}-start`] : profile[`prof-job${jobIdx}-end`]) || '';
      const m = String(date).match(/(\d{4})[-/.](\d{1,2})/);
      if (!m) continue;
      if (setSpin(months[i], m[2])) count++;
      if (setSpin(years[i], m[1])) count++;
      await sleep(60);
    }
    return count;
  }

  function dateControlsIn(container) {
    return Array.from(container.querySelectorAll(
      'select, .ant-select:not(.ant-select-disabled), [role="combobox"], [class*="el-select"], [class*="selector"], input'
    )).filter(el => isApplicationControl(el) && isVisible(el) && /年|月|year|month|date|date|起|止|时间/i.test(
      (controlPlaceholder(el) + ' ' + (el.closest('[class*="picker"], [class*="date"]')?.className || ''))
    ));
  }
  function controlPlaceholder(el) {
    return (
      el.getAttribute?.('placeholder') ||
      el.querySelector?.('[class*="placeholder"]')?.textContent ||
      el.querySelector?.('.ant-select-selection-placeholder')?.textContent ||
      el.getAttribute?.('data-placeholder') ||
      (el.tagName === 'SELECT' ? (el.options?.[0]?.text || '') : '') ||
      el.textContent || ''
    ).trim();
  }
  function pseudoFieldFor(el) {
    const tag = el.tagName.toLowerCase();
    const isNativeSelect = tag === 'select';
    const isCustom = !isNativeSelect && tag !== 'input';
    return {
      el,
      kind: isCustom ? 'custom-select' : 'native',
      type: isNativeSelect ? 'select' : (isCustom ? 'select' : 'text')
    };
  }

  function fillRadioGroups(profile) {
    let count = 0;
    const groups = {};
    document.querySelectorAll('input[type="radio"]').forEach(r => {
      if (!isApplicationControl(r)) return;
      if (!isVisible(r) || r.disabled) return;
      const k = r.name || ('__rg_' + (r.closest('fieldset')?.id || Math.random()));
      (groups[k] = groups[k] || []).push(r);
    });
    Object.values(groups).forEach(list => {
      if (list.some(r => r.checked)) return;
      const ghint = list.map(r => resolveLabel(r) + ' ' + (r.closest('fieldset')?.querySelector('legend')?.textContent || '')).join(' ').toLowerCase();
      const ans = answerYesNoQuestion(ghint, profile);
      if (!ans) return;
      const syns = synonymsFor(ans.toLowerCase());
      const target = list.find(r => {
        const t = (resolveLabel(r) + ' ' + r.value).toLowerCase();
        return syns.some(s => t.includes(s));
      });
      if (target) {
        target.checked = true;
        target.dispatchEvent(new Event('change', { bubbles: true }));
        target.click();
        count++;
      }
    });
    return count;
  }
  function answerYesNoQuestion(hint, profile) {
    if (/authorized.*work.*us|us.*work.*auth|美国.*工作/.test(hint)) return profile['prof-us-auth'];
    if (/authorized.*work.*canada|加拿大.*工作/.test(hint)) return profile['prof-ca-auth'];
    if (/authorized.*work.*uk|united kingdom|英国.*工作/.test(hint)) return profile['prof-uk-auth'];
    if (/sponsor|visa.*sponsor|需要.*签证|require.*visa/.test(hint)) return profile['prof-sponsorship'];
    if (/willing.*relocat|open.*relocat|relocat|搬迁|异地/.test(hint)) return profile['prof-relocate'];
    if (/disability|残疾|残障/.test(hint)) return profile['prof-disability'];
    if (/veteran|退伍|军人/.test(hint)) return profile['prof-veteran'];
    if (/gender|性别/.test(hint)) return profile['prof-gender'];
    if (/previously.*employ|former.*employ|currently.*employ.*here|曾.*受雇/.test(hint)) return profile['prof-prev-employed-target'];
    if (/any.*work.*experience|是否有.*工作经[历验]/.test(hint)) return profile['prof-has-experience'];
    return null;
  }

  // =============================================
  // REVIEW PANEL (asks user for missing info)
  // =============================================

  async function showReviewPanel(unfilled, profile) {
    closeReviewPanel();

    // For custom-selects, try to harvest the real option list by briefly opening
    // the dropdown — gives us a real <select> dropdown in the panel instead of
    // a useless freetext input.
    for (const f of unfilled) {
      if (f.kind === 'custom-select' && (!f.options || !f.options.length)) {
        try { f.options = await harvestCustomSelectOptions(f.el); } catch (_) {}
      }
    }

    const panel = document.createElement('div');
    panel.id = 'job-maid-panel';
    panel.innerHTML = `
      <div class="jm-panel-header">
        <div>
          <div class="jm-panel-title">👩‍💼 Job Maid</div>
          <div class="jm-panel-sub">${unfilled.length} field(s) need your input</div>
        </div>
        <button class="jm-panel-close" id="jm-panel-x">✕</button>
      </div>
      <div class="jm-panel-body" id="jm-panel-body"></div>
      <div class="jm-panel-footer">
        <label class="jm-panel-remember">
          <input type="checkbox" id="jm-panel-remember" checked>
          Remember answers for next time
        </label>
        <button class="jm-panel-btn jm-panel-btn-primary" id="jm-panel-apply">Apply All & Save</button>
      </div>
    `;
    document.body.appendChild(panel);

    const body = panel.querySelector('#jm-panel-body');
    unfilled.forEach((f) => {
      const card = document.createElement('div');
      card.className = 'jm-card';
      card.dataset.fid = f.fid;

      const labelHTML = `<div class="jm-card-label">${escapeHtml(f.label || '(unnamed field)')}${f.required ? ' <span class="jm-req">*</span>' : ''}</div>`;
      let inputHTML = '';
      const hasRealOptions = f.options && f.options.length > 0;
      const looksYesNo = isYesNoQuestion(f.label || '', f.options);

      if (hasRealOptions) {
        inputHTML = `<select class="jm-card-input" data-input>
          <option value="">— select —</option>
          ${f.options.map(o => `<option value="${escapeAttr(o)}">${escapeHtml(o)}</option>`).join('')}
        </select>`;
      } else if (f.type === 'textarea') {
        inputHTML = `<textarea class="jm-card-input" data-input rows="3"></textarea>`;
      } else if (f.type === 'date') {
        inputHTML = `<input type="date" class="jm-card-input" data-input />`;
      } else if (isPhenomMonthDateField(f)) {
        inputHTML = `<input type="month" class="jm-card-input" data-input />`;
      } else if (isEmailAddressField(f)) {
        inputHTML = `<input type="email" class="jm-card-input" data-input />`;
      } else if (isUrlAddressField(f)) {
        inputHTML = `<input type="url" class="jm-card-input" data-input />`;
      } else if (f.type === 'number' || f.type === 'tel') {
        inputHTML = `<input type="${f.type}" class="jm-card-input" data-input />`;
      } else {
        inputHTML = `<input type="text" class="jm-card-input" data-input placeholder="${escapeAttr(f.placeholder || '')}" />`;
      }

      // Yes/No quick-pick row (when the question is binary). Falls back to the
      // freetext input above if "Yes"/"No" don't fit, so user can still type.
      const yesNoHTML = looksYesNo
        ? `<div class="jm-quick-row">
             <button class="jm-quick-btn" data-quick="No">No</button>
             <button class="jm-quick-btn" data-quick="Yes">Yes</button>
           </div>`
        : '';

      const meta = f.kind === 'custom-select' && !hasRealOptions
        ? 'Custom dropdown — couldn\'t auto-detect options. Type or use Locate.'
        : (looksYesNo ? 'Yes / No question' : f.type);

      card.innerHTML = `
        ${labelHTML}
        ${yesNoHTML}
        <div class="jm-card-row">
          ${inputHTML}
          <button class="jm-card-locate" data-locate title="Highlight on page">📍</button>
        </div>
        <div class="jm-card-meta">${meta}</div>
      `;
      body.appendChild(card);

      card.querySelector('[data-locate]').addEventListener('click', () => locateField(f));
      card.querySelectorAll('[data-quick]').forEach(btn => {
        btn.addEventListener('click', () => {
          const v = btn.getAttribute('data-quick');
          const inp = card.querySelector('[data-input]');
          if (inp) inp.value = v;
          card.querySelectorAll('[data-quick]').forEach(b => b.classList.toggle('jm-quick-on', b === btn));
        });
      });
    });

    panel.querySelector('#jm-panel-x').addEventListener('click', closeReviewPanel);
    panel.querySelector('#jm-panel-apply').addEventListener('click', () => applyReviewAnswers(unfilled));
  }

  // Heuristic: does this question look binary (Yes/No)?
  function isYesNoQuestion(label, options) {
    const text = (label || '').toLowerCase();
    if (/^(do|does|did|are|is|have|has|will|would|can|could|may|might|should|were|was)\s+/i.test(text)) return true;
    if (/^是否|^请问.*是否|是否(为|有|曾|愿)/.test(label || '')) return true;
    if (options && options.length === 2) {
      const set = options.map(o => o.toLowerCase().trim());
      const yesnoLike = ['yes', 'no', '是', '否', '有', '无', '是的', '不是'];
      if (set.every(o => yesnoLike.includes(o))) return true;
    }
    return false;
  }

  // Briefly opens a custom dropdown, scrapes visible option text, closes it.
  async function harvestCustomSelectOptions(rootEl) {
    if (!rootEl) return [];
    const trigger = rootEl.querySelector('[data-automation-id="selectWidget"], .ant-select-selector, [role="combobox"], [class*="trigger"], button, [tabindex]') || rootEl;
    try {
      trigger.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      trigger.click();
      await sleep(180);
      const optEls = Array.from(document.querySelectorAll(
        '[data-automation-id="promptOption"], .ant-select-item-option, [role="option"], .el-select-dropdown__item, [class*="option-item"], [class*="dropdown-item"], li[role="presentation"], li.select2-results__option'
      )).filter(isVisible);
      const opts = optEls.map(o => (o.innerText || o.textContent || '').trim()).filter(Boolean);
      // Close the dropdown
      document.body.click();
      // De-dupe and trim
      return [...new Set(opts)].filter(o => o.length < 80).slice(0, 40);
    } catch (_) {
      try { document.body.click(); } catch (__) {}
      return [];
    }
  }

  async function applyReviewAnswers(unfilled) {
    const panel = document.getElementById('job-maid-panel');
    if (!panel) return;
    const remember = panel.querySelector('#jm-panel-remember').checked;
    const learnedDelta = {};
    let applied = 0;
    for (const f of unfilled) {
      const card = panel.querySelector(`.jm-card[data-fid="${f.fid}"]`);
      if (!card) continue;
      const input = card.querySelector('[data-input]');
      const val = input?.value?.trim();
      if (!val) continue;
      const ok = await applyValue(f, val);
      if (ok) {
        applied++;
        if (remember && f.label && !profileLocationKind(f) &&
            !isEmailAddressField(f) && !isUrlAddressField(f)) learnedDelta[labelKey(f.label)] = val;
        card.classList.add('jm-card-done');
      } else {
        card.classList.add('jm-card-error');
      }
    }
    if (Object.keys(learnedDelta).length) {
      chrome.runtime.sendMessage({ type: 'MERGE_LEARNED', learned: learnedDelta });
    }
    showToast(`✅ Applied ${applied} answer(s)${Object.keys(learnedDelta).length ? ', saved for next time' : ''}.`);
    if (applied >= unfilled.length) {
      setTimeout(closeReviewPanel, 800);
    }
  }
  function closeReviewPanel() {
    document.getElementById('job-maid-panel')?.remove();
  }
  function locateField(f) {
    if (!f.el) return;
    f.el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    f.el.classList.add('jm-flash');
    setTimeout(() => f.el.classList.remove('jm-flash'), 1800);
  }
  function escapeHtml(s) {
    return String(s || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function escapeAttr(s) { return escapeHtml(s); }

  // =============================================
  // JD EXTRACTION & TOAST
  // =============================================

  function extractJD() {
    const selectors = [
      '[class*="job-description"]', '[class*="jobDescription"]',
      '[class*="posting-"]', '[class*="description__text"]',
      '.jobs-description__content', '.jobs-box__html-content',
      '[data-automation-id="jobPostingDescription"]',
      '.job-desc', '.job-detail', '[class*="job-intro"]',
      'article', '.job-details', '[role="main"]', 'main'
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el && el.innerText.length > 100) return el.innerText.trim().substring(0, 8000);
    }
    const sel = window.getSelection().toString();
    if (sel.length > 50) return sel;
    return null;
  }

  // Country and address fields always follow the saved profile. ATS defaults
  // and old applications can preselect another country even without a parsed
  // resume, so those fields cannot use the normal "already filled" shortcut.
  function shouldFill(f, overwrite) {
    if (!f.alreadyFilled) return true;
    if (isEmailAddressField(f) || isUrlAddressField(f)) return true;
    if (profileLocationKind(f)) return true;
    // Existing applications and resume imports often preselect English in
    // every language row. Reconcile each row with the saved three languages.
    if (/^lang-/.test(f.listPattern || '')) return true;
    // When a resume is loaded, rewrite ANY pre-filled field we have data for
    // (the loops still skip it if the value already matches). This makes
    // "Auto-Fill" overwrite a section pre-filled by a former application.
    return overwrite;
  }
  function currentValueOf(f) {
    const el = f.el;
    if (!el) return '';
    if (f.kind === 'custom-select') {
      const selected = el.querySelector?.(
        '.ant-select-selection-item, [class*="single-value"], [data-automation-id="selectWidget"]'
      );
      return (selected?.innerText || el.getAttribute?.('data-value') || el.innerText || '').trim();
    }
    if (el.tagName === 'SELECT') { const o = el.options[el.selectedIndex]; return o ? o.text : ''; }
    return el.value || '';
  }
  function canonicalCountry(value) {
    const raw = String(value == null ? '' : value).toLowerCase()
      .replace(/^\s*country(?:\s*\/\s*region)?\s*[:*]?\s*/i, '')
      .replace(/[’']/g, '')
      .replace(/[^a-z0-9一-鿿]+/g, ' ').trim().replace(/\s+/g, ' ');
    if (!raw) return '';
    // Never treat Hong Kong, Macau or Taiwan as equivalent to mainland China.
    if (/hong kong|macau|macao|taiwan|香港|澳门|澳門|台湾|臺灣/.test(raw)) return raw;
    if (/^(china|mainland china|china mainland|china prc|pr china|peoples republic of china|the peoples republic of china|china peoples republic(?: of)?|prc|cn|chn|中国|中华人民共和国|中国大陆)$/.test(raw)) return 'china';
    return raw;
  }
  function countryValuesEquivalent(a, b) {
    const A = canonicalCountry(a), B = canonicalCountry(b);
    return !!A && !!B && A === B;
  }
  function valuesEquivalent(a, b, f) {
    // Do not strip punctuation from email: first.last@example.com and
    // firstlast@example.com are different addresses.
    if (isEmailAddressField(f) || isUrlAddressField(f)) {
      return globalThis.JobMaidContactFields.equivalent(f, a, b);
    }
    if (/^(?:work|edu)-(?:start|end)$/.test(f?.listPattern || '')) {
      const A = yearMonthParts(a), B = yearMonthParts(b);
      return !!A && !!B && A.year === B.year && A.month === B.month;
    }
    if (f && f.listPattern === 'lang-name') {
      const language = value => {
        const text = String(value || '').toLowerCase();
        if (/english|英语|英文/.test(text)) return 'english';
        if (/chinese|mandarin|中文|汉语|普通话/.test(text)) return 'chinese';
        if (/french|法语|法文/.test(text)) return 'french';
        return text.trim();
      };
      return !!language(a) && language(a) === language(b);
    }
    if (f && /^lang-(?:overall|comprehension|reading|writing|speaking)$/.test(f.listPattern || '')) {
      const selected = String(a || '').toLowerCase();
      const target = String(b || '').toLowerCase();
      const levels = {
        native: /\bnative\b|\bexpert\b|\bbilingual\b|\bc2\b|母语|精通/i,
        proficient: /\bproficient\b|\badvanced\b|\bc1\b|熟练|高级/i,
        fluent: /\bfluent\b|\badvanced\b|\bc1\b|流利/i,
        conversational: /\bconversational\b|\bintermediate\b|\bb1\b|\bb2\b|会话|中级/i
      };
      return levels[target] ? levels[target].test(selected) :
        !!target && selected.includes(target);
    }
    const kind = profileLocationKind(f);
    if (kind === 'country') return countryValuesEquivalent(a, b);
    if (kind && kind !== 'address') {
      const n = s => String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9一-鿿]+/g, '');
      const A = n(a), B = n(b);
      return !!A && !!B && (A === B || (kind !== 'postal' &&
        ((A === '上海' || A === '上海市') && B === 'shanghai' ||
          (B === '上海' || B === '上海市') && A === 'shanghai')));
    }
    const n = s => String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9一-鿿]+/g, '');
    const A = n(a), B = n(b);
    if (!A || !B) return false;
    return A === B || A.includes(B) || B.includes(A);
  }

  // Overlay parsed-resume data onto the profile so work experience / education /
  // languages come from the uploaded resume (any number of jobs, most-recent
  // first). Converts "YYYY-MM"/"Present" dates to the profile's shape.
  function applyResumeData(profile, rd) {
    if (!rd || (!Array.isArray(rd.jobs) && !Array.isArray(rd.education) && !Array.isArray(rd.languages))) return profile;
    const p = Object.assign({}, profile);
    // Current parsed CV replaces history; it must not inherit older CV rows.
    for (const key of Object.keys(p)) {
      if (/^prof-(job|edu|lang)\d+-/.test(key) || /^prof-lang-/.test(key) || key === 'prof-languages') delete p[key];
    }
    const norm = d => {
      if (!d) return '';
      if (/present|current|now|至今/i.test(d)) return '';
      const parts = yearMonthParts(d);
      if (parts && parts.month >= 1 && parts.month <= 12) {
        return `${parts.year}-${String(parts.month).padStart(2, '0')}`;
      }
      const y = String(d).match(/\b(20\d{2}|19\d{2})\b/);
      return y ? y[1] : String(d).trim();
    };
    (rd.jobs || []).forEach((j, i) => {
      const n = i + 1;
      if (j.company) p[`prof-job${n}-company`] = j.company;
      if (j.title) p[`prof-job${n}-title`] = j.title;
      // A missing date in this resume must not inherit another job's saved
      // period. Preserve display-form months such as "February 2022" too.
      p[`prof-job${n}-start`] = norm(j.from);
      p[`prof-job${n}-end`] = norm(j.to);
      p[`prof-job${n}-current`] = /present|current|now|至今/i.test(String(j.to || ''));
      if (j.location) p[`prof-job${n}-location`] = j.location;
      const descriptionBullets = Array.isArray(j.descriptionBullets)
        ? j.descriptionBullets
        : Array.isArray(j.description)
          ? j.description
          : [];
      const fullDescription = descriptionBullets.length
        ? descriptionBullets
            .map(b => String(b || '').replace(/^\s*[-*•]+\s*/, '').trim())
            .filter(Boolean)
            .map(b => `• ${b}`)
            .join('\n')
        : String(j.description || '').trim();
      if (fullDescription) p[`prof-job${n}-description`] = fullDescription;
    });
    if (rd.jobs && rd.jobs.length) p['prof-has-experience'] = 'Yes';
    (rd.education || []).forEach((e, i) => {
      const n = i + 1;
      if (e.school) p[`prof-edu${n}-school`] = e.school;
      if (e.degree) p[`prof-edu${n}-degree`] = e.degree;
      if (e.major) p[`prof-edu${n}-major`] = e.major;
      p[`prof-edu${n}-start`] = norm(e.from);
      p[`prof-edu${n}-end`] = norm(e.to);
      p[`prof-edu${n}-dates`] = '';
    });
    // Preserve every language in source order, without a preferred personal list.
    const seenLanguages = new Set();
    (rd.languages || []).forEach(l => {
      const name = String(l.name || '').trim().toLowerCase();
      if (!name || seenLanguages.has(name)) return;
      seenLanguages.add(name);
      const n = seenLanguages.size;
      if (l.name) p[`prof-lang${n}-name`] = l.name;
      if (l.overall) p[`prof-lang${n}-overall`] = l.overall;
      if (l.reading) p[`prof-lang${n}-reading`] = l.reading;
      if (l.writing) p[`prof-lang${n}-writing`] = l.writing;
      if (l.speaking) p[`prof-lang${n}-speaking`] = l.speaking;
    });
    return p;
  }

  // =============================================
  // APPLICATION TRACKER — log the job each time auto-fill runs.
  // =============================================
  async function recordApplication() {
    const url = location.href;
    const store = await new Promise(r => chrome.storage.local.get('applications', d => r(d || {})));
    const apps = store.applications || [];
    const title = extractJobTitle();
    const company = extractCompany();
    const existing = apps.find(a => a.url === url);
    if (existing) {
      existing.savedAt = Date.now();
      if (!existing.title && title) existing.title = title;
      if (!existing.company && company) existing.company = company;
    } else {
      apps.unshift({
        id: 'app_' + Date.now().toString(36),
        url, company, title,
        date: new Date().toISOString().slice(0, 10),
        status: 'Filled',
        savedAt: Date.now()
      });
    }
    await new Promise(r => chrome.storage.local.set({ applications: apps }, r));
  }
  function extractJobTitle() {
    const sels = [
      '[data-automation-id="jobPostingHeader"]', '[class*="job-title"]', '[class*="jobTitle"]',
      '[class*="posting-headline"]', '[class*="position-name"]', '[class*="job-name"]', 'h1'
    ];
    for (const s of sels) {
      const e = document.querySelector(s);
      const t = e && e.innerText && e.innerText.trim();
      if (t && t.length < 120) return t;
    }
    return (document.title || '').split(/[|\-–—·•]/)[0].trim().slice(0, 120);
  }
  function extractCompany() {
    const sels = ['[class*="company-name"]', '[class*="companyName"]', '[data-automation-id*="company" i]', '[class*="employer"]'];
    for (const s of sels) {
      const e = document.querySelector(s);
      const t = e && e.innerText && e.innerText.trim();
      if (t && t.length < 60 && !/follow|apply|share/i.test(t)) return t;
    }
    const cap = w => w ? w.charAt(0).toUpperCase() + w.slice(1) : w;
    const host = location.hostname;
    const path = location.pathname;
    let m;
    // company.wd3.myworkdayjobs.com
    if ((m = host.match(/^([a-z0-9-]+)\.wd\d+\.myworkdayjobs\.com$/i))) return cap(m[1]);
    // Greenhouse / Lever / Ashby / SmartRecruiters — company is the first path seg
    if (/greenhouse\.io|lever\.co|ashbyhq\.com|smartrecruiters\.com|teamtailor\.com/i.test(host)) {
      if ((m = path.match(/^\/([a-z0-9_-]+)/i))) return cap(m[1].replace(/[_-]+/g, ' '));
    }
    // Moka: app.mokahr.com/apply/<company>_com/...
    if ((m = path.match(/\/apply\/([a-z0-9_-]+?)(?:_com)?\//i))) return cap(m[1].replace(/[_-]+/g, ' '));
    const parts = host.replace(/^www\./, '').split('.');
    if (parts.length >= 2) return cap(['app', 'careers', 'jobs', 'apply', 'boards'].includes(parts[0]) ? parts[1] : parts[0]);
    return host;
  }

  function showToast(msg) {
    document.getElementById('job-maid-toast')?.remove();
    const t = document.createElement('div');
    t.id = 'job-maid-toast';
    t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(() => t.classList.add('show'), 10);
    setTimeout(() => { t.classList.remove('show'); setTimeout(() => t.remove(), 300); }, 3500);
  }
})();
