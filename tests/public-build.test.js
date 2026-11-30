const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');
const background = read('background.js');
const popup = read('popup.js');
const content = read('content.js');
function section(source, from, to) {
  const begin = source.indexOf(from), end = source.indexOf(to, begin);
  assert.ok(begin >= 0 && end > begin);
  return source.slice(begin, end);
}

test('public install seeds no identity or history and preserves user updates', () => {
  let installed, messageHandler;
  const store = {};
  const context = {chrome: {
    sidePanel: {setPanelBehavior: () => Promise.resolve()},
    runtime: {onInstalled: {addListener: f => installed = f}, onMessage: {addListener: f => messageHandler = f}},
    storage: {local: {
      get: (key, cb) => cb({[key]: store[key]}),
      set: data => Object.assign(store, data)
    }}
  }};
  vm.runInNewContext(background, context);
  installed({reason: 'install'});
  assert.deepEqual(JSON.parse(JSON.stringify(store.profile)), {_learned: {}});
  store.profile['prof-firstname'] = 'Test Candidate';
  installed({reason: 'update'});
  let returned;
  messageHandler({type: 'GET_PROFILE'}, {}, p => returned = p);
  assert.equal(returned['prof-firstname'], 'Test Candidate');
  assert.equal(returned['prof-portfolio'], undefined);
});

test('every personal select starts blank; no checked profile defaults', () => {
  const html = read('popup.html');
  const selects = [...html.matchAll(/<select id="prof-[^"]+">([\s\S]*?)<\/select>/g)];
  assert.ok(selects.length > 10);
  for (const [, body] of selects) assert.match(body.trim(), /^<option value="">/);
  assert.doesNotMatch(html, /<input[^>]*\bchecked\b/);
});

test('without a key structured parsing performs no AI request', async () => {
  let calls = 0;
  const ctx = vm.createContext({getSettings: async () => ({}), callAI: async () => {calls++; throw Error('network forbidden');}});
  vm.runInContext(section(popup, 'async function parseResumeToData(text) {', 'function extractExperienceBulletsFromSource'), ctx);
  assert.equal(await ctx.parseResumeToData('Example CV text'), null);
  assert.equal(calls, 0);
});

test('without a key background AI fill performs no network request', async () => {
  let calls = 0;
  const ctx = vm.createContext({chrome: {storage: {local: {get: (_, cb) => cb({settings: {}})}}}, fetch: () => {calls++; throw Error('network forbidden');}});
  vm.runInContext(section(background, 'async function handleAIFill(', 'function parseAIJson('), ctx);
  assert.deepEqual(JSON.parse(JSON.stringify(await ctx.handleAIFill([{fid:'test'}], {}))), {});
  assert.equal(calls, 0);
});

test('unknown legal declarations are not assumed or auto-consented', () => {
  const ctx = vm.createContext({});
  vm.runInContext(section(content, '  function matchLegalDisclosure(', '  function labelKey(') + section(content, '  function answerYesNoQuestion(', '  // =============================================\n  // REVIEW PANEL'), ctx);
  for (const label of ['i agree', 'criminal history', 'eligible to work', 'over 18', 'willing to travel', 'do you accept']) {
    assert.equal(ctx.matchLegalDisclosure(label), null);
    assert.equal(ctx.answerYesNoQuestion(label, {}), null);
  }
  assert.equal(ctx.answerYesNoQuestion('visa sponsor', {'prof-sponsorship':'Yes'}), 'Yes');
});

test('parsed languages preserve arbitrary source order and clear old history', () => {
  const ctx = vm.createContext({yearMonthParts: () => null});
  vm.runInContext(section(content, '  function applyResumeData(', '  // =============================================\n  // APPLICATION TRACKER'), ctx);
  const p = ctx.applyResumeData({'prof-job4-company':'Old employer','prof-lang1-name':'Old language','prof-email':'candidate@example.com'}, {
    jobs:[], education:[], languages:[{name:'German',overall:'Basic'},{name:'Spanish',overall:'Fluent'}]
  });
  assert.equal(p['prof-job4-company'], undefined);
  assert.equal(p['prof-lang1-name'], 'German');
  assert.equal(p['prof-lang2-name'], 'Spanish');
  assert.equal(p['prof-email'], 'candidate@example.com');
});

test('public build has no resume-tailoring tab or handlers', () => {
  const html = read('popup.html');
  assert.doesNotMatch(html, /data-tab="tailor"|id="tab-tailor"|value="tailor"/);
  assert.doesNotMatch(popup, /buildTailorPrompt|saveTailorState|getElementById\('tailored-resume'\)/);
});

test('resume text fills basic Profile info locally, without an API key', () => {
  const ctx = vm.createContext({});
  vm.runInContext(read('resume-profile.js'), ctx);
  const R = ctx.JobMaidResumeProfile;
  const en = R.extractBasics(`JANE DOE
Toronto | jane.doe@example.com | +1 416-555-0199 | linkedin.com/in/janedoe
EDUCATION
University of Toronto | Sep 2014 - Jun 2018
Bachelor of Commerce in Marketing`);
  assert.equal(en['prof-firstname'], 'Jane');
  assert.equal(en['prof-lastname'], 'Doe');
  assert.equal(en['prof-email'], 'jane.doe@example.com');
  assert.equal(en['prof-country-code'], '+1');
  assert.equal(en['prof-linkedin'], 'linkedin.com/in/janedoe');
  assert.equal(en['prof-edu1-school'], 'University of Toronto');
  assert.equal(en['prof-edu1-degree'], 'Bachelor of Commerce');
  assert.equal(en['prof-edu1-major'], 'Marketing');
  assert.equal(en['prof-graduation-year'], '2018');
  const zh = R.extractBasics(`张小明
电话：138 1234 5678 邮箱：xm.zhang@example.cn
2015.09 - 2019.06 复旦大学 新闻学院 本科 新闻学`);
  assert.equal(zh['prof-lastname'], '张');
  assert.equal(zh['prof-phone'], '13812345678');
  assert.equal(zh['prof-country-code'], '+86');
  assert.equal(zh['prof-edu1-school'], '复旦大学');
  assert.equal(zh['prof-edu1-degree'], '本科');
});

test('resume suggestions never overwrite existing Profile values', () => {
  const ctx = vm.createContext({});
  vm.runInContext(read('resume-profile.js'), ctx);
  const { profile, filled } = ctx.JobMaidResumeProfile.mergeIntoEmpty(
    {'prof-email': 'typed@example.com', 'prof-firstname': ''},
    {'prof-email': 'resume@example.com', 'prof-firstname': 'Jane'});
  assert.equal(profile['prof-email'], 'typed@example.com');
  assert.equal(profile['prof-firstname'], 'Jane');
  assert.deepEqual([...filled], ['prof-firstname']);
});

test('manifest resources and popup scripts are present; no preloaded profile', () => {
  const m = JSON.parse(read('manifest.json'));
  assert.match(m.name, /Public/);
  assert.equal(m.version, '1.0.0');
  assert.equal(m.key, undefined);
  const files = [m.background.service_worker, m.side_panel.default_path, ...Object.values(m.icons), ...m.content_scripts.flatMap(x=>[...x.js,...x.css]), ...m.web_accessible_resources.flatMap(x=>x.resources), ...[...read('popup.html').matchAll(/(?:src|href)="([^"#]+\.(?:js|mjs|css))"/g)].map(x=>x[1])];
  for (const file of files) assert.ok(fs.existsSync(path.join(root, file)), file);
  for (const name of ['preload-profile.js','research','tmp','output']) assert.equal(fs.existsSync(path.join(root,name)), false);
});

test('blank model setting picks the newest stable Gemini / Claude model', async () => {
  const lists = {
    gemini: { models: [
      { name: 'models/gemini-2.0-flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-9.0-flash-preview', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.5-flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.5-flash-lite', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] }
    ] },
    claude: { data: [
      { id: 'claude-haiku-4-5', created_at: '2025-10-01T00:00:00Z' },
      { id: 'claude-sonnet-4-6', created_at: '2026-02-01T00:00:00Z' },
      { id: 'claude-sonnet-5-5', created_at: '2026-09-01T00:00:00Z' }
    ] }
  };
  const fetch = async url => ({ ok: true, json: async () => /googleapis/.test(url) ? lists.gemini : lists.claude });
  const ctx = vm.createContext({ fetch });
  vm.runInContext(read('ai-models.js'), ctx);
  const M = ctx.JobMaidModels;
  const used = [];
  await M.run('gemini', { apikey: 'k', model: '' }, '', async m => { used.push(m); return 'ok'; });
  await M.run('claude', { apikey: 'k', model: '' }, 'sonnet', async m => { used.push(m); return 'ok'; });
  await M.run('claude', { apikey: 'k', model: '' }, 'haiku', async m => { used.push(m); return 'ok'; });
  await M.run('gemini', { apikey: 'k', model: 'my-model' }, '', async m => { used.push(m); return 'ok'; });
  assert.deepEqual(used, ['gemini-3.5-flash', 'claude-sonnet-5-5', 'claude-haiku-4-5', 'my-model']);
  await assert.rejects(
    M.run('gemini', { apikey: 'k', model: 'old-model' }, '', async () => { throw new Error('models/old-model is not found'); }),
    /Clear the Model box/);
  const offline = vm.createContext({ fetch: async () => { throw new Error('offline'); } });
  vm.runInContext(read('ai-models.js'), offline);
  assert.equal(await offline.JobMaidModels.resolve('gemini', 'k', '', true), 'gemini-flash-latest');
});

test('a busy Gemini model falls back to the next one, and busy is not a bad key', async () => {
  const fetch = async () => ({ ok: true, json: async () => ({ models: [
    { name: 'models/gemini-3.5-flash', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] }
  ] }) });
  const ctx = vm.createContext({ fetch });
  vm.runInContext(read('ai-models.js'), ctx);
  const M = ctx.JobMaidModels;
  const tried = [];
  const out = await M.run('gemini', { apikey: 'k', model: '' }, '', async m => {
    tried.push(m);
    if (m === 'gemini-3.5-flash') throw new Error('Gemini is temporarily busy after 3 attempts.');
    return 'OK';
  });
  assert.equal(out, 'OK');
  assert.deepEqual(tried, ['gemini-3.5-flash', 'gemini-2.5-flash']);
  assert.equal(M.isBusy(new Error('Gemini is temporarily busy after 3 attempts.')), true);
  assert.equal(M.isBadKey(new Error('Gemini is temporarily busy after 3 attempts.')), false);
  assert.equal(M.isBadKey(new Error('API key not valid. Please pass a valid API key.')), true);
  await assert.rejects(M.run('gemini', { apikey: 'k', model: '' }, '', async () => { throw new Error('API key not valid'); }), /API key not valid/);
});

test('Anthropic error types are recognised (retired model, busy, bad key)', () => {
  const ctx = vm.createContext({});
  vm.runInContext(read('ai-models.js'), ctx);
  const M = ctx.JobMaidModels;
  assert.equal(M.isMissingModel(new Error('not_found_error: model: claude-old (404)')), true);
  assert.equal(M.isBusy(new Error('overloaded_error: Overloaded (529)')), true);
  assert.equal(M.isBusy(new Error('rate_limit_error: Number of requests has exceeded your rate limit (429)')), true);
  assert.equal(M.isBadKey(new Error('authentication_error: invalid x-api-key (401)')), true);
  assert.equal(M.isBadKey(new Error('overloaded_error: Overloaded (529)')), false);
});
