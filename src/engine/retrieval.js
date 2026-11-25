// Two-stage conflict retrieval.
//  Stage 1 (recall): rank ALL earlier decisions by topic overlap + rare shared terms + direction.
//  Stage 2 (verdict): tier each candidate.
//    'alert'   = strict gates passed and score high -> may notify people
//    'related' = plausible, shown passively ("related decisions"), never notifies
//    'none'    = ignore
// The verdict is pluggable: rules today, an AI judge on the shortlist next.
const { tokens, coverage } = require('./text');
const { workStance, polarity } = require('./stance');

const DEFAULTS = { minCoverage: 0.25, rareIdf: 2.5, alertScore: 5, relatedScore: 2.5, shortlist: 5 };

// work: { text, order, location, kind: 'issue' | 'comment' }
function findConflicts(store, work, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const stems = new Set(tokens(work.text));
  const stance = workStance(work.text, work.kind);
  const out = [];

  for (const dec of store.decisions) {
    if (dec.location === work.location || dec.order >= work.order) continue;

    const cov = coverage(dec.keyTerms, stems, store.corpus);
    const shared = dec.keyTerms.filter((t) => stems.has(t));
    const rare = shared.filter((t) => store.corpus.idf(t) >= o.rareIdf);
    const pol = polarity(dec.stance, stance);
    const score = 4 * cov + Math.min(1.5, 0.75 * rare.length) + pol.adj;
    const active = dec.status === 'active';

    const why = [];
    if (!active) why.push('decision superseded');
    if (cov < o.minCoverage) why.push('low topic overlap');
    if (rare.length < 1) why.push('no rare shared term');
    if (pol.adj <= 0) why.push('no contradiction signal');

    let tier = 'none';
    if (active && cov >= o.minCoverage && rare.length >= 1 && pol.adj > 0 && score >= o.alertScore) tier = 'alert';
    else if (rare.length >= 1 && score >= o.relatedScore) tier = 'related';

    out.push({
      decision: dec,
      score,
      coverage: cov,
      shared,
      tier,
      why,
      reasons: [`topic overlap ${(cov * 100).toFixed(0)}%`, `shared: ${shared.join(', ') || '-'}`, ...pol.reasons],
    });
  }
  return out.sort((a, b) => b.score - a.score);
}

// The shortlist that a verdict stage (rules or AI) will examine.
const shortlist = (cands, k = DEFAULTS.shortlist) => cands.filter((c) => c.tier !== 'none').slice(0, k);

module.exports = { findConflicts, shortlist, DEFAULTS };