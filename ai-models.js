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

  // Stable "gemini-<version>-flash" models, newest first (no preview / lite / experimental).
  function rankGemini(models) {
    const ids = (models || [])
      .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map(m => String(m.name || '').replace(/^models\//, ''))
      .filter(id => /^gemini-\d+(?:\.\d+)?-flash$/.test(id));
    ids.sort((a, b) => versionOf(b) - versionOf(a));
    return ids;
  }
  const pickGemini = models => rankGemini(models)[0] || '';

  // Claude models of the given family (sonnet / haiku), newest first.
  function rankClaude(models, family) {
    const list = (models || []).filter(m => String(m.id || '').includes(family));
    list.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
    return list.map(m => m.id);
  }
  const pickClaude = (models, family) => rankClaude(models, family)[0] || '';

  function storage() {
    try { return root.chrome && root.chrome.storage && root.chrome.storage.local; } catch (_) { return null; }
  }
  function readCache() {
    const s = storage();
    if (!s) return Promise.resolve({});
    return new Promise(r => s.get(CACHE_KEY, d => r((d && d[CACHE_KEY]) || {})));
  }
  async function writeCache(slot, list) {
    const s = storage();
    if (!s) return;
    const cache = await readCache();
    cache[slot] = { model: list[0], list, at: Date.now() };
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

  // Usable models, best first. The last entry is always a safe fallback.
  async function candidates(provider, apikey, family, fresh) {
    const slot = provider === 'gemini' ? 'gemini' : `claude:${family || 'sonnet'}`;
    if (!fresh) {
      const hit = (await readCache())[slot];
      if (hit && Array.isArray(hit.list) && hit.list.length && Date.now() - hit.at < TTL_MS) return hit.list;
    }
    let list = [];
    try {
      const models = await listModels(provider, apikey);
      list = provider === 'gemini' ? rankGemini(models) : rankClaude(models, family || 'sonnet');
    } catch (_) { /* fall back below */ }
    list = list.slice(0, 3);
    if (!list.includes(FALLBACK[slot])) list.push(FALLBACK[slot]);
    if (list.length > 1) await writeCache(slot, list);
    return list;
  }

  async function resolve(provider, apikey, family, fresh) {
    return (await candidates(provider, apikey, family, fresh))[0];
  }

  const errText = err => String((err && err.message) || err);
  const isMissingModel = err =>
    /not[ _]found|is not supported|does not exist|no longer available|deprecated|retired|unknown model|invalid model/i
      .test(errText(err));
  // Busy servers or a used-up free quota: another model often still works.
  const isBusy = err =>
    /temporarily busy|overload|high demand|unavailable|try again later|quota|rate.?limit|resource.?exhausted|\b(429|503|529)\b/i
      .test(errText(err));
  // The key itself was rejected.
  const isBadKey = err =>
    /api key not valid|api_key_invalid|invalid.{0,10}(api.?key|x-api-key)|authentication|unauthori[sz]ed|permission denied|\b(401|403)\b/i
      .test(errText(err));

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
    let list = await candidates(provider, settings.apikey, family, false);
    let refreshed = false;
    let lastErr;
    for (let i = 0; i < list.length; i++) {
      try { return await call(list[i]); }
      catch (err) {
        lastErr = err;
        if (isMissingModel(err) && !refreshed) {
          // Model list is out of date: fetch it again and start over.
          refreshed = true;
          const fresh = await candidates(provider, settings.apikey, family, true);
          if (fresh.join() !== list.join()) { list = fresh; i = -1; continue; }
        }
        if (isMissingModel(err) || isBusy(err)) continue; // try the next model
        throw err;
      }
    }
    throw lastErr;
  }

  root.JobMaidModels = { pickGemini, pickClaude, candidates, resolve, run, isMissingModel, isBusy, isBadKey, FALLBACK };
})(typeof globalThis !== 'undefined' ? globalThis : this);
