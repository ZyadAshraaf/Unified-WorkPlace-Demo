/* ============================================================
   Minimal Arabic text shaper for PDF generation.

   pdf-lib's drawText() maps characters straight to glyphs via the
   font cmap — it does NOT apply the font's GSUB contextual shaping.
   So Arabic drawn naively comes out as disconnected, left-to-right
   isolated letters. This helper does the two things pdf-lib won't:

     1. Contextual joining — picks the isolated / initial / medial /
        final presentation form (Unicode block FE70–FEFF) for each
        letter based on its neighbours.
     2. RTL reordering — reverses the run so that drawing the glyphs
        left-to-right (as pdf-lib does) yields correct right-to-left
        visual order.

   SFArabic.ttf (shipped with macOS) contains outlines for every
   Presentation Forms-B codepoint, so the result renders correctly.

   Scope: letters + lam-alef ligatures. Latin runs and digits inside a
   string are kept in place (only Arabic sub-runs are shaped/reversed),
   which is what we need for mixed labels like "رقم الهوية (ID)".
   ============================================================ */

// cp -> [isolated, final, initial, medial]. Right-joining letters have
// only [isolated, final]; non-joining letters only [isolated].
const FORMS = {
  0x0621: [0xFE80],
  0x0622: [0xFE81, 0xFE82],
  0x0623: [0xFE83, 0xFE84],
  0x0624: [0xFE85, 0xFE86],
  0x0625: [0xFE87, 0xFE88],
  0x0626: [0xFE89, 0xFE8A, 0xFE8B, 0xFE8C],
  0x0627: [0xFE8D, 0xFE8E],
  0x0628: [0xFE8F, 0xFE90, 0xFE91, 0xFE92],
  0x0629: [0xFE93, 0xFE94],
  0x062A: [0xFE95, 0xFE96, 0xFE97, 0xFE98],
  0x062B: [0xFE99, 0xFE9A, 0xFE9B, 0xFE9C],
  0x062C: [0xFE9D, 0xFE9E, 0xFE9F, 0xFEA0],
  0x062D: [0xFEA1, 0xFEA2, 0xFEA3, 0xFEA4],
  0x062E: [0xFEA5, 0xFEA6, 0xFEA7, 0xFEA8],
  0x062F: [0xFEA9, 0xFEAA],
  0x0630: [0xFEAB, 0xFEAC],
  0x0631: [0xFEAD, 0xFEAE],
  0x0632: [0xFEAF, 0xFEB0],
  0x0633: [0xFEB1, 0xFEB2, 0xFEB3, 0xFEB4],
  0x0634: [0xFEB5, 0xFEB6, 0xFEB7, 0xFEB8],
  0x0635: [0xFEB9, 0xFEBA, 0xFEBB, 0xFEBC],
  0x0636: [0xFEBD, 0xFEBE, 0xFEBF, 0xFEC0],
  0x0637: [0xFEC1, 0xFEC2, 0xFEC3, 0xFEC4],
  0x0638: [0xFEC5, 0xFEC6, 0xFEC7, 0xFEC8],
  0x0639: [0xFEC9, 0xFECA, 0xFECB, 0xFECC],
  0x063A: [0xFECD, 0xFECE, 0xFECF, 0xFED0],
  0x0641: [0xFED1, 0xFED2, 0xFED3, 0xFED4],
  0x0642: [0xFED5, 0xFED6, 0xFED7, 0xFED8],
  0x0643: [0xFED9, 0xFEDA, 0xFEDB, 0xFEDC],
  0x0644: [0xFEDD, 0xFEDE, 0xFEDF, 0xFEE0],
  0x0645: [0xFEE1, 0xFEE2, 0xFEE3, 0xFEE4],
  0x0646: [0xFEE5, 0xFEE6, 0xFEE7, 0xFEE8],
  0x0647: [0xFEE9, 0xFEEA, 0xFEEB, 0xFEEC],
  0x0648: [0xFEED, 0xFEEE],
  0x0649: [0xFEEF, 0xFEF0],
  0x064A: [0xFEF1, 0xFEF2, 0xFEF3, 0xFEF4],
};

// Dual-joining letters connect on both sides (have 4 forms).
const DUAL = new Set([
  0x0626, 0x0628, 0x062A, 0x062B, 0x062C, 0x062D, 0x062E, 0x0633, 0x0634,
  0x0635, 0x0636, 0x0637, 0x0638, 0x0639, 0x063A, 0x0641, 0x0642, 0x0643,
  0x0644, 0x0645, 0x0646, 0x0647, 0x064A,
]);
// Right-joining letters connect only to the preceding letter.
const RIGHT = new Set([
  0x0622, 0x0623, 0x0624, 0x0625, 0x0627, 0x0629, 0x062F, 0x0630, 0x0631,
  0x0632, 0x0648, 0x0649,
]);

// lam + alef variants -> ligature [isolated, final].
const LAM_ALEF = {
  0x0622: [0xFEF5, 0xFEF6],
  0x0623: [0xFEF7, 0xFEF8],
  0x0625: [0xFEF9, 0xFEFA],
  0x0627: [0xFEFB, 0xFEFC],
};

const isArabic = cp => (cp >= 0x0600 && cp <= 0x06FF) || (cp >= 0xFE70 && cp <= 0xFEFF);
const joinsForward  = cp => DUAL.has(cp);                  // can connect to the next letter
const joinsBackward = cp => DUAL.has(cp) || RIGHT.has(cp); // can receive a join from the previous letter

/* Shape a single Arabic run (no Latin), returning presentation-form
   code points in LOGICAL order (not yet reversed). */
function shapeRun(cps) {
  // Collapse lam-alef pairs into single ligature tokens first.
  const toks = [];
  for (let i = 0; i < cps.length; i++) {
    if (cps[i] === 0x0644 && LAM_ALEF[cps[i + 1]]) {
      toks.push({ ligature: LAM_ALEF[cps[i + 1]] }); // right-joining unit
      i++;
    } else {
      toks.push({ cp: cps[i] });
    }
  }

  const out = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    const prev = toks[i - 1];
    const next = toks[i + 1];
    const prevJoinsFwd = prev && (prev.ligature ? false : joinsForward(prev.cp));
    const nextJoinsBack = next && (next.ligature ? true : joinsBackward(next.cp));

    if (t.ligature) {
      out.push(prevJoinsFwd ? t.ligature[1] : t.ligature[0]); // final : isolated
      continue;
    }
    const forms = FORMS[t.cp];
    if (!forms) { out.push(t.cp); continue; } // diacritics / unknown — pass through

    const canFwd = joinsForward(t.cp);
    const connPrev = !!prevJoinsFwd;
    const connNext = canFwd && !!nextJoinsBack;

    let idx;
    if (connPrev && connNext && forms.length === 4) idx = 3;      // medial
    else if (connNext && forms.length === 4)        idx = 2;      // initial
    else if (connPrev && forms.length >= 2)         idx = 1;      // final
    else                                            idx = 0;      // isolated
    out.push(forms[idx]);
  }
  return out;
}

/* Shape a full string. Arabic sub-runs are joined + reversed for RTL;
   non-Arabic sub-runs (Latin, digits, punctuation) are left as-is. The
   whole visual string is assembled right-to-left. */
function shapeArabic(input) {
  if (!input) return '';
  const cps = [...input].map(c => c.codePointAt(0));

  // Split into Arabic / non-Arabic segments preserving order.
  const segs = [];
  let cur = null;
  for (const cp of cps) {
    const ar = isArabic(cp);
    if (!cur || cur.ar !== ar) { cur = { ar, cps: [] }; segs.push(cur); }
    cur.cps.push(cp);
  }

  // If there's any Arabic, the base direction is RTL: lay segments out
  // from right to left. Shape Arabic segments; reverse their glyphs.
  const hasArabic = segs.some(s => s.ar);
  const pieces = segs.map(s => {
    if (s.ar) return shapeRun(s.cps).reverse();
    return s.cps; // keep Latin/digits in reading order
  });

  const ordered = hasArabic ? pieces.reverse() : pieces;
  const flat = [].concat(...ordered);
  return String.fromCodePoint(...flat);
}

module.exports = { shapeArabic };
