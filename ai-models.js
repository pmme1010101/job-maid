// Picks the AI model automatically when the user leaves Settings → Model blank.
// Model names change often, so instead of hard-coding one we ask the provider
// which models this key can use and take the newest stable one. The choice is
// cached for a few days and refreshed if the provider says it no longer exists.
(function (root) {
  const CACHE_KEY = 'autoModels';
  const TTL_MS = 3 * 24 * 60 * 60 * 1000;
  // Used only if the model list can't be fetched.
  const FALLBACK = {
    gemini: 'gemini-flash-latest',
    'claude:sonnet': 'claude-sonnet-4-6',
    'claude:haiku': 'claude-haiku-4-5'
  };

  const versionOf = id => {
    const m = String(id).match(/(\d+(?:\.\d+)?)/);
    return m ? parseFloat(m[1]) : 0;
  };

  // Newest stable "gemini-<version>-flash" (no preview / lite / experimental).
  function pickGemini(models) {
    const ids = (models || [])
      .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map(m => String(m.name || '').replace(/^models\//, ''))
      .filter(id => /^gemini-\d+(?:\.\d+)?-flash$/.test(id));
    ids.sort((a, b) => versionOf(b) - versionOf(a));
    return ids[0] || '';
  }

  // Newest Claude model of the given family (sonnet / haiku).
  function pickClaude(models, family) {
    const list = (models || []).filter(m => String(m.id || '').includes(family));
    list.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
    return list[0] ? list[0].id : '';
  }

  function storage() {
    try { return root.chrome && root.chrome.storage && root.chrome.storage.local; } catch (_) { return null; }
  }
  function readCache() {
    const s = storage();
    if (!s) return Promise.resolve({});
    return new Promise(r => s.get(CACHE_KEY, d => r((d && d[CACHE_KEY]) || {})));
  }
  async function writeCache(slot, model) {
    const s = storage();
    if (!s) return;
    const cache = await readCache();
    cache[slot] = { model, at: Date.now() };
    await new Promise(r => s.set({ [CACHE_KEY]: cache }, r));
  }

  async function listModels(provider, apikey) {
    if (provider === 'gemini') {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&key=${encodeURIComponent(apikey)}`);
      if (!res.ok) throw new Error(`list ${res.status}`);
      return (await res.json()).models || [];
    }
    const res = await fetch('https://api.anthropic.com/v1/models?limit=100', {
      headers: {
        'x-api-key': apikey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true'
      }
    });
    if (!res.ok) throw new Error(`list ${res.status}`);
    return (await res.json()).data || [];
  }

  async function resolve(provider, apikey, family, fresh) {
    const slot = provider === 'gemini' ? 'gemini' : `claude:${family || 'sonnet'}`;
    if (!fresh) {
      const hit = (await readCache())[slot];
      if (hit && hit.model && Date.now() - hit.at < TTL_MS) return hit.model;
    }
    let model = '';
    try {
      const models = await listModels(provider, apikey);
      model = provider === 'gemini' ? pickGemini(models) : pickClaude(models, family || 'sonnet');
    } catch (_) { /* fall back below */ }
    if (!model) return FALLBACK[slot];
    await writeCache(slot, model);
    return model;
  }

  const isMissingModel = err =>
    /not[ _]found|is not supported|does not exist|no longer available|deprecated|retired|unknown model|invalid model/i
      .test(String((err && err.message) || err));

  // Runs call(model). With Settings → Model blank, uses the newest model and
  // re-checks once if the provider says that model is gone.
  async function run(provider, settings, family, call) {
    const typed = String((settings && settings.model) || '').trim();
    if (typed) {
      try { return await call(typed); }
      catch (err) {
        if (isMissingModel(err)) {
          throw new Error(`Model "${typed}" isn't available. Clear the Model box in Settings to use the newest model automatically.`);
        }
        throw err;
      }
    }
    const model = await resolve(provider, settings.apikey, family, false);
    try { return await call(model); }
    catch (err) {
      if (!isMissingModel(err)) throw err;
      const newer = await resolve(provider, settings.apikey, family, true);
      if (newer === model) throw err;
      return await call(newer);
    }
  }

  root.JobMaidModels = { pickGemini, pickClaude, resolve, run, isMissingModel, FALLBACK };
})(typeof globalThis !== 'undefined' ? globalThis : this);
