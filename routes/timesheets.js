/* ============================================================
   Timesheet Validator — HTTP layer.
   Mounted at /unifiedwp/api/timesheets. Extraction + validation
   logic lives in utils/timesheetEngine.js.

   Roles: role 'client' = external Client Submitter (sees only their
   own company's submissions, can upload). Any other role = internal
   Timesheet Reviewer (sees all, can review/approve/return/export).
   ============================================================ */

const express = require('express');
const router  = express.Router();
const fs      = require('fs');
const path    = require('path');
const multer  = require('multer');
const xlsx    = require('xlsx');
const ExcelJS = require('exceljs');
const { v4: uuidv4 } = require('uuid');
const eng     = require('../utils/timesheetEngine');

const DATA     = path.join(__dirname, '..', 'data');
const DEMO     = path.join(__dirname, '..', 'demo-data', 'timesheets');
const UPLOADS  = path.join(__dirname, '..', 'uploads', 'timesheets');
if (!fs.existsSync(UPLOADS)) fs.mkdirSync(UPLOADS, { recursive: true });

const clientsPath = path.join(DATA, 'ts-clients.json');
const workersPath = path.join(DATA, 'ts-workers.json');
const subsPath    = path.join(DATA, 'ts-submissions.json');
const usersPath   = path.join(DATA, 'users.json');
const tasksPath   = path.join(DATA, 'tasks.json');

const readClients = () => JSON.parse(fs.readFileSync(clientsPath, 'utf8'));
const readWorkers = () => JSON.parse(fs.readFileSync(workersPath, 'utf8'));
const readSubs    = () => JSON.parse(fs.readFileSync(subsPath, 'utf8'));
const writeSubs   = d  => fs.writeFileSync(subsPath, JSON.stringify(d, null, 2));
const readUsers   = () => JSON.parse(fs.readFileSync(usersPath, 'utf8'));
const readTasks   = () => JSON.parse(fs.readFileSync(tasksPath, 'utf8'));
const writeTasks  = d  => fs.writeFileSync(tasksPath, JSON.stringify(d, null, 2));

const monthName = p => { const [y, m] = p.split('-'); return new Date(y, m - 1, 1).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' }); };

// On approval, hand the standardized timesheet to Finance as a payroll/invoicing
// task in the shared My Tasks hub (data/tasks.json). Idempotent per submission.
function createPayrollTask(sub, approver) {
  if (sub.payrollTaskId) return sub.payrollTaskId;
  const users = readUsers();
  const financeMgr = users.find(u => u.role === 'manager' && u.department === 'Finance') || users.find(u => u.role === 'manager') || users.find(u => u.role === 'admin');
  if (!financeMgr) return null;

  const reg = +sub.summaryRows.reduce((a, r) => a + (r.regularHours || 0), 0).toFixed(1);
  const ot  = +sub.summaryRows.reduce((a, r) => a + (r.otHours || 0), 0).toFixed(1);
  const workers = sub.summaryRows.length;
  const now = new Date().toISOString();
  const due = new Date(Date.now() + 3 * 86400000).toISOString();
  const task = {
    id: 'T' + uuidv4().split('-')[0].toUpperCase(),
    title: `Run payroll & invoicing — ${sub.clientName} (${monthName(sub.period)})`,
    description: `Timesheet for ${sub.clientName} (${monthName(sub.period)}) was reviewed and approved by ${approver.name}. ${workers} workers · ${reg} regular + ${ot} OT hours, standardized and validated against client rules. Download the Standardized Timesheet and process payroll + generate the client invoice.`,
    sourceSystem: 'Accounting',
    type: 'task',
    priority: ot > 0 ? 'high' : 'medium',
    status: 'pending',
    assignedTo: financeMgr.id,
    createdBy: approver.id,
    dueDate: due,
    createdAt: now,
    updatedAt: now,
    metadata: { timesheetSubmissionId: sub.id, clientId: sub.clientId, period: sub.period, kind: 'payroll' },
    history: [{ action: 'created', by: approver.id, at: now, note: 'Created from Timesheet Validator approval' }],
    comments: [],
    escalated: false,
    delegatedFrom: null,
  };
  const tasks = readTasks();
  tasks.push(task);
  writeTasks(tasks);
  return task.id;
}

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });

const requireAuth = (req, res, next) => {
  if (req.session && req.session.user) return next();
  res.status(401).json({ success: false, message: 'Unauthorized' });
};
const isClient       = u => u.role === 'client';
const requireInternal = (req, res, next) => {
  if (req.session?.user && !isClient(req.session.user)) return next();
  res.status(403).json({ success: false, message: 'Reviewer access only' });
};
const clientName = (id) => (readClients().find(c => c.id === id) || {}).name || id;

// In-memory holding area between /extract (receipt) and /submissions (persist).
const pending = new Map();

// ── Master data ───────────────────────────────────────────────────────────────
// GET /clients
router.get('/clients', requireAuth, (req, res) => {
  const u = req.session.user;
  let clients = readClients();
  if (isClient(u)) clients = clients.filter(c => c.id === u.clientId);
  res.json({ success: true, clients });
});

// GET /workers?clientId=  (reviewer master-data lookup)
router.get('/workers', requireInternal, (req, res) => {
  let workers = readWorkers();
  if (req.query.clientId) workers = workers.filter(w => w.clientId === req.query.clientId);
  res.json({ success: true, workers });
});

// ── Extraction (receipt, not yet persisted) ───────────────────────────────────
// POST /extract  (multipart: file; body: period, clientId?)
router.post('/extract', requireAuth, upload.single('file'), async (req, res) => {
  const u = req.session.user;
  if (!req.file) return res.status(400).json({ success: false, message: 'No file uploaded' });

  const clientId = isClient(u) ? u.clientId : (req.body.clientId || '');
  const client = readClients().find(c => c.id === clientId);
  if (!client) return res.status(400).json({ success: false, message: 'Unknown client' });

  const selectedPeriod = req.body.period || null;

  try {
    const ex = await eng.extract({ buffer: req.file.buffer, fileName: req.file.originalname, client, selectedPeriod });
    if (!ex.ok) return res.json({ success: true, ok: false, bounce: ex.bounce });

    // Persist the raw file so the reviewer can see the original later.
    const token = uuidv4();
    const storageName = `${token}__${req.file.originalname}`;
    fs.writeFileSync(path.join(UPLOADS, storageName), req.file.buffer);

    pending.set(token, { ex, storageName, clientId, fileName: req.file.originalname });
    // Expire the holding entry after 30 min.
    setTimeout(() => pending.delete(token), 30 * 60 * 1000).unref?.();

    res.json({
      success: true, ok: true, token,
      draft: {
        fileName: ex.fileName, format: ex.format, source: ex.source,
        period: ex.period, site: ex.site, overallConfidence: ex.overallConfidence,
        receipt: ex.receipt, summaryRows: ex.summaryRows, dailyRows: ex.dailyRows,
        rawKind: ex.rawKind, rawPreview: ex.rawPreview,
      },
    });
  } catch (e) {
    console.error('[timesheet] extract error', e);
    res.status(500).json({ success: false, message: 'Extraction failed: ' + e.message });
  }
});

// ── Submit (persist a submission from one or more extracted files) ─────────────
// POST /submissions  body: { period, tokens:[], clientId? }
router.post('/submissions', requireAuth, (req, res) => {
  const u = req.session.user;
  const tokens = Array.isArray(req.body.tokens) ? req.body.tokens : [];
  if (!tokens.length) return res.status(400).json({ success: false, message: 'No extracted files to submit' });

  const drafts = tokens.map(t => pending.get(t)).filter(Boolean);
  if (!drafts.length) return res.status(400).json({ success: false, message: 'Extraction expired — please re-upload the file(s).' });

  const clientId = isClient(u) ? u.clientId : (drafts[0].clientId);
  const client = readClients().find(c => c.id === clientId);
  if (!client) return res.status(400).json({ success: false, message: 'Unknown client' });

  // Merge rows across files.
  const summaryRows = [], dailyRows = [], files = [];
  drafts.forEach(d => {
    files.push({
      fileName: d.ex.fileName, format: d.ex.format, source: d.ex.source,
      storageName: d.storageName, rawKind: d.ex.rawKind, rawPreview: d.ex.rawPreview,
      rawText: d.ex.rawText, overallConfidence: d.ex.overallConfidence,
    });
    summaryRows.push(...d.ex.summaryRows);
    dailyRows.push(...d.ex.dailyRows);
  });

  const period = req.body.period || drafts[0].ex.period;
  const workers = readWorkers();
  const others = readSubs().filter(s => s.clientId !== clientId).map(s => ({ clientId: s.clientId, dailyRows: s.dailyRows }));
  const { issues, matches } = eng.validate(client, workers, summaryRows, dailyRows, others);

  const confs = files.map(f => f.overallConfidence);
  const overallConfidence = +(confs.reduce((a, b) => a + b, 0) / (confs.length || 1)).toFixed(3);

  const sub = {
    id: 'TS' + uuidv4().replace(/-/g, '').substring(0, 8).toUpperCase(),
    clientId, clientName: client.name, site: drafts[0].ex.site || client.sites[0].id,
    period, status: 'submitted',
    submittedBy: u.id, submittedByName: u.name, submittedAt: new Date().toISOString(),
    files, summaryRows, dailyRows,
    matches, issues, overallConfidence,
    reviewNote: '', reviewedBy: null, reviewedByName: null, reviewedAt: null,
    audit: [{ action: 'submitted', by: u.id, byName: u.name, at: new Date().toISOString(), note: `${files.length} file(s)` }],
  };

  const subs = readSubs();
  subs.push(sub);
  writeSubs(subs);
  tokens.forEach(t => pending.delete(t));

  res.json({ success: true, submission: { id: sub.id, status: sub.status, issueCount: issues.length } });
});

// ── Lists & detail ────────────────────────────────────────────────────────────
// GET /submissions   (lightweight list, role-filtered)
router.get('/submissions', requireAuth, (req, res) => {
  const u = req.session.user;
  let subs = readSubs();
  if (isClient(u)) subs = subs.filter(s => s.clientId === u.clientId);
  if (req.query.clientId) subs = subs.filter(s => s.clientId === req.query.clientId);
  if (req.query.period)   subs = subs.filter(s => s.period === req.query.period);
  if (req.query.status)   subs = subs.filter(s => s.status === req.query.status);

  const list = subs.map(s => ({
    id: s.id, clientId: s.clientId, clientName: s.clientName, site: s.site, period: s.period,
    status: s.status, fileCount: s.files.length, workerCount: s.summaryRows.length,
    issueCount: s.issues.length, overallConfidence: s.overallConfidence,
    submittedAt: s.submittedAt, submittedByName: s.submittedByName, reviewNote: s.reviewNote,
  })).sort((a, b) => new Date(b.submittedAt) - new Date(a.submittedAt));
  res.json({ success: true, submissions: list });
});

// GET /submissions/:id
router.get('/submissions/:id', requireAuth, (req, res) => {
  const u = req.session.user;
  const sub = readSubs().find(s => s.id === req.params.id);
  if (!sub) return res.status(404).json({ success: false, message: 'Not found' });
  if (isClient(u) && sub.clientId !== u.clientId) return res.status(403).json({ success: false, message: 'Forbidden' });
  const client = readClients().find(c => c.id === sub.clientId);
  res.json({ success: true, submission: sub, client });
});

// GET /submissions/:id/files/:idx/raw  — stream the original uploaded file
router.get('/submissions/:id/files/:idx/raw', requireAuth, (req, res) => {
  const u = req.session.user;
  const sub = readSubs().find(s => s.id === req.params.id);
  if (!sub) return res.status(404).send('Not found');
  if (isClient(u) && sub.clientId !== u.clientId) return res.status(403).send('Forbidden');
  const file = sub.files[Number(req.params.idx)];
  if (!file) return res.status(404).send('Not found');
  const fp = path.join(UPLOADS, file.storageName);
  if (!fs.existsSync(fp)) return res.status(404).send('File missing');
  const types = { PDF: 'application/pdf', CSV: 'text/csv', Excel: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
  res.setHeader('Content-Type', types[file.format] || 'application/octet-stream');
  res.setHeader('Content-Disposition', 'inline');   // render in the reviewer iframe, don't download
  res.sendFile(fp);
});

// ── Review actions (internal) ──────────────────────────────────────────────────
function findSub(id) { const subs = readSubs(); return { subs, idx: subs.findIndex(s => s.id === id) }; }

// PUT /submissions/:id/approve
router.put('/submissions/:id/approve', requireInternal, (req, res) => {
  const u = req.session.user;
  const { subs, idx } = findSub(req.params.id);
  if (idx === -1) return res.status(404).json({ success: false, message: 'Not found' });
  Object.assign(subs[idx], { status: 'approved', reviewedBy: u.id, reviewedByName: u.name, reviewedAt: new Date().toISOString(), reviewNote: req.body.note || '' });
  subs[idx].audit.push({ action: 'approved', by: u.id, byName: u.name, at: new Date().toISOString(), note: req.body.note || '' });
  const taskId = createPayrollTask(subs[idx], u);          // hand off to Finance
  if (taskId) subs[idx].payrollTaskId = taskId;
  subs[idx].audit.push({ action: 'sent_to_payroll', by: u.id, byName: u.name, at: new Date().toISOString(), note: `Payroll task ${taskId || '—'} created` });
  writeSubs(subs);
  res.json({ success: true, submission: subs[idx], payrollTaskId: taskId });
});

// PUT /submissions/:id/return   body: { comment }
router.put('/submissions/:id/return', requireInternal, (req, res) => {
  const u = req.session.user;
  const comment = (req.body.comment || '').trim();
  if (!comment) return res.status(400).json({ success: false, message: 'A comment is required to return a submission.' });
  const { subs, idx } = findSub(req.params.id);
  if (idx === -1) return res.status(404).json({ success: false, message: 'Not found' });
  Object.assign(subs[idx], { status: 'returned', reviewedBy: u.id, reviewedByName: u.name, reviewedAt: new Date().toISOString(), reviewNote: comment });
  subs[idx].audit.push({ action: 'returned', by: u.id, byName: u.name, at: new Date().toISOString(), note: comment });
  writeSubs(subs);
  res.json({ success: true, submission: subs[idx] });
});

// POST /submissions/bulk-approve   body: { ids:[] }  — only zero-issue submissions
router.post('/submissions/bulk-approve', requireInternal, (req, res) => {
  const u = req.session.user;
  const ids = Array.isArray(req.body.ids) ? req.body.ids : [];
  const subs = readSubs();
  let count = 0;
  ids.forEach(id => {
    const s = subs.find(x => x.id === id);
    if (s && s.status !== 'approved' && s.issues.length === 0) {
      Object.assign(s, { status: 'approved', reviewedBy: u.id, reviewedByName: u.name, reviewedAt: new Date().toISOString() });
      s.audit.push({ action: 'approved', by: u.id, byName: u.name, at: new Date().toISOString(), note: 'Bulk approval (no issues)' });
      const tid = createPayrollTask(s, u);
      if (tid) s.payrollTaskId = tid;
      count++;
    }
  });
  writeSubs(subs);
  res.json({ success: true, approved: count });
});

// PUT /submissions/:id/rows   — inline edit with audit trail, then re-validate
// body: { scope:'summary'|'daily', workerKey, date?, field, value }
router.put('/submissions/:id/rows', requireInternal, (req, res) => {
  const u = req.session.user;
  const { scope, workerKey, date, field } = req.body;
  let value = req.body.value;
  const { subs, idx } = findSub(req.params.id);
  if (idx === -1) return res.status(404).json({ success: false, message: 'Not found' });
  const sub = subs[idx];

  const rows = scope === 'daily' ? sub.dailyRows : sub.summaryRows;
  const row = rows.find(r => r.workerKey === workerKey && (scope !== 'daily' || r.date === date));
  if (!row) return res.status(404).json({ success: false, message: 'Row not found' });

  const numeric = ['regularHours', 'otHours', 'daysWorked', 'absenceDays', 'leaveDays'].includes(field);
  if (numeric) value = Number(value) || 0;
  const aiValue = row[field];
  row[field] = value;
  row._conf = row._conf || {};
  row._conf[field] = 1.0;  // human-verified
  if (row._derived && row._derived[field]) delete row._derived[field];  // now a human-entered value, not calculated

  // If a daily cell changed, re-derive that worker's summary totals.
  if (scope === 'daily') {
    const summ = eng.summariseDaily(sub.dailyRows.filter(d => d.workerKey === workerKey));
    const s = sub.summaryRows.find(r => r.workerKey === workerKey);
    if (s && summ[0]) Object.assign(s, { daysWorked: summ[0].daysWorked, regularHours: summ[0].regularHours, otHours: summ[0].otHours, absenceDays: summ[0].absenceDays, leaveDays: summ[0].leaveDays });
  }

  sub.audit.push({ action: 'edit', by: u.id, byName: u.name, at: new Date().toISOString(),
    scope, workerKey, date: date || null, field, aiValue, newValue: value });

  // Re-run validation.
  const client = readClients().find(c => c.id === sub.clientId);
  const others = readSubs().filter(s => s.clientId !== sub.clientId && s.id !== sub.id).map(s => ({ clientId: s.clientId, dailyRows: s.dailyRows }));
  const { issues } = eng.validate(client, readWorkers(), sub.summaryRows, sub.dailyRows, others);
  sub.issues = issues;

  writeSubs(subs);
  res.json({ success: true, submission: sub });
});

// ── Dashboard ───────────────────────────────────────────────────────────────
// GET /dashboard?month=YYYY-MM
router.get('/dashboard', requireInternal, (req, res) => {
  const month = req.query.month;
  const clients = readClients();
  const subs = readSubs().filter(s => !month || s.period === month);

  const rows = clients.map(c => {
    const mine = subs.filter(s => s.clientId === c.id);
    let status = 'Not Submitted';
    if (mine.length) {
      if (mine.every(s => s.status === 'approved')) status = 'Approved';
      else if (mine.some(s => s.status === 'returned')) status = 'Returned';
      else if (mine.some(s => s.issues.length > 0)) status = 'Needs Review';
      else status = 'Submitted';
    }
    const totalReg = mine.reduce((a, s) => a + s.summaryRows.reduce((x, r) => x + (r.regularHours != null ? r.regularHours : (r.daysWorked || 0)), 0), 0);
    const totalOt  = mine.reduce((a, s) => a + s.summaryRows.reduce((x, r) => x + (r.otHours || 0), 0), 0);
    const openIssues = mine.filter(s => s.status !== 'approved').reduce((a, s) => a + s.issues.length, 0);
    const workers = mine.reduce((a, s) => a + s.summaryRows.length, 0);
    const confs = mine.map(s => s.overallConfidence).filter(x => typeof x === 'number');
    const confidence = confs.length ? +(confs.reduce((a, b) => a + b, 0) / confs.length).toFixed(3) : null;
    return { clientId: c.id, clientName: c.name, type: c.type, status,
      submissionId: mine[0]?.id || null, totalRegular: +totalReg.toFixed(1), totalOt: +totalOt.toFixed(1), openIssues, workers, confidence };
  });
  res.json({ success: true, month, rows });
});

// ── Export standardized Excel — branded, styled (ExcelJS) ─────────────────────
const SUMMARY_HEAD = ['Client', 'Site', 'Period', 'Worker ID', 'Worker Name', 'Days Worked', 'Regular Hours', 'OT Hours', 'Absence Days', 'Leave Days'];
const DAILY_HEAD   = ['Client', 'Site', 'Date', 'Worker ID', 'Worker Name', 'Regular Hours', 'OT Hours', 'Status', 'Notes'];
const nameOfRow = r => r.name || r.nameEn || r.nameAr || '';

const XL = { brand: 'FF198D87', dark: 'FF0E5C59', muted: 'FF5A8280', line: 'FFD6EEEC', zebra: 'FFF4FBFA', head: 'FFFFFFFF', totalFill: 'FFEAF7F5' };
const thin = { style: 'thin', color: { argb: XL.line } };
const bordered = { top: thin, left: thin, bottom: thin, right: thin };

function titleBlock(ws, title, subtitle, nCols) {
  ws.mergeCells(1, 1, 1, nCols);
  Object.assign(ws.getCell(1, 1), { value: title, font: { bold: true, size: 16, color: { argb: XL.dark } }, alignment: { vertical: 'middle' } });
  ws.getRow(1).height = 26;
  ws.mergeCells(2, 1, 2, nCols);
  Object.assign(ws.getCell(2, 1), { value: subtitle, font: { size: 10, color: { argb: XL.muted } } });
}

function headerRow(ws, rowNum, headers) {
  const r = ws.getRow(rowNum); r.height = 22;
  headers.forEach((h, i) => {
    const c = r.getCell(i + 1);
    c.value = h;
    c.font = { bold: true, color: { argb: XL.head }, size: 11 };
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: XL.brand } };
    c.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    c.border = bordered;
  });
  ws.autoFilter = { from: { row: rowNum, column: 1 }, to: { row: rowNum, column: headers.length } };
}

function styleDataRow(ws, rowNum, nCols, numFromCol, zebra) {
  const r = ws.getRow(rowNum);
  for (let i = 1; i <= nCols; i++) {
    const c = r.getCell(i);
    c.border = bordered;
    if (i >= numFromCol) { c.numFmt = '0.##'; c.alignment = { horizontal: 'center' }; }
    if (zebra) c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: XL.zebra } };
  }
  r.getCell(4).font = { name: 'Consolas', size: 10 };
}

// Mark a cell whose value we calculated rather than read from the source sheet.
function markDerived(cell, note) {
  cell.font = Object.assign({}, cell.font, { italic: true, color: { argb: XL.brand } });
  cell.note = { texts: [{ text: note }] };
}

function buildSummarySheet(wb, subs, period) {
  const ws = wb.addWorksheet('Summary', { views: [{ state: 'frozen', ySplit: 4 }] });
  ws.columns = [{ width: 26 }, { width: 10 }, { width: 11 }, { width: 15 }, { width: 32 }, { width: 11 }, { width: 13 }, { width: 10 }, { width: 11 }, { width: 10 }];
  const title = subs.length === 1 ? `Standardized Timesheet — ${subs[0].clientName}` : 'Standardized Timesheets';
  const genDate = new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
  titleBlock(ws, title, `Period: ${period ? monthName(period) : 'All months'}   ·   Generated ${genDate}   ·   Unified Workspace`, SUMMARY_HEAD.length);
  // Absence/leave keep the source's native unit — label the column to match (don't convert).
  const unitLabel = (valField, unitField, fallback) => {
    const units = new Set();
    subs.forEach(sub => sub.summaryRows.forEach(row => { if (row[valField] != null) units.add(row[unitField] === 'hours' ? 'Hours' : 'Days'); }));
    return units.size === 1 ? `${fallback} ${[...units][0]}` : fallback;
  };
  const head = SUMMARY_HEAD.slice();
  head[8] = unitLabel('absenceDays', 'absenceUnit', 'Absence');   // "Absence Days" | "Absence Hours"
  head[9] = unitLabel('leaveDays', 'leaveUnit', 'Leave');         // "Leave Days"   | "Leave Hours"
  headerRow(ws, 4, head);

  let r = 5; const tot = { d: 0, reg: 0, ot: 0, ab: 0, lv: 0 }; let hasDays = false, hasHours = false;
  subs.forEach(sub => sub.summaryRows.forEach(row => {
    if (row.daysWorked != null) hasDays = true;
    if (row.regularHours != null) hasHours = true;
    ws.getRow(r).values = [sub.clientName, sub.site, sub.period, row.workerKey, nameOfRow(row), row.daysWorked ?? null, row.regularHours ?? null, row.otHours ?? null, row.absenceDays ?? null, row.leaveDays ?? null];
    styleDataRow(ws, r, SUMMARY_HEAD.length, 6, r % 2 === 0);
    // Flag values we calculated (not reported in the source) — italic + a cell note.
    const std = row._std || 8;
    if (row._derived?.daysWorked)   markDerived(ws.getCell(r, 6), `Calculated: ${row.regularHours} hrs ÷ ${std} h/day (not in source)`);
    if (row._derived?.regularHours) markDerived(ws.getCell(r, 7), `Calculated: ${row.daysWorked} days × ${std} h/day (not in source)`);
    tot.d += row.daysWorked || 0; tot.reg += row.regularHours || 0; tot.ot += row.otHours || 0; tot.ab += row.absenceDays || 0; tot.lv += row.leaveDays || 0;
    r++;
  }));
  const tr = ws.getRow(r);
  tr.values = ['', '', '', '', 'TOTAL', hasDays ? +tot.d.toFixed(1) : null, hasHours ? +tot.reg.toFixed(1) : null, +tot.ot.toFixed(2), +tot.ab.toFixed(1), +tot.lv.toFixed(1)];
  for (let i = 1; i <= SUMMARY_HEAD.length; i++) {
    const c = tr.getCell(i);
    c.font = { bold: true, color: { argb: XL.dark } };
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: XL.totalFill } };
    c.border = { top: { style: 'medium', color: { argb: XL.brand } }, bottom: thin, left: thin, right: thin };
    if (i >= 6) { c.numFmt = '0.##'; c.alignment = { horizontal: 'center' }; }
  }
  tr.getCell(5).alignment = { horizontal: 'right' };
}

function buildDailySheet(wb, subs) {
  const ws = wb.addWorksheet('Daily Detail', { views: [{ state: 'frozen', ySplit: 4 }] });
  ws.columns = [{ width: 26 }, { width: 10 }, { width: 12 }, { width: 15 }, { width: 32 }, { width: 12 }, { width: 10 }, { width: 11 }, { width: 24 }];
  titleBlock(ws, 'Daily Detail', 'One row per worker per day', DAILY_HEAD.length);
  headerRow(ws, 4, DAILY_HEAD);
  const statusColor = { Present: 'FF1A9E6A', Absent: 'FFDC3545', Leave: 'FFE6A817', Holiday: 'FF0D7BB5', Off: 'FF8AABAA' };
  let r = 5;
  subs.forEach(sub => sub.dailyRows.forEach(row => {
    ws.getRow(r).values = [sub.clientName, sub.site, row.date, row.workerKey, nameOfRow(row), row.regularHours || 0, row.otHours || 0, row.status || '', row.notes || ''];
    const dr = ws.getRow(r);
    for (let i = 1; i <= DAILY_HEAD.length; i++) {
      const c = dr.getCell(i);
      c.border = bordered;
      if (i === 6 || i === 7) { c.numFmt = '0.##'; c.alignment = { horizontal: 'center' }; }
      if (r % 2 === 0) c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: XL.zebra } };
    }
    dr.getCell(4).font = { name: 'Consolas', size: 10 };
    const sc = statusColor[row.status];
    if (sc) { dr.getCell(8).font = { bold: true, color: { argb: sc } }; dr.getCell(8).alignment = { horizontal: 'center' }; }
    r++;
  }));
}

async function sendStyledWorkbook(res, filename, subs, period) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Unified Workspace'; wb.created = new Date();
  buildSummarySheet(wb, subs, period);
  if (subs.some(s => s.dailyRows && s.dailyRows.length)) buildDailySheet(wb, subs);
  const buf = await wb.xlsx.writeBuffer();
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(Buffer.from(buf));
}

// Per-submission unified Excel — reviewer (any) or the owning client.
router.get('/submissions/:id/export', requireAuth, async (req, res) => {
  const u = req.session.user;
  const sub = readSubs().find(s => s.id === req.params.id);
  if (!sub) return res.status(404).json({ success: false, message: 'Not found' });
  if (isClient(u) && sub.clientId !== u.clientId) return res.status(403).json({ success: false, message: 'Forbidden' });
  await sendStyledWorkbook(res, `timesheet_${sub.clientId}_${sub.period}.xlsx`, [sub], sub.period);
});

// Bulk unified Excel — every submission for a month in one workbook (reviewer only).
router.get('/export-all', requireInternal, async (req, res) => {
  const month = req.query.month;
  let subs = readSubs();
  if (month) subs = subs.filter(s => s.period === month);
  if (!subs.length) return res.status(404).json({ success: false, message: 'No submissions to export for this month.' });
  await sendStyledWorkbook(res, `timesheets_all_${month || 'all'}.xlsx`, subs, month);
});

// ── Mocked downstream actions (demo only — no real integration) ────────────────
router.post('/submissions/:id/send-payroll', requireInternal, (req, res) => {
  const u = req.session.user;
  const { subs, idx } = findSub(req.params.id);
  if (idx === -1) return res.status(404).json({ success: false, message: 'Not found' });
  if (subs[idx].status !== 'approved') return res.status(400).json({ success: false, message: 'Approve the submission before sending to payroll.' });
  subs[idx].audit.push({ action: 'sent_to_payroll', by: u.id, byName: u.name, at: new Date().toISOString() });
  writeSubs(subs);
  const ref = 'PAY-' + subs[idx].period.replace('-', '') + '-' + subs[idx].id.slice(2, 6);
  res.json({ success: true, reference: ref, message: 'Standardized hours sent to Payroll (demo).' });
});

router.post('/submissions/:id/generate-invoice', requireInternal, (req, res) => {
  const u = req.session.user;
  const { subs, idx } = findSub(req.params.id);
  if (idx === -1) return res.status(404).json({ success: false, message: 'Not found' });
  if (subs[idx].status !== 'approved') return res.status(400).json({ success: false, message: 'Approve the submission before generating an invoice.' });
  subs[idx].audit.push({ action: 'invoice_draft', by: u.id, byName: u.name, at: new Date().toISOString() });
  writeSubs(subs);
  const ref = 'INV-DRAFT-' + subs[idx].period.replace('-', '') + '-' + subs[idx].id.slice(2, 6);
  res.json({ success: true, reference: ref, message: 'Draft invoice generated from approved hours (demo).' });
});

// ── Demo reset (internal) ──────────────────────────────────────────────────────
router.post('/reset-demo', requireInternal, (req, res) => {
  const seed = path.join(DEMO, '_seed');
  if (fs.existsSync(path.join(seed, 'clients.json'))) fs.copyFileSync(path.join(seed, 'clients.json'), clientsPath);
  if (fs.existsSync(path.join(seed, 'workers.json'))) fs.copyFileSync(path.join(seed, 'workers.json'), workersPath);
  writeSubs([]);
  // Remove payroll tasks this module raised in the shared My Tasks hub.
  try { writeTasks(readTasks().filter(t => !(t.metadata && t.metadata.kind === 'payroll'))); } catch {}
  // Clear uploaded originals.
  if (fs.existsSync(UPLOADS)) fs.readdirSync(UPLOADS).forEach(f => { try { fs.unlinkSync(path.join(UPLOADS, f)); } catch {} });
  pending.clear();
  res.json({ success: true, message: 'Timesheet demo data reset.' });
});

module.exports = router;
