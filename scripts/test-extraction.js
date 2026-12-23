/* ============================================================
   Accuracy harness — runs the REAL AI extraction (Groq, no
   ground-truth fallback) on every demo sample and scores it
   against the bundled ground truth.

   Usage: node scripts/test-extraction.js         (AI engine)
          node scripts/test-extraction.js fallback (sanity: fallback = 100%)
   ============================================================ */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const eng = require('../utils/timesheetEngine');

const SAMPLES = path.join(__dirname, '..', 'demo-data', 'timesheets', 'samples');
const TRUTH   = path.join(__dirname, '..', 'demo-data', 'timesheets', 'ground-truth');
const clients = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'ts-clients.json'), 'utf8'));

const MAP = {
  'hospital-timesheet.xlsx':  'CL-HOSP',
  'contractor-timesheet.xlsx':'CL-CONT',
  'factory-timesheet.pdf':    'CL-FACT',
  'hotel-timesheet.csv':      'CL-HOTL',
};
const engine = process.argv[2] === 'fallback' ? 'fallback' : 'ai';
const FIELDS = ['daysWorked', 'regularHours', 'otHours', 'absenceDays', 'leaveDays'];
const near = (a, b) => Math.abs((+a || 0) - (+b || 0)) <= 0.5;

(async () => {
  console.log(`\n  Extraction accuracy — engine: ${engine.toUpperCase()}  (${eng ? '' : ''}GROQ_API_KEY ${process.env.GROQ_API_KEY ? 'present' : 'MISSING'})\n`);
  let grandOk = 0, grandTot = 0;

  for (const [file, cid] of Object.entries(MAP)) {
    const client = { ...clients.find(c => c.id === cid), period: '2026-11' };
    const truth = JSON.parse(fs.readFileSync(path.join(TRUTH, file + '.truth.json'), 'utf8'));
    const buffer = fs.readFileSync(path.join(SAMPLES, file));

    let ex;
    try {
      ex = await eng.extract({ buffer, fileName: file, client, selectedPeriod: null, allowFallback: engine === 'fallback', preferEngine: engine });
    } catch (e) { console.log(`  ✗ ${file}: extract threw — ${e.message}`); continue; }

    if (!ex.ok) { console.log(`  ✗ ${file}: bounced (${ex.bounce.reason})`); continue; }

    // Index truth + result summary by workerKey.
    const tBy = {}; truth.summaryRows.forEach(r => { tBy[r.workerKey] = r; });
    const rBy = {}; ex.summaryRows.forEach(r => { (rBy[r.workerKey] = rBy[r.workerKey] || []).push(r); });

    let ok = 0, tot = 0; const misses = [];
    const periodOk = ex.period === truth.period;

    Object.values(tBy).forEach(t => {
      const got = (rBy[t.workerKey] || [])[0];
      FIELDS.forEach(f => {
        tot++;
        if (got && near(got[f], t[f])) ok++;
        else misses.push(`${t.workerKey} ${f}: want ${t[f]}, got ${got ? got[f] : '—'}`);
      });
    });

    const wcMatch = ex.summaryRows.length === truth.summaryRows.length;
    const pct = tot ? Math.round((ok / tot) * 100) : 0;
    grandOk += ok; grandTot += tot;

    console.log(`  ${file}`);
    console.log(`    source=${ex.source}  period ${periodOk ? 'OK' : 'MISMATCH (' + ex.period + ' vs ' + truth.period + ')'}  workers ${ex.summaryRows.length}/${truth.summaryRows.length}${wcMatch ? '' : ' ⚠'}`);
    console.log(`    field accuracy: ${ok}/${tot} = ${pct}%`);
    if (misses.length) console.log('    misses:\n' + misses.slice(0, 8).map(m => '      - ' + m).join('\n') + (misses.length > 8 ? `\n      …(+${misses.length - 8} more)` : ''));
    console.log('');
  }
  console.log(`  OVERALL field accuracy: ${grandOk}/${grandTot} = ${grandTot ? Math.round(grandOk / grandTot * 100) : 0}%\n`);
})();
