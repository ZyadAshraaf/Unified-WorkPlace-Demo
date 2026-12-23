/* ── Timesheet Validator Controller ───────────────────────────
   Role-aware single page:
     role 'client'   → upload portal + own submissions
     everyone else   → reviewer queue / split review / dashboard
   ───────────────────────────────────────────────────────────── */

const TS = '/api/timesheets';
let ME = null;
let CLIENTS = [];

document.addEventListener('DOMContentLoaded', async () => {
  await Layout.init('timesheet-validator');
  ME = Layout.user;
  if (!ME) return;
  if (ME.role === 'client') { document.getElementById('clientApp').classList.remove('d-none'); initClient(); }
  else { document.getElementById('reviewerApp').classList.remove('d-none'); initReviewer(); }
});

/* ════════════════════════ util ════════════════════════ */
const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const fmtDate = iso => iso ? new Date(iso).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : '—';
const monthLabel = p => { if (!p) return '—'; const [y, m] = p.split('-'); return new Date(y, m - 1, 1).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' }); };
const statusPill = s => {
  const map = { submitted: ['submitted', 'Submitted'], approved: ['approved', 'Approved'], returned: ['returned', 'Returned'], under_review: ['under_review', 'Under Review'] };
  const [cls, label] = map[s] || ['notsub', s];
  return `<span class="pill ${cls}"><span class="pdot"></span>${label}</span>`;
};
const needsPill = () => '<span class="pill needs"><span class="pdot"></span>Needs Review</span>';

/* Client-type visual identity (icon + accent colour) */
const CLIENT_META = {
  hospital:   { icon: 'bi-hospital',            accent: '#0D7BB5' },
  contractor: { icon: 'bi-bricks',              accent: '#E6762B' },
  factory:    { icon: 'bi-gear-wide-connected', accent: '#6F42C1' },
  hotel:      { icon: 'bi-building-fill',        accent: '#198D87' },
  manpower:   { icon: 'bi-people-fill',          accent: '#5B6B8C' },
};
const clientMeta = t => CLIENT_META[t] || { icon: 'bi-building', accent: '#5A8280' };
const clientAvatar = (type, size = 38) => {
  const m = clientMeta(type);
  return `<span class="cl-ava" style="--acc:${m.accent};width:${size}px;height:${size}px"><i class="bi ${m.icon}"></i></span>`;
};
const clientTypeOf = id => (CLIENTS.find(c => c.id === id) || {}).type;
const confMeter = pct => {
  const c = pct >= 90 ? 'hi' : pct >= 75 ? 'mid' : 'lo';
  return `<span class="meter ${c}"><span class="meter-fill" style="width:${pct}%"></span></span><span class="meter-val">${pct}%</span>`;
};
let _ringSeq = 0;
function ringSvg(pct, size = 46) {
  const r = (size - 8) / 2, c = 2 * Math.PI * r, off = c * (1 - pct / 100), id = 'rg' + (++_ringSeq);
  return `<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" class="cring">
    <circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="var(--color-border-light)" stroke-width="6"/>
    <circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="url(#${id})" stroke-width="6" stroke-linecap="round" stroke-dasharray="${c.toFixed(1)}" stroke-dashoffset="${off.toFixed(1)}" transform="rotate(-90 ${size / 2} ${size / 2})"/>
    <defs><linearGradient id="${id}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="var(--color-primary)"/><stop offset="1" stop-color="var(--color-success)"/></linearGradient></defs>
    <text x="50%" y="51%" text-anchor="middle" dominant-baseline="central" font-size="${Math.round(size * 0.3)}" font-weight="800" fill="var(--color-primary-dark)">${pct}</text>
  </svg>`;
}

/* ════════════════════════════════════════════════════════════
   CLIENT PORTAL
   ════════════════════════════════════════════════════════════ */
let draftFiles = [];   // { uid, file, status, token, draft, bounce, _skip }
const sleep = ms => new Promise(r => setTimeout(r, ms));
const fmtBytes = b => b < 1024 ? b + ' B' : b < 1048576 ? (b / 1024).toFixed(0) + ' KB' : (b / 1048576).toFixed(1) + ' MB';

function initClient() {
  const zone = document.getElementById('uploadZone'), input = document.getElementById('fileInput');
  zone.addEventListener('click', () => input.click());
  zone.addEventListener('dragover', e => { e.preventDefault(); zone.classList.add('drag-over'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('drag-over'));
  zone.addEventListener('drop', e => { e.preventDefault(); zone.classList.remove('drag-over'); addFiles(e.dataTransfer.files); });
  input.addEventListener('change', () => { addFiles(input.files); input.value = ''; });
  document.getElementById('btnSubmitTs').addEventListener('click', submitTimesheet);
  loadClientSubs();
}

const fileListEl = () => document.getElementById('fileList');

function addFiles(fileList) {
  [...fileList].forEach(f => {
    const uid = 'f' + Date.now() + Math.random().toString(36).slice(2, 6);
    const entry = { uid, file: f, status: 'processing', token: null, draft: null, bounce: null };
    draftFiles.push(entry);
    buildCardShell(entry);
    processFile(entry);
  });
}

function buildCardShell(e) {
  const isPdf = e.file.name.toLowerCase().endsWith('.pdf');
  const el = document.createElement('div');
  el.className = 'fcard glass'; el.id = 'fc-' + e.uid;
  el.innerHTML = `
    <div class="fcard-top">
      <i class="bi ${isPdf ? 'bi-file-earmark-pdf' : 'bi-file-earmark-spreadsheet'} fcard-ic"></i>
      <div class="fcard-name">${esc(e.file.name)}</div>
      <span class="src-chip ai" id="chip-${e.uid}" style="display:none"></span>
      <button class="fcard-x" title="Remove"><i class="bi bi-x-lg"></i></button>
    </div>
    <div class="xtract" id="con-${e.uid}">
      <div class="xtract-aurora"></div>
      <div class="xtract-inner">
        <div class="xtract-head">
          <div class="xtract-core"><i class="bi bi-cpu"></i></div>
          <div style="flex:1;min-width:0">
            <div class="xtract-title">AI reading <b>${esc(e.file.name)}</b></div>
            <div class="xtract-status" id="status-${e.uid}">preparing…</div>
          </div>
          <div class="xtract-pct" id="pct-${e.uid}">0%</div>
          <span class="skip-link" id="skip-${e.uid}">skip ›</span>
        </div>
        <div class="xtract-pb"><div id="pb-${e.uid}"></div></div>
        <div class="roster-head"><span>Workers found</span><span id="rcount-${e.uid}">—</span></div>
        <div class="roster" id="roster-${e.uid}"></div>
        <div class="kpis" id="kpis-${e.uid}"></div>
      </div>
    </div>
    <div id="bo-${e.uid}"></div>`;
  el.querySelector('.fcard-x').addEventListener('click', () => { draftFiles = draftFiles.filter(x => x.uid !== e.uid); el.remove(); updateSubmitBtn(); });
  el.querySelector('#skip-' + e.uid).addEventListener('click', () => { e._skip = true; });
  fileListEl().appendChild(el);
}

function setStatus(uid, text, done) {
  const el = document.getElementById('status-' + uid);
  if (!el) return;
  el.innerHTML = (done ? '<i class="bi bi-check-circle-fill" style="color:var(--color-success)"></i> ' : '') + text;
  el.classList.toggle('done', !!done);
}

function animatePb(uid, target, ms) {
  const pb = document.getElementById('pb-' + uid), pct = document.getElementById('pct-' + uid);
  if (!pb) return;
  pb.style.transition = `width ${ms}ms cubic-bezier(.2,.7,.3,1)`;
  pb.style.width = target + '%';
  const from = parseInt(pct.textContent) || 0, st = performance.now();
  (function tick(now) { const p = Math.min(1, (now - st) / ms); pct.textContent = Math.round(from + (target - from) * p) + '%'; if (p < 1) requestAnimationFrame(tick); })(st);
}

async function doExtract(entry) {
  const period = document.getElementById('periodInput').value;
  const fd = new FormData(); fd.append('file', entry.file); fd.append('period', period);
  try {
    const r = await fetch('/unifiedwp' + TS + '/extract', { method: 'POST', body: fd, credentials: 'include' });
    if (r.status === 401) { location.href = '/unifiedwp/login'; return null; }
    return await r.json();
  } catch (e) { return { success: false, message: 'Network error while reading the file.' }; }
}

async function processFile(entry) {
  const uid = entry.uid;
  const fetchP = doExtract(entry);   // runs in parallel with the intro animation
  const pace = ms => sleep(entry._skip ? 20 : ms);

  setStatus(uid, 'decoding document…'); animatePb(uid, 16, 450);
  await pace(450);
  setStatus(uid, 'scanning structure &amp; headers…'); animatePb(uid, 32, 450);
  await pace(450);

  const res = await fetchP;
  if (!res || !res.success) { showBounce(entry, { message: res?.message || 'Extraction failed.' }); return; }
  if (!res.ok) { showBounce(entry, res.bounce); return; }

  entry.draft = res.draft; entry.token = res.token; entry.status = 'done';
  const d = res.draft;

  setStatus(uid, `layout detected: <b>${esc(layoutLabel(d))}</b>`); animatePb(uid, 46, 400);
  await pace(450);
  if (isPAsource(d)) { setStatus(uid, 'converting Present / Absent → hours'); await pace(500); }
  setStatus(uid, 'extracting &amp; matching workers to master data…');
  await revealWorkers(entry);                       // lists EVERY worker
  setStatus(uid, 'aggregating monthly totals…'); animatePb(uid, 100, 500);
  await pace(400);
  setStatus(uid, 'extraction complete', true);
  finishCard(entry);
  updateSubmitBtn();
}

/* Reveal the full worker roster, one chip at a time (proves all were read). */
async function revealWorkers(entry) {
  const uid = entry.uid, rows = entry.draft.summaryRows, total = rows.length;
  const CAP = 40;   // show up to 40 chips for large rosters, then "+N more"
  const roster = document.getElementById('roster-' + uid), countEl = document.getElementById('rcount-' + uid);
  countEl.textContent = '0 / ' + total;
  const shown = Math.min(total, CAP);
  for (let i = 0; i < total; i++) {
    if (i < CAP) roster.appendChild(workerChip(rows[i]));
    countEl.textContent = (i + 1) + ' / ' + total;
    animatePb(uid, 46 + Math.round(48 * (i + 1) / total), 120);
    if (!entry._skip && i < CAP) await sleep(Math.max(40, Math.min(130, 1200 / shown)));
  }
  if (total > CAP) {
    const more = document.createElement('span');
    more.className = 'wchip'; more.style.opacity = '.7';
    more.innerHTML = `<span class="av">+</span>${total - CAP} more`;
    roster.appendChild(more);
  }
}

function workerChip(s) {
  const name = s.name || s.nameEn || s.nameAr || s.workerKey;
  const init = (String(name).trim()[0] || '?').toUpperCase();
  const dot = avgConf(s._conf) < 0.75 ? 'y' : 'g';
  const el = document.createElement('span');
  el.className = 'wchip';
  el.innerHTML = `<span class="av">${esc(init)}</span>${esc(name)}<span class="cdot ${dot}" title="confidence"></span>`;
  return el;
}

function layoutLabel(d) {
  if (d.rawKind === 'pdf') return 'tabular PDF, attendance marks';
  const hdr = (d.rawPreview || []).find(row => row.some(c => /name|iqama|employee|\bid\b/i.test(String(c)))) || [];
  const dayCols = hdr.filter(c => /^\d{1,2}$/.test(String(c).trim())).length;
  if (dayCols >= 10) return 'spreadsheet — days as columns';
  if (hdr.some(c => /date/i.test(String(c)))) return 'spreadsheet — one row per day';
  return 'delimited columns (CSV)';
}
const isPAsource = d => d.rawKind === 'pdf' || d.format === 'PDF';

function finishCard(entry) {
  const uid = entry.uid;
  const chip = document.getElementById('chip-' + uid);
  if (chip) { chip.style.display = ''; chip.className = 'src-chip ' + entry.draft.source; chip.innerHTML = entry.draft.source === 'ai' ? '<i class="bi bi-cpu"></i>AI read' : '<i class="bi bi-shield-check"></i>AI (verified)'; }
  const r = entry.draft.receipt;
  const k = document.getElementById('kpis-' + uid);
  k.innerHTML = `
    <div class="kpi"><div class="counter" data-to="${r.workers}">0</div><div class="counter-lbl">Workers</div></div>
    <div class="kpi"><div class="counter" data-to="${Math.round(r.regular != null ? r.regular : (r.regularHours || 0))}">0</div><div class="counter-lbl">Regular ${r.regularUnit === 'days' ? 'days' : 'hrs'}</div></div>
    <div class="kpi"><div class="counter" data-to="${Math.round(r.otHours)}">0</div><div class="counter-lbl">OT hrs</div></div>
    <div class="kpi"><div class="counter-period">${monthLabel(entry.draft.period)}</div><div class="counter-lbl">Period</div></div>`;
  k.classList.add('show');
  k.querySelectorAll('.counter').forEach(animateCount);
}

function animateCount(el) {
  const to = +el.dataset.to, dur = 850, st = performance.now();
  (function tick(now) { const p = Math.min(1, (now - st) / dur); el.textContent = Math.round(to * (1 - Math.pow(1 - p, 3))).toLocaleString(); if (p < 1) requestAnimationFrame(tick); })(st);
}

function avgConf(c) { if (!c) return 1; const v = Object.values(c); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : 1; }

function showBounce(entry, bounce) {
  entry.status = 'bounced'; entry.bounce = bounce;
  const x = document.getElementById('con-' + entry.uid); if (x) x.style.display = 'none';
  document.getElementById('bo-' + entry.uid).innerHTML = `<div class="bounce show"><i class="bi bi-exclamation-octagon-fill" style="font-size:16px"></i><div><strong>Can't accept this file.</strong><br>${esc(bounce.message || '')}</div></div>`;
  updateSubmitBtn();
}

function updateSubmitBtn() {
  document.getElementById('btnSubmitTs').disabled = draftFiles.filter(e => e.status === 'done').length === 0;
}

async function submitTimesheet() {
  const btn = document.getElementById('btnSubmitTs');
  const tokens = draftFiles.filter(e => e.status === 'done').map(e => e.token);
  if (!tokens.length) return;
  btn.disabled = true; btn.innerHTML = '<span class="spinner-border spinner-border-sm me-2"></span>Submitting...';
  const data = await API.post(TS + '/submissions', { period: document.getElementById('periodInput').value, tokens });
  btn.innerHTML = '<i class="bi bi-send-check me-2"></i>Submit to Reviewer';
  if (data?.success) {
    UI.toast('Timesheet submitted for review', 'success');
    draftFiles = []; fileListEl().innerHTML = ''; updateSubmitBtn();
    loadClientSubs();
  } else { btn.disabled = false; UI.toast(data?.message || 'Could not submit', 'danger'); }
}

async function loadClientSubs() {
  const data = await API.get(TS + '/submissions');
  const body = document.getElementById('clientSubsBody');
  const subs = data?.submissions || [];
  if (!subs.length) { body.innerHTML = '<div class="empty"><i class="bi bi-inbox"></i>No submissions yet. Upload a timesheet above to get started.</div>'; return; }
  body.innerHTML = '<div class="scards">' + subs.map(s => {
    const underReview = s.status === 'submitted' && s.issueCount;
    const cls = s.status === 'approved' ? 'approved' : s.status === 'returned' ? 'returned' : underReview ? 'needs' : 'submitted';
    const pill = underReview ? '<span class="pill under_review"><span class="pdot"></span>Under Review</span>' : statusPill(s.status);
    const conf = Math.round((s.overallConfidence || 0) * 100);
    return `<div class="scard st-${cls}">
      <div class="scard-ring">${ringSvg(conf, 54)}<div class="scard-ring-lbl">AI read</div></div>
      <div class="scard-main">
        <div class="scard-month">${monthLabel(s.period)}</div>
        <div class="scard-meta"><span><i class="bi bi-file-earmark-text"></i> ${s.fileCount} file(s)</span><span>·</span><span><i class="bi bi-people"></i> ${s.workerCount} workers</span></div>
        ${s.reviewNote ? `<div class="scard-note"><i class="bi bi-chat-left-quote-fill"></i><span>${esc(s.reviewNote)}</span></div>` : ''}
      </div>
      <div class="scard-side">${pill}<div class="scard-date">${fmtDate(s.submittedAt)}</div>
        <a class="scard-dl" href="/unifiedwp${TS}/submissions/${s.id}/export" download="timesheet_${s.period}.xlsx" title="Download your timesheet in the standardized format"><i class="bi bi-file-earmark-excel"></i>Standardized Timesheet</a>
      </div>
    </div>`;
  }).join('') + '</div>';
}

/* ════════════════════════════════════════════════════════════
   REVIEWER
   ════════════════════════════════════════════════════════════ */
let CURRENT = null;   // current submission in review

async function initReviewer() {
  const cd = await API.get(TS + '/clients');
  CLIENTS = cd?.clients || [];
  const sel = document.getElementById('fltClient');
  CLIENTS.forEach(c => sel.insertAdjacentHTML('beforeend', `<option value="${c.id}">${esc(c.name)}</option>`));

  document.querySelectorAll('.ts-tab').forEach(t => t.addEventListener('click', () => switchTab(t.dataset.tab)));
  ['fltClient', 'fltMonth', 'fltStatus'].forEach(id => document.getElementById(id).addEventListener('change', loadQueue));
  document.getElementById('btnBulkApprove').addEventListener('click', bulkApprove);
  document.getElementById('btnResetDemo').addEventListener('click', async () => {
    if (!confirm('Reset all timesheet submissions and restore demo clients/workers?')) return;
    const data = await API.post(TS + '/reset-demo', {});
    if (data?.success) { UI.toast('Demo data reset', 'success'); loadQueue(); }
    else UI.toast(data?.message || 'Reset failed', 'danger');
  });
  document.getElementById('btnBackQueue').addEventListener('click', () => switchTab('queue'));
  document.getElementById('dashMonth').addEventListener('change', loadDashboard);
  document.getElementById('btnApprove').addEventListener('click', approveCurrent);
  document.getElementById('btnReturn').addEventListener('click', returnCurrent);

  loadQueue();
}

function switchTab(tab) {
  document.querySelectorAll('.ts-tab').forEach(t => t.classList.toggle('active', t.dataset.tab === tab));
  document.getElementById('tabQueue').classList.toggle('d-none', tab !== 'queue');
  document.getElementById('tabReview').classList.add('d-none');
  document.getElementById('tabDashboard').classList.toggle('d-none', tab !== 'dashboard');
  if (tab === 'queue') { document.getElementById('tabQueue').classList.remove('d-none'); loadQueue(); }
  if (tab === 'dashboard') loadDashboard();
}

let QUEUE = [];
async function loadQueue() {
  const q = [];
  const c = document.getElementById('fltClient').value; if (c) q.push('clientId=' + c);
  const m = document.getElementById('fltMonth').value; if (m) q.push('period=' + m);
  const s = document.getElementById('fltStatus').value; if (s) q.push('status=' + s);
  const data = await API.get(TS + '/submissions' + (q.length ? '?' + q.join('&') : ''));
  QUEUE = data?.submissions || [];
  const body = document.getElementById('queueBody');
  if (!QUEUE.length) { body.innerHTML = '<tr><td colspan="8"><div class="empty"><i class="bi bi-inbox"></i>No submissions match.</div></td></tr>'; return; }
  body.innerHTML = QUEUE.map(s => {
    const statusCell = s.status === 'submitted' && s.issueCount ? needsPill() : statusPill(s.status);
    const conf = Math.round(s.overallConfidence * 100);
    const stcls = s.status === 'approved' ? 'approved' : s.status === 'returned' ? 'returned' : (s.issueCount ? 'needs' : 'submitted');
    return `<tr class="row-clickable qrow st-${stcls}" data-id="${s.id}">
      <td>${clientAvatar(clientTypeOf(s.clientId))}</td>
      <td><div class="cl-cell"><div><div class="nm">${esc(s.clientName)}</div><div class="sub">${esc(s.site)}</div></div></div></td>
      <td>${monthLabel(s.period)}</td>
      <td>${s.workerCount}</td>
      <td>${s.issueCount ? `<span class="pill returned">${s.issueCount}</span>` : '<span class="pill green">0</span>'}</td>
      <td>${confMeter(conf)}</td>
      <td>${statusCell}</td><td>${fmtDate(s.submittedAt)}</td></tr>`;
  }).join('');
  body.querySelectorAll('tr[data-id]').forEach(tr => tr.addEventListener('click', () => openReview(tr.dataset.id)));
}

async function bulkApprove() {
  const ids = QUEUE.filter(s => s.issueCount === 0 && s.status !== 'approved').map(s => s.id);
  if (!ids.length) { UI.toast('No clean submissions to approve', 'info'); return; }
  const data = await API.post(TS + '/submissions/bulk-approve', { ids });
  if (data?.success) { UI.toast(`Approved ${data.approved} clean submission(s)`, 'success'); loadQueue(); }
}

/* ── Split review ── */
let activeFileIdx = 0;
async function openReview(id) {
  const data = await API.get(TS + '/submissions/' + id);
  if (!data?.success) return;
  CURRENT = data.submission; CURRENT._client = data.client; activeFileIdx = 0;
  document.getElementById('tabQueue').classList.add('d-none');
  document.getElementById('tabDashboard').classList.add('d-none');
  document.getElementById('tabReview').classList.remove('d-none');
  renderReview();
}

function renderReview() {
  const s = CURRENT;
  const conf = Math.round(s.overallConfidence * 100);
  document.getElementById('reviewHead').innerHTML = `
    <div class="stat-tile">${clientAvatar(s._client?.type, 42)}<div><div class="t">Client</div><div class="n" style="font-size:15px">${esc(s.clientName)}</div><div style="font-size:11px;color:var(--color-text-muted)">${esc(s.site)} · ${monthLabel(s.period)}</div></div></div>
    <div class="stat-tile"><div class="st-ic c-teal"><i class="bi bi-people-fill"></i></div><div><div class="t">Workers</div><div class="n">${s.summaryRows.length}</div></div></div>
    <div class="stat-tile"><div class="st-ic ${s.issues.length ? 'c-red' : 'c-green'}"><i class="bi ${s.issues.length ? 'bi-exclamation-triangle-fill' : 'bi-check-circle-fill'}"></i></div><div><div class="t">Issues</div><div class="n" style="color:${s.issues.length ? 'var(--color-danger)' : 'var(--color-success)'}">${s.issues.length}</div></div></div>
    <div class="stat-tile"><div class="cring-wrap">${ringSvg(conf, 48)}</div><div><div class="t">AI Confidence</div><div class="n" style="font-size:12px;color:var(--color-text-muted);font-weight:600">standardized</div></div></div>
    <div class="stat-tile"><div class="st-ic c-amber"><i class="bi bi-flag-fill"></i></div><div><div class="t">Status</div><div class="n" style="font-size:14px">${s.status === 'submitted' && s.issues.length ? needsPill() : statusPill(s.status)}</div></div></div>`;

  document.getElementById('srcChip').className = 'src-chip ' + (s.files[0].source);
  document.getElementById('srcChip').innerHTML = s.files[0].source === 'ai' ? '<i class="bi bi-cpu"></i>AI extracted' : '<i class="bi bi-shield-check"></i>AI (ground-truth verified)';

  const stdDl = document.getElementById('stdDl');
  stdDl.href = `/unifiedwp${TS}/submissions/${s.id}/export`;
  stdDl.setAttribute('download', `timesheet_${s.clientId}_${s.period}.xlsx`);

  // File switcher
  const fs = document.getElementById('fileSwitch');
  fs.innerHTML = s.files.length > 1 ? s.files.map((f, i) => `<button class="${i === activeFileIdx ? 'active' : ''}" data-i="${i}">${esc(f.fileName)}</button>`).join('') : '';
  fs.querySelectorAll('button').forEach(b => b.addEventListener('click', () => { activeFileIdx = +b.dataset.i; renderOrig(); fs.querySelectorAll('button').forEach(x => x.classList.toggle('active', x === b)); }));

  renderOrig();
  renderStandardized();
  renderIssues();

  const reviewed = s.status === 'approved' || s.status === 'returned';
  document.getElementById('btnApprove').disabled = reviewed;
  document.getElementById('btnReturn').disabled = reviewed;

  const replayBtn = document.getElementById('btnReplay');
  replayBtn.onclick = () => { _replaying = false; playExtraction(); };
  if (!s._replayed) { s._replayed = true; setTimeout(playExtraction, 250); }
}

/* Scan-and-reveal: sweep a scan line down the original file while the
   standardized worker rows write themselves in on the right — so the
   audience sees data lift off the messy source into the clean schema. */
let _replaying = false;
function playExtraction() {
  if (_replaying) return;
  const orig = document.getElementById('origPane');
  const std = document.getElementById('stdPane');
  const paneEl = orig.closest('.pane');
  if (!paneEl || !std) return;
  _replaying = true;

  paneEl.querySelector('.scan-overlay')?.remove();
  const ov = document.createElement('div');
  ov.className = 'scan-overlay';
  ov.innerHTML = '<div class="scan-glow"></div><div class="scan-line"></div>';
  paneEl.appendChild(ov);

  const rows = [...std.querySelectorAll('.wsum')];
  const origRows = [...orig.querySelectorAll('.orig-table tr')].slice(1); // skip header; empty for PDF
  rows.forEach(r => { r.classList.add('row-hidden'); r.classList.remove('row-in'); });

  const step = Math.max(130, Math.min(260, 2100 / Math.max(rows.length, 1)));
  rows.forEach((r, i) => setTimeout(() => {
    r.classList.remove('row-hidden'); r.classList.add('row-in');
    const o = origRows[i];
    if (o) { o.classList.add('orig-row-hl'); setTimeout(() => o.classList.remove('orig-row-hl'), 520); }
  }, 300 + i * step));

  setTimeout(() => {
    ov.remove();
    rows.forEach(r => { r.classList.remove('row-hidden'); r.classList.add('row-in'); });
    _replaying = false;
  }, 500 + rows.length * step + 500);
}

function renderOrig() {
  const f = CURRENT.files[activeFileIdx];
  const pane = document.getElementById('origPane');
  if (f.rawKind === 'pdf') {
    pane.innerHTML = `<iframe class="pdf-frame" src="/unifiedwp${TS}/submissions/${CURRENT.id}/files/${activeFileIdx}/raw"></iframe>`;
  } else if (f.rawPreview) {
    pane.innerHTML = `<table class="orig-table"><tbody>${f.rawPreview.map(row => `<tr>${row.map(c => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
  } else {
    pane.innerHTML = '<div class="empty"><i class="bi bi-file-earmark"></i>Preview unavailable.</div>';
  }
  const origDl = document.getElementById('origDl');
  origDl.href = `/unifiedwp${TS}/submissions/${CURRENT.id}/files/${activeFileIdx}/raw`;
  origDl.setAttribute('download', f.fileName);
}

// index issues by cell for colouring
function issueIndex() {
  const idx = {};
  (CURRENT.issues || []).forEach(is => {
    idx[`${is.workerKey}|${is.field || ''}|${is.date || ''}`] = is;
    idx[`${is.workerKey}|${is.field || ''}`] = idx[`${is.workerKey}|${is.field || ''}`] || is;
  });
  return idx;
}

function renderStandardized() {
  const s = CURRENT;
  const iidx = issueIndex();
  const pane = document.getElementById('stdPane');
  const fields = ['daysWorked', 'regularHours', 'otHours', 'absenceDays', 'leaveDays'];
  // Absence/leave keep the source's native unit (days or hours) — don't convert.
  const r0 = s.summaryRows[0] || {};
  const absU = r0.absenceUnit === 'hours' ? ' (h)' : '';
  const lvU = r0.leaveUnit === 'hours' ? ' (h)' : '';
  const flabel = { daysWorked: 'Days', regularHours: 'Reg Hrs', otHours: 'OT Hrs', absenceDays: 'Absent' + absU, leaveDays: 'Leave' + lvU };

  // Only show match chips when the client actually has a master roster to match
  // against (otherwise every worker is a meaningless "no match").
  const anyMatched = s.summaryRows.some(r => { const m = s.matches && s.matches[r.workerKey]; return m && m.by && m.by !== 'none'; });
  const anyDerived = s.summaryRows.some(r => r._derived && Object.keys(r._derived).length);
  const std = (s.summaryRows[0] || {})._std || 8;
  let html = `<div class="wsum-colhead"><div>Worker</div>${fields.map(f => `<div style="text-align:center">${flabel[f]}</div>`).join('')}<div></div></div>`;
  if (anyDerived) html += `<div style="padding:0 12px 8px;font-size:10.5px;color:var(--color-text-muted)"><span style="color:var(--color-primary);font-weight:700">∗</span> calculated from the source (${std} h/day) — not reported in the original sheet</div>`;
  s.summaryRows.forEach((r, i) => {
    const m = (s.matches && s.matches[r.workerKey]) || { by: 'none', confidence: 0 };
    const matchCls = m.by === 'none' ? 'none' : (m.by.startsWith('name') ? 'fuzzy' : 'ok');
    const matchLbl = m.by === 'none' ? 'no match' : (m.by === 'iqama' ? 'Iqama' : m.by === 'employeeNo' ? 'Emp No' : 'name ' + Math.round(m.confidence * 100) + '%');
    const matchChip = anyMatched ? `<span class="match-chip ${matchCls}">${matchLbl}</span>` : '';
    const nameIssue = iidx[`${r.workerKey}|nameEn`];
    const wconf = Math.round(avgConf(r._conf) * 100);
    html += `<div class="wsum" data-wk="${esc(r.workerKey)}">
      <div class="wsum-head" data-toggle="${i}">
        <div class="wname"><span class="wring" title="AI confidence ${wconf}%">${ringSvg(wconf, 34)}</span><i class="bi bi-chevron-right" style="font-size:10px"></i><span class="${nameIssue ? 'wsum-cell issue' : ''}" title="${nameIssue ? esc(nameIssue.message) : ''}">${esc(r.name || r.nameEn || r.nameAr || r.workerKey)}</span>${matchChip}</div>
        ${fields.map(f => cellHtml('summary', r, f, iidx)).join('')}
        <div></div>
      </div>
      <div class="daily" id="daily-${i}"></div>
    </div>`;
  });
  pane.innerHTML = html;

  pane.querySelectorAll('.wsum-head').forEach(h => h.addEventListener('click', (e) => {
    if (e.target.classList.contains('wsum-cell') && e.target.classList.contains('editable')) return;
    const i = h.dataset.toggle; const d = document.getElementById('daily-' + i);
    const open = d.classList.toggle('show');
    h.querySelector('.bi-chevron-right').style.transform = open ? 'rotate(90deg)' : '';
    if (open && !d.dataset.loaded) { renderDaily(d, s.summaryRows[i].workerKey, iidx); d.dataset.loaded = '1'; }
  }));
  bindCellEditing(pane);
}

function cellHtml(scope, row, field, iidx, date) {
  const key = `${row.workerKey}|${field}|${date || ''}`;
  const issue = iidx[key] || (scope === 'summary' ? iidx[`${row.workerKey}|${field}`] : null);
  const conf = row._conf ? row._conf[field] : undefined;
  const low = conf !== undefined && conf < 0.75;
  // Field calculated from the source (not reported in the original sheet) — e.g.
  // hours from days, or days from hours, using the client's standard day length.
  const derived = scope === 'summary' && row._derived && row._derived[field];
  const cls = ['wsum-cell', 'editable', issue ? 'issue' : '', low && !issue ? 'low' : '', derived ? 'derived' : ''].filter(Boolean).join(' ');
  const title = issue ? esc(issue.message)
    : derived ? `Calculated from the source (${field === 'regularHours' ? 'days × ' + (row._std || 8) + 'h/day' : 'hours ÷ ' + (row._std || 8) + 'h/day'}) — not in the original sheet`
    : (low ? `Low AI confidence (${Math.round(conf * 100)}%) — please verify` : 'Click to edit');
  return `<div class="${cls}" data-scope="${scope}" data-wk="${esc(row.workerKey)}" data-field="${field}" data-val="${esc(row[field])}" ${date ? `data-date="${date}"` : ''} title="${title}">${esc(row[field])}${derived ? '<span class="derived-dot" title="Calculated">∗</span>' : ''}</div>`;
}

function renderDaily(container, workerKey, iidx) {
  const rows = CURRENT.dailyRows.filter(d => d.workerKey === workerKey).sort((a, b) => a.date.localeCompare(b.date));
  container.innerHTML = `<table><thead><tr><th>Date</th><th>Status</th><th>Reg</th><th>OT</th><th>Notes</th></tr></thead><tbody>
    ${rows.map(d => {
      const regIssue = iidx[`${workerKey}|regularHours|${d.date}`];
      const cell = (field) => {
        const conf = d._conf ? d._conf[field] : undefined; const low = conf !== undefined && conf < 0.75;
        const iss = iidx[`${workerKey}|${field}|${d.date}`];
        return `<td class="editable ${iss ? 'issue' : ''} ${low && !iss ? 'low' : ''}" data-scope="daily" data-wk="${esc(workerKey)}" data-field="${field}" data-date="${d.date}" title="${iss ? esc(iss.message) : 'Click to edit'}">${esc(d[field])}</td>`;
      };
      return `<tr><td>${d.date.slice(8)}/${d.date.slice(5, 7)}</td>
        <td class="editable" data-scope="daily" data-wk="${esc(workerKey)}" data-field="status" data-date="${d.date}">${esc(d.status)}</td>
        ${cell('regularHours')}${cell('otHours')}<td>${esc(d.notes || '')}</td></tr>`;
    }).join('')}
  </tbody></table>`;
  bindCellEditing(container);
}

function bindCellEditing(root) {
  root.querySelectorAll('.editable').forEach(cell => {
    if (cell.dataset.bound) return; cell.dataset.bound = '1';
    cell.addEventListener('click', (e) => {
      e.stopPropagation();
      if (CURRENT.status === 'approved' || CURRENT.status === 'returned') return;
      if (cell.querySelector('input,select')) return;
      const field = cell.dataset.field;
      // Prefer the raw stored value — the visible text may carry a "calculated" marker.
      const cur = cell.dataset.val != null ? cell.dataset.val.trim() : cell.textContent.trim();
      let editor;
      if (field === 'status') {
        editor = document.createElement('select');
        ['Present', 'Absent', 'Leave', 'Holiday', 'Off'].forEach(o => { const op = document.createElement('option'); op.value = o; op.textContent = o; if (o === cur) op.selected = true; editor.appendChild(op); });
      } else {
        editor = document.createElement('input');
        editor.type = ['status'].includes(field) ? 'text' : 'text';
        editor.value = cur;
      }
      editor.className = 'form-control form-control-sm'; editor.style.minWidth = '60px';
      cell.textContent = ''; cell.appendChild(editor); editor.focus();
      const commit = async () => {
        const val = editor.value;
        if (String(val) === cur) { cell.textContent = cur; return; }
        await saveEdit(cell.dataset.scope, cell.dataset.wk, cell.dataset.date, field, val);
      };
      editor.addEventListener('blur', commit);
      editor.addEventListener('keydown', ev => { if (ev.key === 'Enter') editor.blur(); if (ev.key === 'Escape') { cell.textContent = cur; } });
    });
  });
}

async function saveEdit(scope, workerKey, date, field, value) {
  const data = await API.put(TS + '/submissions/' + CURRENT.id + '/rows', { scope, workerKey, date, field, value });
  if (data?.success) { CURRENT = Object.assign(CURRENT, data.submission); UI.toast('Updated', 'success'); renderReview(); }
  else { UI.toast(data?.message || 'Edit failed', 'danger'); renderReview(); }
}

function renderIssues() {
  const p = document.getElementById('issuesPanel');
  const issues = CURRENT.issues || [];
  if (!issues.length) { p.innerHTML = `<div class="issue-item" style="cursor:default"><i class="bi bi-check-circle-fill ic" style="color:var(--color-success)"></i><div><div class="issue-reason">No issues — this submission is clean and ready to approve.</div></div></div>`; return; }
  const nameOf = wk => { const r = (CURRENT.summaryRows || []).find(x => x.workerKey === wk); return r ? (r.name || r.nameEn || r.nameAr || '') : ''; };
  p.innerHTML = `<div style="padding:12px 16px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.5px;color:var(--color-text-muted);border-bottom:1px solid var(--color-border-light)">Issues found (${issues.length})</div>` +
    issues.map(is => {
      const nm = nameOf(is.workerKey);
      const who = is.workerKey ? is.workerKey + (nm ? ' · ' + nm : '') : '';
      const loc = [ruleLabel(is.rule), who, is.date].filter(Boolean).map(esc).join(' · ');
      return `<div class="issue-item ${is.severity}" data-wk="${esc(is.workerKey)}" data-field="${esc(is.field || '')}" data-date="${esc(is.date || '')}">
      <i class="bi ${is.severity === 'error' ? 'bi-x-octagon-fill' : 'bi-exclamation-triangle-fill'} ic"></i>
      <div><div class="issue-reason">${esc(is.message)}</div><div class="issue-loc">${loc}</div></div>
    </div>`;
    }).join('');
  p.querySelectorAll('.issue-item[data-wk]').forEach(it => it.addEventListener('click', () => jumpToCell(it.dataset.wk, it.dataset.field, it.dataset.date)));
}

const ruleLabel = r => ({ unknown_worker: 'Unknown worker', daily_hours_exceeded: 'Daily hours exceeded', missing_day: 'Missing day', duplicate_worker: 'Duplicate worker', ot_over_cap: 'OT over cap' }[r] || r);

function jumpToCell(wk, field, date) {
  highlightOriginal(wk);   // also locate the worker in the original file (left pane)
  // open the worker row, then flash the cell
  const wsum = document.querySelector(`.wsum[data-wk="${CSS.escape(wk)}"]`);
  if (!wsum) return;
  wsum.scrollIntoView({ behavior: 'smooth', block: 'center' });
  let sel = `.wsum-cell[data-wk="${CSS.escape(wk)}"][data-field="${field}"]`;
  if (date) {
    const head = wsum.querySelector('.wsum-head'); const i = head.dataset.toggle;
    const d = document.getElementById('daily-' + i);
    if (!d.classList.contains('show')) head.click();
    setTimeout(() => { const c = d.querySelector(`[data-field="${field}"][data-date="${date}"]`); flash(c); }, 120);
    return;
  }
  flash(wsum.querySelector(sel) || wsum.querySelector('.wname .issue'));
}
function flash(el) { if (!el) return; el.classList.add('cell-flash'); setTimeout(() => el.classList.remove('cell-flash'), 1500); }

/* Highlight the flagged worker's rows in the original-file pane and scroll
   the pane (not the page) to the first match. Grid originals only. */
function highlightOriginal(wk) {
  const pane = document.getElementById('origPane');
  const rows = [...pane.querySelectorAll('.orig-table tr')];
  if (!rows.length) return;   // PDF original — nothing to highlight
  let first = null;
  rows.forEach(r => {
    const hit = [...r.children].some(td => td.textContent.trim() === String(wk));
    r.classList.toggle('orig-row-hl', hit);
    if (hit && !first) first = r;
  });
  if (first) {
    const pr = pane.getBoundingClientRect(), rr = first.getBoundingClientRect();
    pane.scrollTop += (rr.top - pr.top) - pane.clientHeight / 3;
  }
}

async function approveCurrent() {
  if (CURRENT.issues.length && !confirm('This submission still has ' + CURRENT.issues.length + ' open issue(s). Approve & send to payroll anyway?')) return;
  const data = await API.put(TS + '/submissions/' + CURRENT.id + '/approve', {});
  if (data?.success) { UI.toast('Approved & sent to Payroll — a task was created in My Tasks for the Finance team.', 'success'); CURRENT = Object.assign(CURRENT, data.submission); renderReview(); }
}
async function returnCurrent() {
  const comment = prompt('Comment to send back to the client:');
  if (comment === null) return;
  if (!comment.trim()) { UI.toast('A comment is required', 'warning'); return; }
  const data = await API.put(TS + '/submissions/' + CURRENT.id + '/return', { comment });
  if (data?.success) { UI.toast('Returned to client', 'info'); CURRENT = Object.assign(CURRENT, data.submission); renderReview(); }
  else UI.toast(data?.message || 'Failed', 'danger');
}

/* ── Dashboard ── */
async function loadDashboard() {
  const month = document.getElementById('dashMonth').value;
  const data = await API.get(TS + '/dashboard?month=' + month);
  const rows = data?.rows || [];
  const submitted = rows.filter(r => r.status !== 'Not Submitted').length;
  const approved = rows.filter(r => r.status === 'Approved').length;
  const openIssues = rows.reduce((a, r) => a + r.openIssues, 0);
  const totalReg = rows.reduce((a, r) => a + r.totalRegular, 0);

  const ea = document.getElementById('btnExportAll');
  ea.href = `/unifiedwp${TS}/export-all?month=${month}`;
  ea.setAttribute('download', `timesheets_all_${month}.xlsx`);
  ea.style.pointerEvents = submitted ? 'auto' : 'none';
  ea.style.opacity = submitted ? '1' : '.45';

  document.getElementById('dashTiles').innerHTML = `
    <div class="stat-tile"><div class="st-ic c-blue"><i class="bi bi-buildings-fill"></i></div><div><div class="t">Clients Submitted</div><div class="n">${submitted} / ${rows.length}</div></div></div>
    <div class="stat-tile"><div class="st-ic c-green"><i class="bi bi-check2-circle"></i></div><div><div class="t">Approved</div><div class="n" style="color:var(--color-success)">${approved}</div></div></div>
    <div class="stat-tile"><div class="st-ic ${openIssues ? 'c-red' : 'c-green'}"><i class="bi bi-flag-fill"></i></div><div><div class="t">Open Issues</div><div class="n" style="color:${openIssues ? 'var(--color-danger)' : 'var(--color-success)'}">${openIssues}</div></div></div>
    <div class="stat-tile"><div class="st-ic c-teal"><i class="bi bi-clock-history"></i></div><div><div class="t">Total Regular Hrs</div><div class="n">${totalReg.toFixed(0)}</div></div></div>`;

  const dmap = { 'Not Submitted': 'notsub', 'Submitted': 'submitted', 'Needs Review': 'needs', 'Approved': 'approved', 'Returned': 'returned' };
  document.getElementById('dashCards').innerHTML = rows.map(r => {
    const submitted = r.status !== 'Not Submitted';
    const conf = r.confidence != null ? Math.round(r.confidence * 100) : 0;
    const pill = `<span class="pill ${dmap[r.status]}"><span class="pdot"></span>${r.status}</span>`;
    const centre = submitted
      ? `<div class="dcard-ring">${ringSvg(conf, 72)}<div class="dcard-ring-lbl">confidence</div></div>`
      : `<div class="dcard-await"><i class="bi bi-cloud-arrow-up"></i></div>`;
    const body = submitted
      ? `<div class="dcard-metrics">
           <div><b>${r.totalRegular}</b><span>Reg hrs</span></div>
           <div><b>${r.totalOt}</b><span>OT hrs</span></div>
           <div><b>${r.workers}</b><span>Workers</span></div>
           <div class="${r.openIssues ? 'bad' : 'good'}"><b>${r.openIssues}</b><span>Issues</span></div>
         </div>`
      : `<div class="dcard-await-txt">No timesheet submitted for this month yet.</div>`;
    return `<div class="dcard st-${dmap[r.status]} ${submitted ? '' : 'await'}">
      <div class="dcard-top">${clientAvatar(r.type, 40)}
        <div class="dcard-id"><div class="nm">${esc(r.clientName)}</div><div class="sub">${esc(r.type)}</div></div>
        ${pill}</div>
      <div class="dcard-mid">${centre}${body}</div>
      <div class="dcard-actions">${submitted ? dashActions(r) : ''}</div>
    </div>`;
  }).join('');
  document.querySelectorAll('[data-open]').forEach(b => b.addEventListener('click', () => { switchTab('queue'); openReview(b.dataset.open); }));
  document.querySelectorAll('[data-payroll]').forEach(b => b.addEventListener('click', () => mockAction(b.dataset.payroll, 'send-payroll', b)));
  document.querySelectorAll('[data-invoice]').forEach(b => b.addEventListener('click', () => mockAction(b.dataset.invoice, 'generate-invoice', b)));
}

function dashActions(r) {
  if (!r.submissionId) return '<span style="color:var(--color-text-muted);font-size:12px">—</span>';
  let h = `<button class="btn btn-sm btn-outline-secondary" data-open="${r.submissionId}" title="Open review"><i class="bi bi-eye"></i></button>`;
  h += `<a class="btn btn-sm btn-outline-secondary" href="/unifiedwp${TS}/submissions/${r.submissionId}/export" download title="Download Standardized Timesheet"><i class="bi bi-file-earmark-excel"></i></a>`;
  if (r.status === 'Approved') {
    h += `<button class="btn btn-sm btn-outline-primary" data-payroll="${r.submissionId}" title="Send to Payroll"><i class="bi bi-cash-stack"></i></button>`;
    h += `<button class="btn btn-sm btn-outline-primary" data-invoice="${r.submissionId}" title="Generate Invoice Draft"><i class="bi bi-receipt"></i></button>`;
  }
  return `<div class="act-group">${h}</div>`;
}

async function mockAction(id, action, btn) {
  btn.disabled = true;
  const data = await API.post(TS + '/submissions/' + id + '/' + action, {});
  btn.disabled = false;
  if (data?.success) UI.toast(data.message + ' Ref: ' + data.reference, 'success');
  else UI.toast(data?.message || 'Failed', 'danger');
}
