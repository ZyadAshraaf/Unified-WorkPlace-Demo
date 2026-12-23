/* Rigorous validation of the 4 real customer sample files.
   For each file we compute the EXPECTED standardized values directly from the
   raw cells (by column index we identified), then compare against what the
   extraction engine produced — in BOTH the live-AI path and the offline
   keyword-fallback path. Reports per-field match rate + any mismatches. */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const xlsx = require('xlsx');
const eng = require('../utils/timesheetEngine');

const DIR = 'demo-data/timesheets/customer sample files';
const clients = JSON.parse(fs.readFileSync('data/ts-clients.json', 'utf8'));
const CL = id => ({ ...clients.find(c => c.id === id) });
const num = v => { const n = parseFloat(String(v).replace(/[^0-9.\-]/g, '')); return isFinite(n) ? n : 0; };
const near = (a, b) => Math.abs((a == null ? 0 : a) - (b == null ? 0 : b)) <= 0.051;

// Expected standardized rows computed straight from the raw sheet.
const SPECS = {
  'Client 1 Timesheet.xlsx': { client: 'CL-C1', idCol: 0, hdrRow: 1, unit: 'days',
    expect: row => ({ daysWorked: num(row[14]), regularHours: null, otHours: num(row[23]) + num(row[24]) + num(row[25]), absenceDays: num(row[15]), leaveDays: num(row[17]) + num(row[18]) }) },
  'Client 2 Timesheet.xlsx': { client: 'CL-C2', idCol: 0, hdrRow: 1, unit: 'hours',
    expect: row => ({ regularHours: num(row[4]), otHours: num(row[7]), absentHrs: num(row[5]), vacationHrs: num(row[6]) }) },
  'Client 3 Timesheet.xlsx': { client: 'CL-C3', idCol: 2, hdrRow: 0, unit: 'hours', aggregate: true,
    expect: row => ({ regularHours: num(row[6]), otHours: num(row[7]) }) },
  'Client 4 Timesheet.xlsx': { client: 'CL-C4', idCol: 0, hdrRow: 0, unit: 'days',
    expect: row => ({ daysWorked: num(row[15]), regularHours: null, otHours: num(row[17]), leaveDays: num(row[20]) }) },
};

function rawExpected(file, spec) {
  const wb = xlsx.readFile(path.join(DIR, file));
  const aoa = xlsx.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, blankrows: false, defval: '' });
  const exp = {};
  for (let r = spec.hdrRow + 1; r < aoa.length; r++) {
    const row = aoa[r]; const id = String(row[spec.idCol] || '').trim();
    if (!id || /^total|grand|sum/i.test(id)) continue;
    const e = spec.expect(row);
    if (spec.aggregate) {
      if (!exp[id]) exp[id] = { regularHours: 0, otHours: 0 };
      exp[id].regularHours += e.regularHours; exp[id].otHours += e.otHours;
    } else exp[id] = e;
  }
  return exp;
}

(async () => {
  for (const [file, spec] of Object.entries(SPECS)) {
    console.log(`\n═══════════ ${file}  (unit expected: ${spec.unit}${spec.aggregate ? ', multi-row aggregate' : ''}) ═══════════`);
    const exp = rawExpected(file, spec);
    const expIds = Object.keys(exp);
    console.log(`  Raw workers (unique ids): ${expIds.length}`);

    for (const mode of ['ai', 'fallback']) {
      const ex = await eng.extract({ buffer: fs.readFileSync(path.join(DIR, file)), fileName: file, client: CL(spec.client), selectedPeriod: null, preferEngine: mode, allowFallback: mode === 'fallback' });
      if (!ex.ok) { console.log(`  [${mode}] BOUNCE ${ex.bounce.reason}`); continue; }
      const got = {}; ex.summaryRows.forEach(s => got[String(s.workerKey).trim()] = s);
      const unitOk = (ex.summaryRows[0] || {}).regularUnit === spec.unit;

      // field comparison
      const fields = spec.unit === 'days'
        ? ['daysWorked', 'otHours', 'absenceDays', 'leaveDays'].filter(f => expIds.length && Object.keys(exp[expIds[0]]).includes(f))
        : ['regularHours', 'otHours'];
      let ok = 0, tot = 0; const miss = [];
      expIds.forEach(id => {
        const g = got[id]; const e = exp[id];
        fields.forEach(f => {
          tot++;
          if (g && near(g[f], e[f])) ok++;
          else miss.push(`${id}.${f}: raw=${e[f]} got=${g ? g[f] : '—'}`);
        });
      });
      const covered = expIds.filter(id => got[id]).length;
      const pct = tot ? Math.round(ok / tot * 100) : 0;
      console.log(`  [${mode.padEnd(8)}] src=${ex.source} workers=${ex.summaryRows.length}/${expIds.length} covered=${covered} unit=${(ex.summaryRows[0]||{}).regularUnit}${unitOk?'✓':'✗'} period=${ex.period||'(picks)'}  field-match ${ok}/${tot}=${pct}%`);
      if (miss.length) console.log('     mismatches:\n' + miss.slice(0, 6).map(m => '       - ' + m).join('\n') + (miss.length > 6 ? `\n       …(+${miss.length - 6})` : ''));
      // show one concrete worker end-to-end
      const sampleId = expIds[6] || expIds[0];
      if (got[sampleId]) { const g = got[sampleId]; console.log(`     e.g. ${sampleId}: days=${g.daysWorked} reg=${g.regularHours} ot=${g.otHours} abs=${g.absenceDays} leave=${g.leaveDays}  (raw expect ${JSON.stringify(exp[sampleId])})`); }
      await new Promise(r => setTimeout(r, 2500));
    }
  }
})();
