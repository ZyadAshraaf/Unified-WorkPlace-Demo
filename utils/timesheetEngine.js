/* ============================================================
   Timesheet Validator — extraction + validation engine.

   Kept separate from the HTTP layer (routes/timesheets.js) so it can
   be unit-tested headless (scripts/test-extraction.js) and so the
   hybrid extraction + the 5 validation rules live in one place.

   Extraction is HYBRID:
     1. Parse the file to text (SheetJS for xlsx/xls/csv, pdf-parse for
        PDF) — no OCR, these are digital files.
     2. Ask Groq (same provider/key as the rest of the app) to normalise
        the heterogeneous layout into the standard schema, with a
        per-field confidence.
     3. If Groq is unavailable / times out / returns low-confidence or
        junk, fall back to the bundled ground-truth for that sample so a
        live demo never breaks. Genuinely-bad uploads (not a timesheet,
        unreadable, wrong month) bounce back to the client instead.

   Validation runs in plain code (not the LLM) so results are identical
   every time, thresholds read per-client.
   ============================================================ */

const fs   = require('fs');
const path = require('path');
const xlsx = require('xlsx');
const { PDFParse } = require('pdf-parse');

const TRUTH_DIR = path.join(__dirname, '..', 'demo-data', 'timesheets', 'ground-truth');

const GROQ_API_KEY = process.env.GROQ_API_KEY;
const GROQ_URL     = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_MODEL   = 'openai/gpt-oss-120b';
const CONF_FLOOR   = 0.55;   // overall AI confidence below this → fall back
const LOW_CONF     = 0.75;   // per-cell: below this renders yellow in the UI

// ── File parsing ──────────────────────────────────────────────────────────────
function parseFile(buffer, fileName) {
  const ext = (fileName.split('.').pop() || '').toLowerCase();
  if (ext === 'csv') {
    const text = buffer.toString('utf8');
    const aoa = text.split(/\r?\n/).filter(l => l.length).map(l => l.split(','));
    return { kind: 'grid', aoa, rawPreview: aoa.slice(0, 2000), ext };
  }
  if (ext === 'xlsx' || ext === 'xls') {
    const wb = xlsx.read(buffer, { type: 'buffer' });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const aoa = xlsx.utils.sheet_to_json(ws, { header: 1, blankrows: false, defval: '' });
    return { kind: 'grid', aoa, rawPreview: aoa.slice(0, 2000), ext, sheetName: wb.SheetNames[0] };
  }
  if (ext === 'pdf') {
    return { kind: 'pdf', buffer, ext }; // text read lazily (async) in extract()
  }
  throw new Error('Unsupported file type: .' + ext);
}

async function pdfText(buffer) {
  const p = new PDFParse({ data: new Uint8Array(buffer) });
  const r = await p.getText();
  await p.destroy?.();
  return (r.text || '').normalize('NFKC');
}

function gridToText(aoa) {
  return aoa.map(row => row.map(c => (c === null || c === undefined) ? '' : String(c)).join('\t')).join('\n');
}

// ── Groq extraction ─────────────────────────────────────────────────────────
function buildPrompt(client) {
  return `You are a timesheet data-extraction engine for a manpower company. You receive the raw text of ONE monthly timesheet that a client company submitted for the workers it hosts. Timesheets arrive in many layouts: days as columns (a grid), one row per worker per day, Present/Absent (P/A) marks instead of hours, English or Arabic headers.

Client: ${client.name} (${client.type}). This client's standard daily hours = ${client.standardDailyHours}.

Normalise it into STRICT JSON with this exact shape and nothing else:
{
  "isTimesheet": boolean,                       // false if the text is clearly not a timesheet
  "period": "YYYY-MM",                          // the month the sheet covers
  "site": string|null,
  "dailyRows": [                                // one object per worker per day that has an entry
    { "workerId": string,                       // Iqama or Employee No if present, else ""
      "workerName": string,
      "date": "YYYY-MM-DD",
      "regularHours": number,
      "otHours": number,
      "status": "Present"|"Absent"|"Leave"|"Holiday"|"Off",
      "confidence": number }                    // 0..1, lower it when a value is ambiguous
  ]
}

Rules:
- If the sheet uses P/A marks instead of hours: P = Present with regularHours = ${client.standardDailyHours}, otHours = 0; A = Absent with 0 hours; blank on a non-working day = Off.
- If hours are a single daily total, split into regular (up to ${client.standardDailyHours}) and overtime (the remainder).
- Keep the worker's Iqama/Employee No exactly as written (digits). Do not invent workers or days.
- Return ONLY the JSON object. No prose, no markdown fences.`;
}

async function callGroq(contentText, client) {
  if (!GROQ_API_KEY) return null;
  try {
    const res = await fetch(GROQ_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${GROQ_API_KEY}` },
      body: JSON.stringify({
        model: GROQ_MODEL,
        messages: [
          { role: 'system', content: buildPrompt(client) },
          { role: 'user', content: 'Here is the raw timesheet text:\n\n' + contentText.slice(0, 24000) },
        ],
        temperature: 0,
        max_tokens: 8000,
        response_format: { type: 'json_object' },
      }),
      signal: AbortSignal.timeout(45000),
    });
    if (!res.ok) { console.error('[timesheet] Groq HTTP', res.status); return null; }
    const data = await res.json();
    const raw = data?.choices?.[0]?.message?.content || '';
    const json = JSON.parse(raw);
    return json;
  } catch (e) {
    console.error('[timesheet] Groq extraction failed:', e.message);
    return null;
  }
}

// Convert Groq's dailyRows into our internal shape + aggregate summary.
function normaliseAi(ai, client) {
  const daily = (ai.dailyRows || []).map(r => ({
    date: String(r.date || '').slice(0, 10),
    workerKey: String(r.workerId || r.workerName || '').trim(),
    name: String(r.workerName || '').trim(),
    nameEn: /[A-Za-z]/.test(r.workerName || '') ? String(r.workerName).trim() : '',
    nameAr: /[؀-ۿ]/.test(r.workerName || '') ? String(r.workerName).trim() : '',
    regularHours: Number(r.regularHours) || 0,
    otHours: Number(r.otHours) || 0,
    status: r.status || 'Present',
    notes: r.notes || '',
    _conf: { value: typeof r.confidence === 'number' ? r.confidence : 0.9 },
  }));
  const summary = summariseDaily(daily);
  const confs = daily.map(d => d._conf.value);
  const overall = confs.length ? confs.reduce((a, b) => a + b, 0) / confs.length : 0;
  return { period: ai.period || null, site: ai.site || null, summaryRows: summary, dailyRows: daily, overallConfidence: +overall.toFixed(3) };
}

function summariseDaily(daily) {
  const byWorker = {};
  daily.forEach(d => {
    const k = d.workerKey;
    if (!byWorker[k]) byWorker[k] = { workerKey: k, employeeNo: '', nameEn: d.nameEn || '', nameAr: d.nameAr || '', name: d.name || '',
      regularUnit: 'hours', daysWorked: 0, regularHours: 0, otHours: 0, absenceDays: 0, leaveDays: 0, _conf: {} };
    const s = byWorker[k];
    if (d.status === 'Present') s.daysWorked++;
    if (d.status === 'Absent') s.absenceDays++;
    if (d.status === 'Leave') s.leaveDays++;
    s.regularHours += d.regularHours || 0;
    s.otHours += d.otHours || 0;
    if (d.nameEn && !s.nameEn) s.nameEn = d.nameEn;
    if (d.nameAr && !s.nameAr) s.nameAr = d.nameAr;
  });
  return Object.values(byWorker).map(s => ({ ...s, absenceUnit: 'days', leaveUnit: 'days', regularHours: +s.regularHours.toFixed(2), otHours: +s.otHours.toFixed(2) }));
}

// ── Ground-truth (fallback) ─────────────────────────────────────────────────
let _truths = null;
function loadTruths() {
  if (_truths) return _truths;
  _truths = {};
  if (fs.existsSync(TRUTH_DIR)) {
    fs.readdirSync(TRUTH_DIR).filter(f => f.endsWith('.truth.json')).forEach(f => {
      const t = JSON.parse(fs.readFileSync(path.join(TRUTH_DIR, f), 'utf8'));
      _truths[t.file] = t;
    });
  }
  return _truths;
}

function matchTruth(fileName) {
  const truths = loadTruths();
  if (truths[fileName]) return truths[fileName];
  const lower = fileName.toLowerCase();
  return Object.values(truths).find(t => (t.matchHints || []).some(h => lower.includes(h))) || null;
}

function truthToResult(truth) {
  const lc = truth.uncertain || [];
  const isUncertain = (key, field, date) => lc.some(u => u.workerKey === key && u.field === field && (!u.date || u.date === date));
  const summaryRows = truth.summaryRows.map(s => {
    const _conf = {};
    ['regularHours', 'otHours', 'nameAr', 'nameEn', 'daysWorked'].forEach(f => { _conf[f] = isUncertain(s.workerKey, f) ? 0.62 : 0.98; });
    return { ...s, regularUnit: 'hours', absenceUnit: 'days', leaveUnit: 'days', name: s.nameEn || s.nameAr || '', _conf };
  });
  const dailyRows = truth.dailyRows.map(d => {
    const _conf = {};
    ['regularHours', 'otHours'].forEach(f => { _conf[f] = isUncertain(d.workerKey, f, d.date) ? 0.62 : 0.98; });
    return { ...d, name: d.nameEn || d.nameAr || '', _conf };
  });
  const confs = [...summaryRows.flatMap(s => Object.values(s._conf))];
  const overall = confs.reduce((a, b) => a + b, 0) / (confs.length || 1);
  return { period: truth.period, site: truth.site, summaryRows, dailyRows, overallConfidence: +overall.toFixed(3) };
}

// ── Grid (spreadsheet) extraction via column mapping ──────────────────────────
// Instead of sending a huge grid to the LLM (which 413s and loses accuracy), we
// send only the header + a few sample rows and ask the LLM to MAP columns to our
// schema. Node then extracts every row deterministically. A keyword-based mapper
// is the offline fallback, so grids extract even when the LLM is unavailable.
const cellStr = c => (c === null || c === undefined) ? '' : String(c).replace(/\s+/g, ' ').trim();

function findHeaderRow(aoa) {
  let best = 0, bestScore = -1;
  for (let i = 0; i < Math.min(aoa.length, 12); i++) {
    const cells = aoa[i].map(cellStr).filter(Boolean);
    const hasKey = cells.some(c => /name|id|saed|emp|hour|day|over\s*time|\bot\b|absent|vacation|leave|present/i.test(c));
    const score = cells.length + (hasKey ? 5 : 0);
    if (hasKey && score > bestScore) { bestScore = score; best = i; }
  }
  return best;
}

function gridSample(aoa, headerRowIdx) {
  const rows = aoa.slice(0, Math.min(aoa.length, headerRowIdx + 9));  // top context + header + a few data rows
  return rows.map((r, i) => `[${i}] ` + r.map(cellStr).join(' | ')).join('\n').slice(0, 7000);
}

function buildMappingPrompt() {
  return `You map a monthly timesheet spreadsheet to a standard payroll schema. You are given the top rows of the sheet (row index in brackets). Identify the header row and which columns hold each field. Return STRICT JSON only:
{
 "isTimesheet": boolean,
 "headerRowIndex": number,
 "period": "YYYY-MM" | null,          // the month the sheet covers, if shown anywhere
 "aggregateByWorker": boolean,         // true if the same worker appears on multiple rows and must be summed
 "columns": {
   "workerId":      "<exact header text>" | null,
   "workerName":    "<exact header text>" | null,
   "regularHours":  "<header>" | ["<header>", ...] | null,   // columns already in HOURS
   "regularDays":   "<header>" | null,                        // if regular time is given in DAYS
   "overtimeHours": "<header>" | ["<header>", ...] | null,    // OT in HOURS (list all if split across columns)
   "absenceDays":   "<header>" | ["<header>", ...] | null,
   "absenceHours":  "<header>" | ["<header>", ...] | null,
   "leaveDays":     "<header>" | ["<header>", ...] | null,
   "leaveHours":    "<header>" | ["<header>", ...] | null
 }
}
Rules: A monthly payroll or salary sheet that lists workers with their worked hours, days, overtime, absence or vacation IS a timesheet (isTimesheet=true) even if it also has salary columns. Use the EXACT header text. For OVERTIME, ABSENCE and LEAVE, if the value is split across SEVERAL columns, list them ALL in an array so they are summed — e.g. leave = ["Sick Leave Days","Annual Leave"], absence = ["LOP Days"], OT = ["Shift Extension OT Hours(150%)","Weekoff Present Hours(150%)","Holiday Present OT Hours(150%)"]. Pick HOURS columns over money. NEVER map salary, amount, rate, allowance, benefit, deduction, GOSI, basic, net, gross, total-amount columns, and never pick a second duplicate column that sits inside a salary/earnings section. IGNORE secondary breakdown/alternate-view columns whose header contains "(Worker Wise)", "(AA Wise)", "(Reference only)" or similar — use only the primary column (e.g. use "LOP Days", NOT "LOP Days (Worker Wise)"). If regular time is a day count (e.g. "Present Days", "Workdays"), use regularDays. Absence and leave are usually in the SAME unit as worked time: if the sheet's worked time is in HOURS, map absence/vacation to absenceHours/leaveHours; if the sheet is in DAYS, use absenceDays/leaveDays. Return ONLY the JSON object.`;
}

async function callGroqMapping(sampleText, sheetName) {
  if (!GROQ_API_KEY) return null;
  try {
    const res = await fetch(GROQ_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${GROQ_API_KEY}` },
      body: JSON.stringify({
        model: GROQ_MODEL, temperature: 0, max_tokens: 1200, response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: buildMappingPrompt() },
          { role: 'user', content: `Sheet name: ${sheetName || '(none)'}\n\nTop rows:\n${sampleText}` },
        ],
      }),
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) { console.error('[timesheet] Groq mapping HTTP', res.status); return null; }
    const raw = (await res.json())?.choices?.[0]?.message?.content || '';
    return JSON.parse(raw);
  } catch (e) { console.error('[timesheet] Groq mapping failed:', e.message); return null; }
}

// Offline fallback: guess columns from header keywords (best-effort — the LLM
// mapping is preferred; this only runs when Groq is unavailable).
function guessColumns(headerRow) {
  const H = headerRow.map(cellStr);
  const money = /amount|rate|salary|allowance|benefit|deduction|gosi|\bbasic\b|\bnet\b|\bgross\b|margin|vat|invoice|cost|loan|bonus|incentive|ticket|visa|insurance|earning|total\s*salary|staff\s*total|worker\s*wise|aa\s*wise|\(reference|reference\s*only/i;
  const find = re => { const i = H.findIndex(h => re.test(h) && !money.test(h)); return i >= 0 ? H[i] : null; };
  const findAll = re => H.filter(h => re.test(h) && !money.test(h));
  // OT: prefer columns that explicitly say "hours"; fall back to any OT column.
  let otCols = findAll(/(over\s*time|\bot\b).*(hour|hr)|(hour|hr).*(over\s*time|\bot\b)|overtime\s*hours|total\s*overtime\s*hours/i);
  if (!otCols.length) otCols = findAll(/^overtime$|^over\s*time$|\bot\s*hours\b/i);
  const regDays = find(/present\s*days|work\s*days|workdays|payable\s*days/i);
  const regHrs  = find(/regular\s*hours|reqular\s*hours|normal\s*hours|total\s*normal\s*hours/i);
  const hoursSheet = !!regHrs;                           // worked time in hours → absence/leave usually hours too
  const absMatch = findAll(/^absent$|lop\s*days|absence\s*days|^absence$|absent\s*hours/i);
  const lvMatch  = findAll(/vacation|annual\s*leave|sick\s*leave\s*days|leave\s*days|leave\s*hours/i);
  return {
    isTimesheet: true, headerRowIndex: null, period: null, aggregateByWorker: true,
    columns: {
      workerId:      find(/saed\s*id|saed\s*no|emp\s*no|employee\s*id|^id$|^lc$|iqama|badge/i),
      workerName:    find(/^name$|employee\s*name|emp\s*name|worker\s*name|^empname$/i),
      regularHours:  regHrs,
      regularDays:   regHrs ? null : regDays,          // don't double-count if hours exist
      overtimeHours: otCols.length ? otCols : null,
      absenceDays:   hoursSheet ? [] : absMatch,
      absenceHours:  hoursSheet ? absMatch : [],
      leaveDays:     hoursSheet ? [] : lvMatch,
      leaveHours:    hoursSheet ? lvMatch : [],
    },
  };
}

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

function excelSerialToPeriod(n) {
  if (typeof n !== 'number' || !isFinite(n) || n < 20000 || n > 60000) return null;
  const d = new Date(Date.UTC(1899, 11, 30) + n * 86400000);
  if (isNaN(d.getTime())) return null;
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

// Parse a period from a free-text string (a dd/mm/yyyy date or a month name + year).
function periodFromText(s) {
  const m = s.match(/(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
  if (m) { const mo = +m[2]; if (mo >= 1 && mo <= 12) return `${m[3]}-${String(mo).padStart(2, '0')}`; }
  const mn = MONTHS.findIndex(x => new RegExp('\\b' + x + '\\b', 'i').test(s));
  const y = (s.match(/\b(20\d{2})\b/) || [])[1];
  if (mn >= 0 && y) return `${y}-${String(mn + 1).padStart(2, '0')}`;
  return null;
}

// Conservative: only from a LABELLED cell, a Month column, or the sheet name.
// Never guess from arbitrary dates (joining dates etc.). Returns a valid YYYY-MM or null.
function detectPeriod(aoa, sheetName, mappingPeriod) {
  if (mappingPeriod && /^\d{4}-\d{2}$/.test(mappingPeriod)) return mappingPeriod;

  for (let i = 0; i < Math.min(aoa.length, 6); i++) {
    for (const c of aoa[i]) {
      const s = cellStr(c);
      if (/\b(from|period|month|payroll|pay\s*period|for\s*the\s*month)\b/i.test(s)) {
        const p = periodFromText(s); if (p) return p;
      }
    }
  }
  // A "Month" / "ActualWorkingMonth" header → first data value (serial or text).
  for (let hi = 0; hi < Math.min(aoa.length, 8); hi++) {
    const ci = (aoa[hi] || []).findIndex(c => /^(month|actualworkingmonth|period)$/i.test(cellStr(c)));
    if (ci >= 0) {
      for (let r = hi + 1; r < Math.min(aoa.length, hi + 4); r++) {
        const v = aoa[r] && aoa[r][ci];
        const p = excelSerialToPeriod(typeof v === 'number' ? v : NaN) || periodFromText(cellStr(v));
        if (p) return p;
      }
      break;
    }
  }
  const sn = String(sheetName || '');
  const direct = periodFromText(sn); if (direct) return direct;
  const mn = MONTHS.findIndex(x => new RegExp('\\b' + x + '\\b', 'i').test(sn));
  if (mn >= 0) return `${new Date().getFullYear()}-${String(mn + 1).padStart(2, '0')}`;
  return null;
}

const toNum = v => { const n = parseFloat(String(v).replace(/[^0-9.\-]/g, '')); return isFinite(n) ? n : 0; };

function applyMapping(aoa, headerRowIdx, mapping, client) {
  const header = (aoa[headerRowIdx] || []).map(cellStr);
  const std = client.standardDailyHours || 8;
  const colIdx = name => {
    if (!name) return -1;
    const n = cellStr(name).toLowerCase();
    let i = header.findIndex(h => h.toLowerCase() === n);
    if (i < 0) i = header.findIndex(h => h.toLowerCase().includes(n) || n.includes(h.toLowerCase()));
    return i;
  };
  // Dedupe to unique column indices so a repeated header name (e.g. a second
  // "Overtime" in a salary section) can't be summed twice.
  const idxList = spec => [...new Set((Array.isArray(spec) ? spec : [spec]).map(colIdx).filter(i => i >= 0))];
  const C = mapping.columns || {};
  const idWho = colIdx(C.workerId), idName = colIdx(C.workerName);
  const regH = idxList(C.regularHours), regD = colIdx(C.regularDays);
  const otH = idxList(C.overtimeHours);
  const absD = idxList(C.absenceDays), absH = idxList(C.absenceHours);
  const lvD = idxList(C.leaveDays), lvH = idxList(C.leaveHours);

  // Not a per-worker summary we can read (e.g. a day-matrix or a non-timesheet).
  if (idWho < 0 && idName < 0) return [];
  if (!regH.length && regD < 0 && !otH.length && !absD.length && !absH.length && !lvD.length && !lvH.length) return [];

  // Preserve the source's native unit: if "regular" is given as DAYS, keep days
  // (no ×hours/day assumption). Only hours columns go to regularHours. Likewise,
  // absence/leave stay in their native unit (days kept as-is; hours only divided
  // if that's the only form the sheet provides).
  const daysBased = regD >= 0 && !regH.length;
  const absUnit = (!absD.length && absH.length) ? 'hours' : 'days';   // native unit, no conversion
  const lvUnit = (!lvD.length && lvH.length) ? 'hours' : 'days';
  const byKey = {};
  for (let r = headerRowIdx + 1; r < aoa.length; r++) {
    const row = aoa[r]; if (!row) continue;
    const key = idWho >= 0 ? cellStr(row[idWho]) : '';
    const name = idName >= 0 ? cellStr(row[idName]) : '';
    if (!key && !name) continue;                 // blank / spacer
    if (/total|grand|sum/i.test(key + ' ' + name) && !/[0-9]/.test(key)) continue;  // totals row
    const wk = key || name;
    const regHours = regH.reduce((a, i) => a + toNum(row[i]), 0);
    const regDays = regD >= 0 ? toNum(row[regD]) : 0;
    const ot = otH.reduce((a, i) => a + toNum(row[i]), 0);
    const abs = absD.length ? absD.reduce((a, i) => a + toNum(row[i]), 0) : (absH.length ? absH.reduce((a, i) => a + toNum(row[i]), 0) : 0);
    const lv = lvD.length ? lvD.reduce((a, i) => a + toNum(row[i]), 0) : (lvH.length ? lvH.reduce((a, i) => a + toNum(row[i]), 0) : 0);
    if (!byKey[wk]) byKey[wk] = { workerKey: wk, employeeNo: key, iqama: key, name, nameEn: /[A-Za-z]/.test(name) ? name : '', nameAr: /[؀-ۿ]/.test(name) ? name : '', _rh: 0, _rd: 0, otHours: 0, absenceDays: 0, leaveDays: 0 };
    const s = byKey[wk];
    s._rh += regHours; s._rd += regDays; s.otHours += ot; s.absenceDays += abs; s.leaveDays += lv;
  }
  return Object.values(byKey).map(s => {
    // Source value always wins. The complementary time unit (days↔hours) is only
    // *derived* when the sheet doesn't provide it, using the client's standard day
    // length. Derived fields are flagged in _derived so the UI/export can mark them
    // as calculated rather than reported.
    let regularHours = daysBased ? null : +s._rh.toFixed(1);
    let daysWorked = daysBased ? +s._rd.toFixed(1) : (s._rd > 0 ? +s._rd.toFixed(1) : null);
    const _derived = {};
    if (regularHours == null && daysWorked != null) { regularHours = +(daysWorked * std).toFixed(1); _derived.regularHours = true; }
    if (daysWorked == null && regularHours != null) { daysWorked = +(regularHours / std).toFixed(1); _derived.daysWorked = true; }
    return {
      workerKey: s.workerKey, employeeNo: s.employeeNo, iqama: s.iqama, name: s.name, nameEn: s.nameEn, nameAr: s.nameAr,
      regularUnit: daysBased ? 'days' : 'hours',
      regularHours, daysWorked,
      otHours: +s.otHours.toFixed(2),
      absenceDays: +s.absenceDays.toFixed(1),
      absenceUnit: absUnit,
      leaveDays: +s.leaveDays.toFixed(1),
      leaveUnit: lvUnit,
      _derived, _std: std,
      _conf: { regularHours: 0.95, daysWorked: 0.95, otHours: 0.95, nameEn: 0.95 },
    };
  });
}

async function extractGrid(parsed, client, { preferEngine, allowFallback }) {
  const headerGuess = findHeaderRow(parsed.aoa);
  let mapping = null, source = null, llmSaidNo = false;
  if (preferEngine !== 'fallback' && GROQ_API_KEY) {
    const m = await callGroqMapping(gridSample(parsed.aoa, headerGuess), parsed.sheetName);
    if (m && m.isTimesheet === false) llmSaidNo = true;
    else if (m) { mapping = m; source = 'ai'; }
  }
  // Keyword fallback also catches a wrong "not a timesheet" verdict or a rate-limit.
  if (!mapping && allowFallback) { mapping = guessColumns(parsed.aoa[headerGuess] || []); source = 'fallback'; }
  if (!mapping) return { notTimesheet: llmSaidNo };
  const headerRowIdx = Number.isInteger(mapping.headerRowIndex) ? mapping.headerRowIndex : headerGuess;
  const summaryRows = applyMapping(parsed.aoa, headerRowIdx, mapping, client);
  if (!summaryRows.length) return { notTimesheet: llmSaidNo };
  const period = detectPeriod(parsed.aoa, parsed.sheetName, mapping.period);
  const confs = summaryRows.flatMap(s => Object.values(s._conf));
  return { result: { period, site: null, summaryRows, dailyRows: [], overallConfidence: +(confs.reduce((a, b) => a + b, 0) / (confs.length || 1)).toFixed(3) }, source };
}

// ── Hybrid extract ────────────────────────────────────────────────────────────
// opts: { allowFallback=true, preferEngine='hybrid'|'ai'|'fallback' }
async function extract({ buffer, fileName, client, selectedPeriod, allowFallback = true, preferEngine = 'hybrid' }) {
  let parsed;
  try { parsed = parseFile(buffer, fileName); }
  catch (e) { return bounce('unreadable', 'This file could not be read. Please upload an Excel (.xlsx/.xls), CSV or PDF timesheet.'); }

  const rawPreview = parsed.kind === 'pdf' ? null : parsed.rawPreview;
  let pdfRawText = null;
  let result = null, source = null, aiSaidNo = false;

  // Bundled demo samples keep their verified ground truth (daily detail + planted
  // validation issues). Real / unknown files go to AI extraction below.
  if (allowFallback && preferEngine !== 'ai') {
    const truth = matchTruth(fileName);
    if (truth) { result = truthToResult(truth); source = 'fallback'; }
  }

  if (!result && parsed.kind === 'grid') {
    const g = await extractGrid(parsed, client, { preferEngine, allowFallback });
    if (g.notTimesheet) aiSaidNo = true;
    if (g.result) { result = g.result; source = g.source; }
  } else if (!result) { // PDF — send the (small) text to the LLM
    pdfRawText = await pdfText(parsed.buffer);
    if (preferEngine !== 'fallback') {
      const ai = await callGroq(pdfRawText, client);
      if (ai && ai.isTimesheet && Array.isArray(ai.dailyRows) && ai.dailyRows.length) {
        const norm = normaliseAi(ai, client);
        if (norm.overallConfidence >= CONF_FLOOR && norm.summaryRows.length) { result = norm; source = 'ai'; }
      } else if (ai && ai.isTimesheet === false) aiSaidNo = true;
    }
  }

  // Bounce decisions
  if (!result) {
    if (aiSaidNo) return bounce('not_timesheet', 'This file does not look like a timesheet. Please upload the monthly timesheet for your workers.');
    return bounce('unreadable', 'We could not extract any timesheet data from this file. Please check the file and re-upload.');
  }

  // Wrong month — only a hard bounce when a period was explicitly selected.
  if (selectedPeriod && result.period && result.period !== selectedPeriod) {
    return bounce('wrong_month', `This sheet covers ${result.period}, but you selected ${selectedPeriod}. Please upload the timesheet for ${selectedPeriod}, or change the month.`,
      { detectedPeriod: result.period });
  }

  const receipt = buildReceipt(result);
  return {
    ok: true, source, fileName,
    format: parsed.ext === 'pdf' ? 'PDF' : parsed.ext === 'csv' ? 'CSV' : 'Excel',
    rawKind: parsed.kind, rawPreview, rawText: parsed.kind === 'pdf' ? (pdfRawText || '').slice(0, 20000) : null,
    period: result.period, site: result.site,
    summaryRows: result.summaryRows, dailyRows: result.dailyRows,
    overallConfidence: result.overallConfidence, receipt,
  };
}

function bounce(reason, message, extra = {}) { return { ok: false, bounce: { reason, message, ...extra } }; }

function buildReceipt(result) {
  const rows = result.summaryRows;
  const unit = rows[0] && rows[0].regularUnit === 'days' ? 'days' : 'hours';
  const regular = unit === 'days'
    ? rows.reduce((s, r) => s + (r.daysWorked || 0), 0)
    : rows.reduce((s, r) => s + (r.regularHours || 0), 0);
  const ot = rows.reduce((s, r) => s + (r.otHours || 0), 0);
  return { period: result.period, workers: rows.length, regular: +regular.toFixed(1), regularUnit: unit, regularHours: +rows.reduce((s, r) => s + (r.regularHours || 0), 0).toFixed(1), otHours: +ot.toFixed(2) };
}

// ── Worker matching ─────────────────────────────────────────────────────────
const normName = s => String(s || '').toLowerCase().replace(/[\s\-_.]/g, '').replace(/^al/, '');

function buildWorkerIndex(workers) {
  const byIqama = {}, byEmp = {}, byName = {};
  workers.forEach(w => {
    byIqama[String(w.iqama)] = w;
    byEmp[String(w.employeeNo).toLowerCase()] = w;
    byName[normName(w.nameEn)] = w;
    if (w.nameAr) byName[String(w.nameAr).replace(/\s/g, '')] = w;
  });
  return { byIqama, byEmp, byName };
}

function matchWorker(row, idx) {
  const key = String(row.workerKey || '').trim();
  if (idx.byIqama[key]) return { worker: idx.byIqama[key], confidence: 1.0, by: 'iqama' };
  if (idx.byEmp[key.toLowerCase()]) return { worker: idx.byEmp[key.toLowerCase()], confidence: 0.98, by: 'employeeNo' };
  const nn = normName(row.nameEn || row.name);
  if (nn && idx.byName[nn]) return { worker: idx.byName[nn], confidence: 0.9, by: 'name' };
  const ar = String(row.nameAr || '').replace(/\s/g, '');
  if (ar && idx.byName[ar]) return { worker: idx.byName[ar], confidence: 0.88, by: 'name-ar' };
  return { worker: null, confidence: 0, by: 'none' };
}

// ── Validation (5 rules, per-client thresholds) ───────────────────────────────
function workingDaysOf(period, workingDays) {
  const [y, m] = period.split('-').map(Number);
  const n = new Date(y, m, 0).getDate();
  const out = [];
  for (let d = 1; d <= n; d++) {
    const dow = new Date(y, m - 1, d).getDay();
    if (workingDays.includes(dow)) out.push(`${period}-${String(d).padStart(2, '0')}`);
  }
  return out;
}

// summaryRows/dailyRows are the (possibly edited) standardised rows.
// otherSubs: array of { clientId, dailyRows:[{workerKey,date}] } for cross-client checks.
function validate(client, workers, summaryRows, dailyRows, otherSubs = []) {
  // Rule 1 is "not assigned to THIS client" — match only against this client's roster.
  const idx = buildWorkerIndex(workers.filter(w => w.clientId === client.id));
  const issues = [];
  const matches = {};  // workerKey -> { worker, confidence, by }
  let seq = 0;
  const add = (rule, severity, message, loc) => issues.push({ id: `IS${++seq}`, rule, severity, message, ...loc });

  // Rule 1: unknown worker + capture match confidence.
  // If almost none of the workers match this client's master roster, the file is
  // defining its own roster (a new client / first upload) — flag that once instead
  // of raising an error on every worker.
  summaryRows.forEach(s => { matches[s.workerKey] = matchWorker(s, idx); });
  const matchedCount = summaryRows.filter(s => matches[s.workerKey].worker).length;
  // A brand-new client has no master roster yet — the uploaded file defines it, so
  // there's nothing to flag. Only when a client HAS a roster but the file is mostly
  // unmatched do we warn once (a possible wrong-client upload or bulk new hires).
  const clientHasRoster = workers.some(w => w.clientId === client.id);
  const rosterUpload = !clientHasRoster || (summaryRows.length >= 5 && (matchedCount / summaryRows.length) < 0.25);

  const seen = {};
  summaryRows.forEach(s => {
    if (clientHasRoster && !rosterUpload && !matches[s.workerKey].worker) add('unknown_worker', 'error', `Worker "${s.name || s.workerKey}" (${s.workerKey}) is not assigned to ${client.name} in the master data.`, { workerKey: s.workerKey, field: 'nameEn' });
    // Rule 4a: duplicate within the sheet
    seen[s.workerKey] = (seen[s.workerKey] || 0) + 1;
  });
  if (clientHasRoster && rosterUpload && matchedCount < summaryRows.length) {
    add('unknown_worker', 'warning', `${summaryRows.length - matchedCount} worker(s) in this file are not in the master roster for ${client.name}. Confirm the correct client was selected, or onboard them from the standardized timesheet.`, { field: 'nameEn' });
  }
  Object.entries(seen).forEach(([k, n]) => {
    if (n > 1) {
      const s = summaryRows.find(r => r.workerKey === k);
      add('duplicate_worker', 'error', `Worker "${s ? s.name : k}" (${k}) appears ${n} times in this sheet.`, { workerKey: k, field: 'nameEn' });
    }
  });

  // Rule 2: daily hours above the client max
  dailyRows.forEach(d => {
    const total = (d.regularHours || 0) + (d.otHours || 0);
    if (total > client.maxDailyHours) {
      const s = summaryRows.find(r => r.workerKey === d.workerKey);
      add('daily_hours_exceeded', 'error', `${total}h on ${d.date} exceeds the ${client.maxDailyHours}h daily maximum for ${client.name}.`, { workerKey: d.workerKey, date: d.date, field: 'regularHours' });
    }
  });

  // Rule 3: missing working days — only when the sheet has daily detail.
  if (dailyRows.length) {
    const period = dailyRows[0].date.slice(0, 7);
    const wd = workingDaysOf(period, client.workingDays);
    const byWorkerDates = {};
    dailyRows.forEach(d => { (byWorkerDates[d.workerKey] = byWorkerDates[d.workerKey] || new Set()).add(d.date); });
    summaryRows.forEach(s => {
      const dates = byWorkerDates[s.workerKey] || new Set();
      const missing = wd.filter(day => !dates.has(day));
      if (missing.length) add('missing_day', 'warning', `Missing entries for ${missing.length} working day(s): ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? '…' : ''}.`, { workerKey: s.workerKey, date: missing[0], field: 'daysWorked' });
    });
  }

  // Rule 5: OT above the client's monthly cap (skip for roster-defining uploads —
  // the demo client's cap is not the real client's cap).
  if (!rosterUpload) summaryRows.forEach(s => {
    if ((s.otHours || 0) > client.monthlyOtCap) add('ot_over_cap', 'error', `Overtime ${s.otHours}h exceeds the ${client.monthlyOtCap}h monthly cap for ${client.name}.`, { workerKey: s.workerKey, field: 'otHours' });
  });

  // Rule 4b: same worker at two clients on the same day (one warning per worker)
  const ourDates = new Set(dailyRows.map(d => `${d.workerKey}|${d.date}`));
  const flaggedXClient = new Set();
  otherSubs.forEach(os => {
    if (os.clientId === client.id) return;
    (os.dailyRows || []).forEach(d => {
      if (!flaggedXClient.has(d.workerKey) && ourDates.has(`${d.workerKey}|${d.date}`)) {
        flaggedXClient.add(d.workerKey);
        add('duplicate_worker', 'warning', `Worker ${d.workerKey} also appears at another client (${os.clientId}) on ${d.date}.`, { workerKey: d.workerKey, date: d.date, field: 'daysWorked' });
      }
    });
  });

  return { issues, matches };
}

module.exports = {
  extract, validate, matchWorker, buildWorkerIndex, summariseDaily,
  loadTruths, matchTruth, workingDaysOf, LOW_CONF, CONF_FLOOR,
};
