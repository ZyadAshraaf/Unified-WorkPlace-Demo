/* ============================================================
   Timesheet Validator — demo data generator.

   Produces, deterministically (fixed RNG seed, so a reset reproduces
   byte-identical master data):

     data/ts-clients.json         4 client companies + per-client rules
     data/ts-workers.json         ~18 workers per client (AR + EN names)
     data/ts-submissions.json     [] (empty — populated at runtime)

     demo-data/timesheets/_seed/clients.json   reset snapshot
     demo-data/timesheets/_seed/workers.json   reset snapshot
     demo-data/timesheets/samples/*            4 sample files, 4 formats
     demo-data/timesheets/ground-truth/*.json  faithful transcription +
                                                expected validation issues

   The 4 samples deliberately exercise every validation rule, with one
   fully clean file (hospital). Run:  node scripts/seed-timesheets.js
   ============================================================ */

const fs   = require('fs');
const path = require('path');
const xlsx = require('xlsx');
const { PDFDocument, rgb } = require('pdf-lib');
const fontkit = require('@pdf-lib/fontkit');
const { shapeArabic } = require('../utils/arabicShape');

const ROOT       = path.join(__dirname, '..');
const DATA       = path.join(ROOT, 'data');
const DEMO       = path.join(ROOT, 'demo-data', 'timesheets');
const SEED_DIR   = path.join(DEMO, '_seed');
const SAMPLES    = path.join(DEMO, 'samples');
const TRUTH_DIR  = path.join(DEMO, 'ground-truth');
const ARABIC_TTF = '/System/Library/Fonts/SFArabic.ttf';

[DATA, DEMO, SEED_DIR, SAMPLES, TRUTH_DIR].forEach(d => fs.existsSync(d) || fs.mkdirSync(d, { recursive: true }));

// Timesheet month for all samples: November 2026 (a completed month).
const YEAR = 2026, MONTH = 11;               // 1-based month
const PERIOD = `${YEAR}-${String(MONTH).padStart(2, '0')}`;
const DAYS_IN_MONTH = new Date(YEAR, MONTH, 0).getDate();

// ── Deterministic RNG (mulberry32) ───────────────────────────────────────────
function rng(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = rng(20261101);
const pick = arr => arr[Math.floor(rand() * arr.length)];
const randInt = (a, b) => a + Math.floor(rand() * (b - a + 1));

// ── Name pools (English transliteration + Arabic) ─────────────────────────────
const FIRST = [
  ['Mohammed', 'محمد'], ['Ahmed', 'أحمد'], ['Abdullah', 'عبدالله'], ['Khalid', 'خالد'],
  ['Omar', 'عمر'], ['Yousef', 'يوسف'], ['Faisal', 'فيصل'], ['Saad', 'سعد'],
  ['Tariq', 'طارق'], ['Sami', 'سامي'], ['Nasser', 'ناصر'], ['Hani', 'هاني'],
  ['Ibrahim', 'إبراهيم'], ['Majed', 'ماجد'], ['Waleed', 'وليد'], ['Rayan', 'ريان'],
  ['Bandar', 'بندر'], ['Fahad', 'فهد'], ['Salem', 'سالم'], ['Ziyad', 'زياد'],
];
const LAST = [
  ['Al-Harbi', 'الحربي'], ['Al-Qahtani', 'القحطاني'], ['Al-Shehri', 'الشهري'],
  ['Al-Dosari', 'الدوسري'], ['Al-Otaibi', 'العتيبي'], ['Al-Ghamdi', 'الغامدي'],
  ['Al-Mutairi', 'المطيري'], ['Al-Zahrani', 'الزهراني'], ['Al-Shammari', 'الشمري'],
  ['Al-Juhani', 'الجهني'], ['Al-Balawi', 'البلوي'], ['Al-Anazi', 'العنزي'],
];

function makeName() {
  const f = pick(FIRST), l = pick(LAST);
  return { nameEn: `${f[0]} ${l[0]}`, nameAr: `${f[1]} ${l[1]}` };
}

// Unique 10-digit Iqama starting with 2.
const usedIqama = new Set();
function makeIqama() {
  let v;
  do { v = '2' + String(randInt(100000000, 999999999)); } while (usedIqama.has(v));
  usedIqama.add(v);
  return v;
}

// ── Clients (per-client configurable thresholds) ──────────────────────────────
const CLIENTS = [
  { id: 'CL-HOSP', name: 'Al Shifa Medical Center', type: 'hospital',
    sites: [{ id: 'S1', name: 'Main Hospital — Riyadh' }, { id: 'S2', name: 'Olaya Clinic' }],
    standardDailyHours: 8,  maxDailyHours: 12, monthlyOtCap: 40, workingDays: [0, 1, 2, 3, 4], currency: 'SAR' },
  { id: 'CL-CONT', name: 'Rawasi Construction Co.', type: 'contractor',
    sites: [{ id: 'S1', name: 'Project Site A — NEOM' }],
    standardDailyHours: 10, maxDailyHours: 12, monthlyOtCap: 60, workingDays: [0, 1, 2, 3, 4], currency: 'SAR' },
  { id: 'CL-FACT', name: 'Masani Industrial Factory', type: 'factory',
    sites: [{ id: 'S1', name: 'Plant 1 — Dammam 2nd Industrial City' }], standardDailyHours: 10,
    maxDailyHours: 12, monthlyOtCap: 50, workingDays: [0, 1, 2, 3, 4], currency: 'SAR' },
  { id: 'CL-HOTL', name: 'Qasr Al Diyafa Hotel', type: 'hotel',
    sites: [{ id: 'S1', name: 'Jeddah Corniche' }, { id: 'S2', name: 'Makkah Branch' }],
    standardDailyHours: 9,  maxDailyHours: 12, monthlyOtCap: 30, workingDays: [0, 1, 2, 3, 4], currency: 'SAR' },
];

// Real-customer clients: one per supplied sample file. No seeded roster — their
// workers come from the uploaded timesheet itself (handled as a roster upload).
const REAL_CLIENTS = [
  { id: 'CL-C1', name: 'Client 1', type: 'manpower', sites: [{ id: 'S1', name: 'Saudi Arabia' }], standardDailyHours: 8, maxDailyHours: 12, monthlyOtCap: 100, workingDays: [0, 1, 2, 3, 4], currency: 'SAR' },
  { id: 'CL-C2', name: 'Client 2', type: 'manpower', sites: [{ id: 'S1', name: 'Saudi Arabia' }], standardDailyHours: 8, maxDailyHours: 12, monthlyOtCap: 100, workingDays: [0, 1, 2, 3, 4], currency: 'SAR' },
  { id: 'CL-C3', name: 'Client 3', type: 'manpower', sites: [{ id: 'S1', name: 'Saudi Arabia' }], standardDailyHours: 8, maxDailyHours: 12, monthlyOtCap: 100, workingDays: [0, 1, 2, 3, 4], currency: 'SAR' },
  { id: 'CL-C4', name: 'Client 4', type: 'manpower', sites: [{ id: 'S1', name: 'Saudi Arabia' }], standardDailyHours: 8, maxDailyHours: 12, monthlyOtCap: 100, workingDays: [0, 1, 2, 3, 4], currency: 'SAR' },
];

// ── Workers ───────────────────────────────────────────────────────────────────
const DESIGNATIONS = {
  hospital:   ['Nurse', 'Lab Technician', 'Ward Assistant', 'Cleaner', 'Security Guard'],
  contractor: ['Mason', 'Steel Fixer', 'Electrician', 'Site Labourer', 'Foreman'],
  factory:    ['Machine Operator', 'Line Worker', 'Quality Inspector', 'Forklift Driver', 'Packer'],
  hotel:      ['Housekeeper', 'Waiter', 'Front Desk', 'Kitchen Steward', 'Bellboy'],
};

const workers = [];
CLIENTS.forEach(c => {
  const n = 18;
  for (let i = 0; i < n; i++) {
    const nm = makeName();
    workers.push({
      id:          `W-${c.id.split('-')[1]}-${String(i + 1).padStart(3, '0')}`,
      clientId:    c.id,
      employeeNo:  `${c.type.slice(0, 3).toUpperCase()}-${1000 + i + 1}`,
      iqama:       makeIqama(),
      nameEn:      nm.nameEn,
      nameAr:      nm.nameAr,
      site:        c.sites[i % c.sites.length].id,
      designation: pick(DESIGNATIONS[c.type]),
    });
  }
});
const workersOf = cid => workers.filter(w => w.clientId === cid);

// ── Calendar helpers ──────────────────────────────────────────────────────────
function monthDays(client) {
  const out = [];
  for (let d = 1; d <= DAYS_IN_MONTH; d++) {
    const dow = new Date(YEAR, MONTH - 1, d).getDay();
    out.push({ day: d, date: `${PERIOD}-${String(d).padStart(2, '0')}`, dow, working: client.workingDays.includes(dow) });
  }
  return out;
}

// Build a summary row by aggregating that worker's daily rows.
function summarise(client, worker, daily, workerKeyOverride) {
  const wd = daily;
  return {
    workerKey:    workerKeyOverride || worker.iqama,
    employeeNo:   worker ? worker.employeeNo : '',
    iqama:        workerKeyOverride || worker.iqama,
    nameEn:       worker ? worker.nameEn : '',
    nameAr:       worker ? worker.nameAr : '',
    site:         client.sites[0].id,
    daysWorked:   wd.filter(r => r.status === 'Present').length,
    regularHours: +wd.reduce((s, r) => s + (r.regularHours || 0), 0).toFixed(2),
    otHours:      +wd.reduce((s, r) => s + (r.otHours || 0), 0).toFixed(2),
    absenceDays:  wd.filter(r => r.status === 'Absent').length,
    leaveDays:    wd.filter(r => r.status === 'Leave').length,
  };
}

const truths = {};   // fileName -> ground truth object

/* ════════════════════════════════════════════════════════════════════════════
   1) HOSPITAL — xlsx matrix (workers as rows, days 1..N as columns). CLEAN.
   Cell = total hours worked that day; OT = hours beyond standard (8).
   ════════════════════════════════════════════════════════════════════════════ */
function genHospital() {
  const c = CLIENTS[0];
  const cal = monthDays(c);
  const roster = workersOf(c.id).slice(0, 7);
  const std = c.standardDailyHours;

  const summaryRows = [], dailyRows = [], uncertain = [];
  const aoa = [];
  aoa.push([`${c.name} — Monthly Timesheet`]);
  aoa.push([`Site: ${c.sites[0].name}`, '', '', `Month: November 2026`]);
  aoa.push([]);
  const header = ['Emp No', 'Iqama', 'Worker Name', ...cal.map(d => String(d.day))];
  aoa.push(header);

  roster.forEach((w, wi) => {
    const row = [w.employeeNo, w.iqama, w.nameEn];
    const daily = [];
    cal.forEach(d => {
      if (!d.working) { row.push(''); daily.push({ date: d.date, status: 'Off', regularHours: 0, otHours: 0 }); return; }
      // Mostly 8h; a few 10h days (→ 2h OT); one Leave day for one worker.
      let cell;
      const r = rand();
      if (wi === 2 && d.day === 12) { row.push('L'); daily.push({ date: d.date, status: 'Leave', regularHours: 0, otHours: 0, notes: 'Annual leave' }); return; }
      if (r < 0.18) cell = 10; else cell = 8;
      row.push(cell);
      daily.push({ date: d.date, status: 'Present', regularHours: Math.min(cell, std), otHours: Math.max(0, cell - std) });
    });
    aoa.push(row);
    dailyRows.push(...daily.map(x => ({ ...x, workerKey: w.iqama, nameEn: w.nameEn })));
    summaryRows.push(summarise(c, w, daily));
  });

  const wb = xlsx.utils.book_new();
  const ws = xlsx.utils.aoa_to_sheet(aoa);
  ws['!cols'] = [{ wch: 10 }, { wch: 12 }, { wch: 20 }, ...cal.map(() => ({ wch: 4 }))];
  xlsx.utils.book_append_sheet(wb, ws, 'November 2026');
  xlsx.writeFile(wb, path.join(SAMPLES, 'hospital-timesheet.xlsx'));

  truths['hospital-timesheet.xlsx'] = {
    file: 'hospital-timesheet.xlsx', clientId: c.id, site: c.sites[0].id, period: PERIOD,
    format: 'Excel — matrix (days as columns)', matchHints: ['hospital', 'shifa'],
    summaryRows, dailyRows, uncertain, expectedIssues: [],
  };
}

/* ════════════════════════════════════════════════════════════════════════════
   2) CONTRACTOR — xlsx, one row per worker-day, EN headers, shuffled columns.
   Errors: Rule 2 (a 14h day) + Rule 3 (a missing working day).
   ════════════════════════════════════════════════════════════════════════════ */
function genContractor() {
  const c = CLIENTS[1];
  const cal = monthDays(c).filter(d => d.working);
  const roster = workersOf(c.id).slice(0, 6);
  const std = c.standardDailyHours;

  const summaryRows = [], dailyRows = [], uncertain = [], expectedIssues = [];
  // Deliberately non-obvious column order.
  const aoa = [['Date', 'Status', 'Employee Name', 'OT Hours', 'ID (Iqama)', 'Regular Hours']];

  const skipWorker = roster[3].iqama, skipDate = cal[5].date;   // Rule 3 target
  const bigWorker  = roster[1].iqama, bigDate  = cal[2].date;   // Rule 2 target

  roster.forEach(w => {
    const daily = [];
    cal.forEach(d => {
      if (w.iqama === skipWorker && d.date === skipDate) return;   // Rule 3: omit this row entirely
      let reg = std, ot = 0, status = 'Present';
      if (rand() < 0.2) ot = randInt(1, 2);
      if (w.iqama === bigWorker && d.date === bigDate) { reg = 14; ot = 0; }  // Rule 2: 14h > max 12
      if (rand() < 0.04) { status = 'Absent'; reg = 0; ot = 0; }
      aoa.push([d.date, status, w.nameEn, ot, w.iqama, status === 'Present' ? reg : 0]);
      daily.push({ date: d.date, status, regularHours: status === 'Present' ? reg : 0, otHours: ot, workerKey: w.iqama, nameEn: w.nameEn });
    });
    dailyRows.push(...daily);
    summaryRows.push(summarise(c, w, daily));
  });

  const wb = xlsx.utils.book_new();
  const ws = xlsx.utils.aoa_to_sheet(aoa);
  ws['!cols'] = [{ wch: 12 }, { wch: 10 }, { wch: 20 }, { wch: 9 }, { wch: 13 }, { wch: 13 }];
  xlsx.utils.book_append_sheet(wb, ws, 'Attendance');
  xlsx.writeFile(wb, path.join(SAMPLES, 'contractor-timesheet.xlsx'));

  uncertain.push({ workerKey: bigWorker, date: bigDate, field: 'regularHours' });
  expectedIssues.push({ rule: 'daily_hours_exceeded', workerKey: bigWorker, date: bigDate, detail: '14h recorded, client max is 12h' });
  expectedIssues.push({ rule: 'missing_day', workerKey: skipWorker, date: skipDate, detail: 'No entry for a working day' });

  truths['contractor-timesheet.xlsx'] = {
    file: 'contractor-timesheet.xlsx', clientId: c.id, site: c.sites[0].id, period: PERIOD,
    format: 'Excel — one row per worker-day (shuffled columns)', matchHints: ['contractor', 'rawasi'],
    summaryRows, dailyRows, uncertain, expectedIssues,
  };
}

/* ════════════════════════════════════════════════════════════════════════════
   3) FACTORY — PDF, English headers, P/A marks (no hours). Present = standard
   daily hours (10). Errors: Rule 1 (unknown worker) + Rule 4 (duplicate worker).
   ════════════════════════════════════════════════════════════════════════════ */
async function genFactory() {
  const c = CLIENTS[2];
  const cal = monthDays(c);
  const roster = workersOf(c.id).slice(0, 6);
  const std = c.standardDailyHours;

  const summaryRows = [], dailyRows = [], uncertain = [], expectedIssues = [];

  // Build the rows that appear on the sheet, including the two planted errors.
  const sheetRows = roster.map(w => ({ worker: w, key: w.iqama }));
  // Rule 4: duplicate — roster[2] appears a second time.
  sheetRows.push({ worker: roster[2], key: roster[2].iqama, duplicate: true });
  // Rule 1: unknown worker — not in master data for this client.
  const ghostIqama = '2' + String(randInt(100000000, 999999999));
  sheetRows.push({ worker: { nameEn: 'Kamal Al-Faisal', iqama: ghostIqama, employeeNo: 'FAC-9999' }, key: ghostIqama, unknown: true });

  // P/A per day for each sheet row.
  const marks = sheetRows.map(sr => {
    const daily = [];
    cal.forEach(d => {
      if (!d.working) { daily.push({ date: d.date, mark: '', status: 'Off' }); return; }
      const present = rand() < 0.93;
      daily.push({ date: d.date, mark: present ? 'P' : 'A', status: present ? 'Present' : 'Absent',
        regularHours: present ? std : 0, otHours: 0 });
    });
    return { ...sr, daily };
  });

  // Ground truth summary/daily (each distinct sheet row contributes; the unknown
  // worker and the duplicate are faithfully transcribed — validation flags them).
  marks.forEach((m, idx) => {
    const w = m.worker;
    const daily = m.daily.map(x => ({ date: x.date, status: x.status, regularHours: x.regularHours || 0, otHours: 0, workerKey: m.key, nameEn: w.nameEn }));
    dailyRows.push(...daily);
    summaryRows.push({ ...summarise(c, w, daily, m.key), rowIndex: idx, duplicate: !!m.duplicate, unknown: !!m.unknown });
  });

  uncertain.push({ workerKey: sheetRows[4].key, field: 'nameEn' }); // duplicate row name reads low-confidence
  expectedIssues.push({ rule: 'unknown_worker', workerKey: ghostIqama, detail: 'Worker not assigned to this client in master data' });
  expectedIssues.push({ rule: 'duplicate_worker', workerKey: roster[2].iqama, detail: 'Same worker appears twice in the sheet' });

  // ── Render the PDF (landscape, all English) ──
  const { StandardFonts } = require('pdf-lib');
  const pdf = await PDFDocument.create();
  const helv  = await pdf.embedFont(StandardFonts.Helvetica);
  const helvB = await pdf.embedFont(StandardFonts.HelveticaBold);

  const page = pdf.addPage([842, 595]); // A4 landscape
  const en = (s, x, y, size, bold = false, color = rgb(0.1, 0.1, 0.1)) => page.drawText(s, { x, y, size, font: bold ? helvB : helv, color });

  // Title + sub.
  en('Monthly Attendance Sheet', 40, 560, 18, true, rgb(0.1, 0.33, 0.31));
  en(`${c.name}`, 40, 540, 11, true, rgb(0.2, 0.2, 0.2));
  en(`Plant: ${c.sites[0].name}`, 40, 525, 9, false, rgb(0.3, 0.3, 0.3));
  const monthStr = 'Month: November 2026';
  en(monthStr, 842 - 40 - helvB.widthOfTextAtSize(monthStr, 10), 540, 10, true, rgb(0.2, 0.2, 0.2));

  // Table geometry.
  const left = 40, top = 500, rowH = 22;
  const colName = 160, colIqama = 90;
  const dayW = (842 - 80 - colName - colIqama) / DAYS_IN_MONTH;
  const headerY = top;

  // Header row.
  page.drawRectangle({ x: left, y: headerY - rowH + 4, width: 842 - 80, height: rowH, color: rgb(0.1, 0.33, 0.31) });
  en('Worker Name', left + 6, headerY - 12, 10, true, rgb(1, 1, 1));
  en('Iqama ID', left + colName + 6, headerY - 12, 9, true, rgb(1, 1, 1));
  cal.forEach((d, i) => en(String(d.day), left + colName + colIqama + i * dayW + dayW / 2 - 3, headerY - 12, 7, true, rgb(1, 1, 1)));

  // Legend.
  en('Legend:  P = Present     A = Absent     (blank = off day)', left, headerY - rowH - 10, 9, false, rgb(0.3, 0.3, 0.3));

  // Body rows.
  marks.forEach((m, ri) => {
    const y = headerY - rowH - 24 - ri * rowH;
    if (ri % 2 === 0) page.drawRectangle({ x: left, y: y - 6, width: 842 - 80, height: rowH, color: rgb(0.96, 0.98, 0.98) });
    const w = m.worker;
    en(w.nameEn, left + 6, y, 10);
    en(w.iqama, left + colName + 6, y, 8);
    m.daily.forEach((d, i) => {
      const cx = left + colName + colIqama + i * dayW + dayW / 2 - 2;
      const col = d.mark === 'A' ? rgb(0.78, 0.15, 0.2) : rgb(0.15, 0.45, 0.3);
      if (d.mark) en(d.mark, cx, y, 7, true, col);
    });
  });

  // Signature + stamp area (text only — no handwriting image).
  en('Approved by: Plant HR Dept.', left, 40, 9, false, rgb(0.3, 0.3, 0.3));
  en('Signature: ____________________', 842 - 260, 40, 9, false, rgb(0.3, 0.3, 0.3));

  fs.writeFileSync(path.join(SAMPLES, 'factory-timesheet.pdf'), await pdf.save());

  truths['factory-timesheet.pdf'] = {
    file: 'factory-timesheet.pdf', clientId: c.id, site: c.sites[0].id, period: PERIOD,
    format: 'PDF — English headers, P/A marks', matchHints: ['factory', 'masani'],
    standardDailyHours: std, summaryRows, dailyRows, uncertain, expectedIssues,
  };
}

/* ════════════════════════════════════════════════════════════════════════════
   4) HOTEL — CSV, different column set again. Error: Rule 5 (OT over cap 30).
   ════════════════════════════════════════════════════════════════════════════ */
function genHotel() {
  const c = CLIENTS[3];
  const cal = monthDays(c).filter(d => d.working);
  const roster = workersOf(c.id).slice(0, 6);
  const std = c.standardDailyHours;

  const summaryRows = [], dailyRows = [], uncertain = [], expectedIssues = [];
  const lines = ['Employee,ID Number,Site,Date,Hours,Overtime,Remark'];

  const otWorker = roster[0].iqama; // Rule 5 target — heavy daily OT
  roster.forEach(w => {
    const daily = [];
    cal.forEach(d => {
      let reg = std, ot = 0, status = 'Present', remark = '';
      if (w.iqama === otWorker) ot = 3;                 // 3h OT every day → well over 30 cap
      else if (rand() < 0.22) ot = randInt(1, 2);
      if (rand() < 0.05) { status = 'Absent'; reg = 0; ot = 0; remark = 'Absent'; }
      lines.push(`${w.nameEn},${w.iqama},${c.sites[0].name},${d.date},${status === 'Present' ? reg : 0},${ot},${remark}`);
      daily.push({ date: d.date, status, regularHours: status === 'Present' ? reg : 0, otHours: ot, workerKey: w.iqama, nameEn: w.nameEn });
    });
    dailyRows.push(...daily);
    summaryRows.push(summarise(c, w, daily));
  });

  fs.writeFileSync(path.join(SAMPLES, 'hotel-timesheet.csv'), lines.join('\n'));

  const otTotal = summaryRows.find(s => s.workerKey === otWorker).otHours;
  uncertain.push({ workerKey: otWorker, field: 'otHours' });
  expectedIssues.push({ rule: 'ot_over_cap', workerKey: otWorker, detail: `OT ${otTotal}h exceeds client monthly cap of ${c.monthlyOtCap}h` });

  truths['hotel-timesheet.csv'] = {
    file: 'hotel-timesheet.csv', clientId: c.id, site: c.sites[0].id, period: PERIOD,
    format: 'CSV — Hours + Overtime columns', matchHints: ['hotel', 'diyafa'],
    summaryRows, dailyRows, uncertain, expectedIssues,
  };
}

// ── Main ──────────────────────────────────────────────────────────────────────
(async () => {
  genHospital();
  genContractor();
  await genFactory();
  genHotel();

  // Master data + reset snapshots.
  const allClients = [...CLIENTS, ...REAL_CLIENTS];
  fs.writeFileSync(path.join(DATA, 'ts-clients.json'), JSON.stringify(allClients, null, 2));
  fs.writeFileSync(path.join(DATA, 'ts-workers.json'), JSON.stringify(workers, null, 2));
  fs.writeFileSync(path.join(DATA, 'ts-submissions.json'), JSON.stringify([], null, 2));
  fs.writeFileSync(path.join(SEED_DIR, 'clients.json'), JSON.stringify(allClients, null, 2));
  fs.writeFileSync(path.join(SEED_DIR, 'workers.json'), JSON.stringify(workers, null, 2));

  // Ground truth files.
  Object.values(truths).forEach(t => fs.writeFileSync(path.join(TRUTH_DIR, t.file + '.truth.json'), JSON.stringify(t, null, 2)));

  console.log('✓ Seeded timesheet demo data');
  console.log(`  Clients: ${CLIENTS.length}  Workers: ${workers.length}  Period: ${PERIOD}`);
  console.log(`  Samples: ${fs.readdirSync(SAMPLES).join(', ')}`);
  Object.values(truths).forEach(t =>
    console.log(`  • ${t.file.padEnd(28)} rows=${t.summaryRows.length} issues=${t.expectedIssues.length}`));
})();
