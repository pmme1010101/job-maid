// Turns resume text (and, when available, AI-parsed resume data) into
// suggested Profile values. Runs locally; no API key or network needed.
// Suggestions only fill Profile fields that are still empty, so anything the
// user typed by hand is never overwritten.
(function (root) {
  const clean = s => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();

  const HEADING = /^(resume|curriculum vitae|cv|简历|个人简历|profile|summary|contact|education|experience|work experience|skills)$/i;
  const SCHOOL = /\b(university|college|institute|school|academy|polytechnic|business school)\b|大学|学院|学校/i;
  const DEGREE = /\b(ph\.?\s?d|doctor(?:ate)?|mba|m\.?\s?sc|m\.?\s?a\b|m\.?\s?eng|master(?:'s)?|b\.?\s?sc|b\.?\s?a\b|b\.?\s?eng|bachelor(?:'s)?|associate(?:'s)? degree|diploma)\b|博士|硕士|研究生|学士|本科|大专|专科/i;
  const YEAR = /\b(19[5-9]\d|20[0-4]\d)\b/g;

  function findEmail(text) {
    const m = text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
    return m ? m[0] : '';
  }

  function findLinkedIn(text) {
    const m = text.match(/(?:https?:\/\/)?(?:[a-z]{2,3}\.)?linkedin\.com\/in\/[A-Za-z0-9_%-]+\/?/i);
    return m ? m[0].replace(/\/$/, '') : '';
  }

  function findPortfolio(lines) {
    // Only look in the header area, where personal links usually live.
    const head = lines.slice(0, 12).join(' ').replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, ' ');
    const re = /(?:https?:\/\/)?(?:www\.)?(?:github\.com\/[A-Za-z0-9_-]+|[a-z0-9-]+\.(?:github\.io|me|dev|io|com|cn|net)(?:\/[^\s|,;]*)?)/gi;
    for (const m of head.matchAll(re)) {
      if (!/linkedin\.com/i.test(m[0])) return m[0];
    }
    return '';
  }

  function findPhone(text) {
    const candidates = text.match(/(?:\+\s?\d{1,3}[\s.-]?)?(?:\(\d{1,4}\)[\s.-]?)?\d[\d\s.-]{6,16}\d/g) || [];
    for (const raw of candidates) {
      const digits = raw.replace(/\D/g, '');
      if (digits.length < 8 || digits.length > 15) continue;
      // Skip things that look like date ranges such as 2019 - 2021.
      if (/^(19|20)\d{2}\s*[-–]\s*(19|20)\d{2}$/.test(raw.trim())) continue;
      const cc = raw.trim().match(/^\+\s?(\d{1,3})/);
      if (cc) {
        const local = raw.trim().slice(cc[0].length).replace(/^[\s.-]+/, '').trim();
        return { code: '+' + cc[1], number: local };
      }
      if (/^1[3-9]\d{9}$/.test(digits)) return { code: '+86', number: digits };
      return { code: '', number: raw.trim() };
    }
    return null;
  }

  function findName(lines) {
    for (const raw of lines.slice(0, 6)) {
      // Header lines often read "Jane Doe | email | phone"; take the first part.
      const line = clean(raw.split(/[|•·,]/)[0]);
      if (!line || HEADING.test(line) || /[@\d:/]/.test(line)) continue;
      if (/^[\u4e00-\u9fff]{2,4}$/.test(line)) {
        return { first: line.slice(1), last: line.slice(0, 1) };
      }
      const words = line.split(' ');
      if (words.length >= 2 && words.length <= 4 && words.every(w => /^[A-Za-z][A-Za-z'.-]*$/.test(w))) {
        const fix = w => (w === w.toUpperCase() && w.length > 1) ? w[0] + w.slice(1).toLowerCase() : w;
        const parts = words.map(fix);
        return { first: parts.slice(0, -1).join(' '), last: parts[parts.length - 1] };
      }
    }
    return null;
  }

  function stripDates(s) {
    return clean(String(s)
      .replace(/\b(jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|may|june?|july?|aug(ust)?|sept?(ember)?|oct(ober)?|nov(ember)?|dec(ember)?)\b\.?\s*(?=(19|20)\d{2}|$)/gi, '')
      .replace(/(19|20)\d{2}([./-]\d{1,2})?/g, '')
      .replace(/\b(present|current|now)\b|至今/gi, '')
      .replace(/\s*(?:[-–—~]+|\bto\b)\s*$/i, '')
      .replace(/[,|·•]\s*$/, ''));
  }

  function splitDegree(segment) {
    const seg = stripDates(segment);
    const m = seg.match(DEGREE);
    if (!m) return { degree: '', major: '' };
    const from = seg.slice(m.index);
    // "Bachelor of Commerce in Marketing" -> degree + major after "in".
    // "Master's, Business Analytics" -> degree before the comma, major after.
    const commaSplit = from.match(/^(.*?)\s*[,，:]\s*(.+)$/);
    if (commaSplit && DEGREE.test(commaSplit[1])) return { degree: clean(commaSplit[1]), major: clean(commaSplit[2]) };
    const inSplit = from.match(/^(.*?)\s+in\s+(.+)$/i);
    if (inSplit) return { degree: clean(inSplit[1]), major: clean(inSplit[2]) };
    // "M.Sc. Data Science" / "本科 新闻学" -> short degree token + the rest.
    if (/[.]|^[A-Z]{2,4}\b|[一-鿿]/.test(m[0])) {
      return { degree: clean(m[0]).replace(/\.$/, ''), major: clean(seg.slice(m.index + m[0].length).replace(/^[.\s,:-]+/, '')) };
    }
    return { degree: clean(from), major: '' };
  }

  function findEducation(lines) {
    const out = [];
    for (let i = 0; i < lines.length && out.length < 2; i++) {
      const line = clean(lines[i]);
      if (!SCHOOL.test(line) || line.length > 140) continue;
      // Look only at this line and the next one, unless that line is another school.
      const nextLine = clean(lines[i + 1]);
      const block = [line];
      if (nextLine && !SCHOOL.test(nextLine)) block.push(nextLine);
      const pieces = line.split(/\s*[|,，·•]\s*|\s{2,}|\s[-–—]\s/).map(clean).filter(Boolean);
      let schoolPiece = pieces.find(p => SCHOOL.test(p)) || line;
      let school;
      const zh = schoolPiece.match(/[一-鿿]{2,20}?(?:大学|学院|学校)/);
      if (zh) school = zh[0];
      else school = stripDates(schoolPiece.replace(DEGREE, ' '));
      if (!school || out.some(e => e.school === school)) continue;
      // Degree + major: same line first (without the school name), then the next line.
      let deg = { degree: '', major: '' };
      const sameLine = pieces.filter(p => p !== schoolPiece).concat(zh ? [schoolPiece.slice(schoolPiece.indexOf(zh[0]) + zh[0].length)] : []);
      for (const cand of sameLine.concat(block.slice(1))) {
        if (DEGREE.test(cand)) { deg = splitDegree(cand); break; }
      }
      if (zh && deg.major) deg.major = deg.major.split(' ').pop();
      const years = block.join(' ').match(YEAR) || [];
      const dates = years.length >= 2 ? `${years[0]} - ${years[years.length - 1]}` : (years[0] || '');
      out.push({ school, degree: deg.degree, major: deg.major, dates, endYear: years.length ? years[years.length - 1] : '' });
    }
    return out;
  }

  // Basic information read straight from the resume text.
  function extractBasics(text) {
    const s = {};
    const src = String(text || '');
    const lines = src.split('\n').map(clean).filter(Boolean);
    const name = findName(lines);
    if (name) { s['prof-firstname'] = name.first; s['prof-lastname'] = name.last; }
    const email = findEmail(src);
    if (email) s['prof-email'] = email;
    const phone = findPhone(src.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, ' '));
    if (phone) {
      s['prof-phone'] = phone.number;
      if (phone.code) s['prof-country-code'] = phone.code;
    }
    const linkedin = findLinkedIn(src);
    if (linkedin) s['prof-linkedin'] = linkedin;
    const portfolio = findPortfolio(lines);
    if (portfolio) s['prof-portfolio'] = portfolio;
    findEducation(lines).forEach((e, i) => {
      const n = i + 1;
      s[`prof-edu${n}-school`] = e.school;
      if (e.degree) s[`prof-edu${n}-degree`] = e.degree;
      if (e.major) s[`prof-edu${n}-major`] = e.major;
      if (e.dates) s[`prof-edu${n}-dates`] = e.dates;
      if (n === 1 && e.endYear) s['prof-graduation-year'] = e.endYear;
    });
    if (src.trim()) s['prof-resume'] = src.trim();
    return s;
  }

  // Map AI-parsed resume data (jobs / education / languages) to Profile fields.
  function fromParsed(parsed) {
    const s = {};
    if (!parsed) return s;
    const isCurrent = to => /present|current|now|至今/i.test(String(to || ''));
    (parsed.jobs || []).slice(0, 4).forEach((j, i) => {
      const n = i + 1;
      if (j.company) s[`prof-job${n}-company`] = clean(j.company);
      if (j.title) s[`prof-job${n}-title`] = clean(j.title);
      if (j.from) s[`prof-job${n}-start`] = clean(j.from);
      if (j.to) s[`prof-job${n}-end`] = isCurrent(j.to) ? 'Present' : clean(j.to);
      if (j.location) s[`prof-job${n}-location`] = clean(j.location);
      const bullets = (Array.isArray(j.description) ? j.description : String(j.description || '').split(/\n+/))
        .map(b => clean(b).replace(/^[-*•]\s*/, '')).filter(Boolean);
      if (bullets.length) s[`prof-job${n}-description`] = bullets.map(b => `• ${b}`).join('\n');
    });
    const jobs = parsed.jobs || [];
    if (jobs.length) {
      s['prof-has-experience'] = 'Yes';
      if (isCurrent(jobs[0].to)) {
        if (jobs[0].company) s['prof-current-company'] = clean(jobs[0].company);
        if (jobs[0].title) s['prof-current-title'] = clean(jobs[0].title);
      }
    }
    (parsed.education || []).slice(0, 2).forEach((e, i) => {
      const n = i + 1;
      if (e.school) s[`prof-edu${n}-school`] = clean(e.school);
      if (e.degree) s[`prof-edu${n}-degree`] = clean(e.degree);
      if (e.major) s[`prof-edu${n}-major`] = clean(e.major);
      const dates = [e.from, e.to].map(clean).filter(Boolean).join(' - ');
      if (dates) s[`prof-edu${n}-dates`] = dates;
    });
    const langs = (parsed.languages || []).filter(l => l && clean(l.name));
    if (langs.length) {
      s['prof-languages'] = langs.map(l => clean(l.overall) ? `${clean(l.name)} (${clean(l.overall)})` : clean(l.name)).join(', ');
    }
    return s;
  }

  // Fill only the Profile fields that are still empty.
  function mergeIntoEmpty(profile, suggestions) {
    const next = Object.assign({}, profile || {});
    const filled = [];
    for (const [key, value] of Object.entries(suggestions || {})) {
      if (!clean(value)) continue;
      if (clean(next[key])) continue;
      next[key] = value;
      filled.push(key);
    }
    return { profile: next, filled };
  }

  root.JobMaidResumeProfile = { extractBasics, fromParsed, mergeIntoEmpty };
})(typeof globalThis !== 'undefined' ? globalThis : this);
