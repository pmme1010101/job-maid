// =============================================
// JOB MAID - Background Service Worker
// =============================================

if (typeof importScripts === 'function') importScripts('ai-models.js');

const DEFAULT_PROFILE = { _learned: {} };

// Clicking the toolbar icon opens the docked Side Panel (stays visible while
// you interact with the page — unlike a popup, which closes on blur).
try {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
} catch (_) { /* older Chrome without sidePanel */ }

// On install: seed defaults if absent
chrome.runtime.onInstalled.addListener(details => {
  if (details.reason === 'install' || details.reason === 'update') {
    chrome.storage.local.get('profile', data => {
      const merged = Object.assign({}, DEFAULT_PROFILE, data.profile || {});
      // Public builds never seed personal information.
      // Preserve _learned merging correctly
      merged._learned = Object.assign({}, DEFAULT_PROFILE._learned, (data.profile && data.profile._learned) || {});
      chrome.storage.local.set({ profile: merged });
    });
  }
});

// Message handlers
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || !message.type) return;

  if (message.type === 'GET_PROFILE') {
    chrome.storage.local.get('profile', data => {
      const profile = Object.assign({}, DEFAULT_PROFILE, data.profile || {});
      // Preserve the user's own profile without personal defaults.
      sendResponse(profile);
    });
    return true;
  }
  if (message.type === 'GET_SETTINGS') {
    chrome.storage.local.get('settings', data => sendResponse(data.settings || {}));
    return true;
  }
  if (message.type === 'MERGE_LEARNED') {
    chrome.storage.local.get('profile', data => {
      const profile = data.profile || {};
      profile._learned = Object.assign({}, profile._learned || {}, message.learned || {});
      chrome.storage.local.set({ profile }, () => sendResponse({ ok: true }));
    });
    return true;
  }
  if (message.type === 'AI_FILL_FIELDS') {
    handleAIFill(message.fields, message.profile)
      .then(result => sendResponse(result))
      .catch(err => sendResponse({ error: err.message }));
    return true;
  }
});

// =============================================
// AI fill — asks the user's configured AI provider to map fields → values.
// Returns a flat object: { fid: value, ... }. Unknown fields → omitted.
// =============================================
async function handleAIFill(fields, profile) {
  const store = await new Promise(r =>
    chrome.storage.local.get(['settings', 'tailoredResume', 'currentJD'], d => r(d || {})));
  const settings = store.settings || {};
  if (!settings.apikey) return {};
  if (!fields || !fields.length) return {};

  // Slim profile (drop heavy resume) for token efficiency
  const slim = Object.assign({}, profile);
  delete slim.prof_resume; delete slim['prof-resume'];
  delete slim._learned;

  // Task 4: if the user has tailored a resume for a role (Tailor tab → Export),
  // feed that tailored positioning + JD so open-ended questions ("why are you a
  // good fit", self-evaluation) answer from the tailored angle, not a generic
  // template. Absent → behave exactly as before (no error).
  const tailored = store.tailoredResume;
  // Prefer the JD the user set for THIS application (Auto-Fill tab) over the one
  // captured when the resume was tailored.
  const jd = ((store.currentJD || (tailored && tailored.jd) || '')).slice(0, 4000);
  let tailoredBlock = '';
  if (tailored && tailored.text) {
    tailoredBlock += `

LATEST TAILORED RESUME (use this positioning for open-ended / long-text fields
such as self-evaluation, cover-letter, or "why are you a good fit for this role"
questions — answer in the candidate's voice, grounded in the achievements below,
never fabricating):
${tailored.text}`;
  }
  if (jd) {
    tailoredBlock += `

TARGET JOB DESCRIPTION (the role being applied to — make open-ended answers
specifically address what THIS role asks for):
${jd}`;
  }

  const prompt = `You are helping autofill a job application form. Given a candidate profile and a list of unfilled form fields, return a JSON object mapping each field's "fid" to the BEST value that field should take, based on the profile.

Rules:
- Output JSON only (no markdown, no commentary). Top-level: an object.
- For "select" type fields WITH a non-empty options list, the value MUST be one of those options (exact text). If you can't confidently match, omit that field.
- For "select" fields with an EMPTY options list (custom dropdowns), still return your best concise value (e.g. "No" / "否", "Master" / "硕士") — the client matches it to the real option.
- Answer questionnaire / screening questions only from explicit user-provided answers. Never infer work authorization, age, criminal history, conflicts, relationships, willingness, consent or declarations. Omit unknown answers; silence is not "No".
- For text inputs, return a concise plain-text value.
- For open-ended / long-text fields (textarea kind, or labels like "self-evaluation / 自我评价 / why are you a good fit / 为什么适合 / cover letter"), write a tailored 2-4 sentence answer using the LATEST TAILORED RESUME positioning below when it is provided.
- Mirror the language of the field's label. If the label is in Chinese, return Chinese values when possible.
- Repeated language fields include an entry number. Use only the corresponding language in the candidate's profile or parsed CV. Never impose a default language list or proficiency.
- If a field clearly does not apply to this profile (e.g. a country sponsorship the candidate doesn't need), omit it.
- Never invent data not supported by the profile or tailored resume.

CANDIDATE PROFILE (JSON):
${JSON.stringify(slim, null, 2)}${tailoredBlock}

UNFILLED FIELDS (JSON array):
${JSON.stringify(fields, null, 2)}

Return ONLY the JSON object mapping fid → value. Example:
{"jm_abc123": "Master's", "jm_def456": "上海市"}`;

  let raw;
  try {
    raw = await callAI(prompt, settings);
  } catch (err) {
    return { error: 'AI call failed: ' + err.message };
  }
  return parseAIJson(raw);
}

function parseAIJson(text) {
  if (!text) return {};
  // Strip ```json fences if present
  const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  try { return JSON.parse(cleaned); } catch (_) { /* fall through */ }
  // Try to extract first {...} block
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (match) {
    try { return JSON.parse(match[0]); } catch (_) { /* */ }
  }
  return {};
}

async function callAI(prompt, settings) {
  const provider = settings.provider || 'gemini';
  const apikey = settings.apikey;
  if (!apikey) throw new Error('No API key configured');
  // Blank model → newest stable model this key can use (see ai-models.js).
  if (provider === 'claude') {
    return await JobMaidModels.run('claude', settings, 'haiku', model => callClaude(prompt, apikey, model));
  }
  return await JobMaidModels.run('gemini', settings, '', model => callGemini(prompt, apikey, model));
}
async function callGemini(prompt, apikey, model) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apikey}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.2, maxOutputTokens: 2048 }
    })
  });
  if (!res.ok) {
    const e = await res.json().catch(() => ({}));
    throw new Error(e.error?.message || `Gemini ${res.status}`);
  }
  const data = await res.json();
  return data.candidates?.[0]?.content?.parts?.[0]?.text || '';
}
async function callClaude(prompt, apikey, model) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apikey,
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true'
    },
    body: JSON.stringify({
      model,
      max_tokens: 2048,
      messages: [{ role: 'user', content: prompt }]
    })
  });
  if (!res.ok) {
    const e = await res.json().catch(() => ({}));
    const type = e.error?.type ? `${e.error.type}: ` : '';
    throw new Error(type + (e.error?.message || e.message || `Claude ${res.status}`) + ` (${res.status})`);
  }
  const data = await res.json();
  return (data.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
}
