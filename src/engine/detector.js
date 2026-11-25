// Rule-based decision detector (stage 1 of the capture pipeline).
// Pure functions: no Forge or network code. Every score carries its reasons.

const DEFAULT_THRESHOLD = 4;
const BORDER = 2.5; // [BORDER, THRESHOLD) = borderline (candidates for a second opinion)

const PREFIX = /^\s*\[[^\]]{1,40}\]\s*/; // strips "[Name] " added by the importer

// [regex, weight, label]
const CUES = [
  [/\bdecision\s*[:\-–—]/i, 4, 'explicit "Decision:" label'],
  [/\bdecided\b/i, 3.5, '"decided"'],
  [/\b(we|team|everyone|all)\s+(all\s+)?(agreed|agree)\b/i, 3.5, '"we agreed"'],
  [/\bagreed\s+(to|on|that)\b/i, 3.5, '"agreed to/on"'],
  [/\b(going|go)\s+with\b/i, 3, '"going with"'],
  [/\b(stick|sticking)\s+with\b/i, 3, '"stick with"'],
  [/\bsettled\s+on\b/i, 3.5, '"settled on"'],
  [/\bfinal\s+(call|decision|answer)\b/i, 4, '"final call"'],
  [/\b(ruled?|ruling)\s+out\b/i, 3, '"ruled out"'],
  [/\b(signed[\s-]?off|sign-off|approved)\b/i, 2.5, 'approval'],
  [/\bstandardi[sz](e|ing)\s+on\b/i, 3.5, '"standardise on"'],
  [/\b(is|are|will be|stays?|remains?)\s+the\s+only\b/i, 3.5, '"the only"'],
  [/\bfrom\s+now\s+on\b/i, 3.5, '"from now on"'],
  [/\bgoing\s+forward\b/i, 2.5, '"going forward"'],
  [/\b(lets|let's|let us)\s+(not|go\s+with|stick\s+with|just|use|drop)\b/i, 3, '"let\'s not / let\'s go with"'],
  [
    /\bwe(?:'ll|\s+will|\s+won't|\s+will\s+not|\s+shall\s+not)\s+(?:not\s+|never\s+)?(use|adopt|support|build|store|poll|cache|send|host|keep|move|drop|stop|only|always)\b/i,
    2.5,
    'commitment ("we will / won\'t ...")',
  ],
  [/\b(never|must\s+not|mustn't|must\s+never|should\s+never|no\s+exceptions)\b/i, 2, 'prohibition'],
  [/\bnot\s+(going\s+)?to\s+(use|do|support|build|store|cache|poll|send|host)\b/i, 2, '"not to use"'],
  [/\b(dropping|deprecat(e|ing|ed)|sunset(ting)?|replac(e|ing|ed)|switch(ing)?|mov(e|ing))\s+(to|from|off|away|out)\b/i, 2.5, 'switch / replace'],
  [/\b(supersede[sd]?|supersedes|overrid(e|es|ing))\b/i, 3, 'supersedes'],
  [/\b(chose|chosen|picked|opted|selected)\b/i, 2.5, '"chose"'],
  [/\b(rejected|vetoed)\b/i, 2.5, '"rejected"'],
  [/\bpolicy\b/i, 1.5, '"policy"'],
  [/\b(instead\s+of|rather\s+than)\b/i, 1.5, 'rejected alternative'],
];

// Generic reasons people give (not tied to any one domain).
const RATIONALE = [
  [/\bbecause\b/i, 0.75],
  [/\bdue\s+to\b/i, 0.75],
  [/\breason\b/i, 0.75],
  [/\bso\s+that\b/i, 0.75],
  [/\bto\s+avoid\b/i, 0.75],
  [/\b(cost|costs|costly|pricey|expensive|fraud|compliance|audit|auditors?|regulator|ndpr|uptime|latency|sim-?swap|security|risk|acid)\b/i, 0.75],
  [/\btoo\s+(pricey|expensive|costly|slow|risky|fragile|brittle|complex|heavy|flaky|noisy|hard)\b/i, 0.75],
  [/\b(limit(s|ed)?\s+us|rate[-\s]?limit\w*|throttl\w*|quota|breach\w*|leak\w*|worst\s+case|can'?t\s+afford|battery|drain\w*)\b/i, 0.75],
];

const HEDGES = [
  [/\b(undecided|not\s+(yet\s+)?decided|yet\s+to\s+(be\s+)?decide[d]?|to\s+be\s+decided|no\s+decision|decision\s+(is\s+)?pending|pending\s+decision|open\s+question|tbd|tbc|need(s)?\s+(a\s+decision|to\s+decide))\b/i, -4, 'decision not made yet'],
  [/\b(should\s+we|shall\s+we|could\s+we|can\s+we|what\s+if|how\s+about|why\s+don't\s+we|i\s+wonder|wondering|brainstorm|maybe|perhaps|thinking\s+(about|of)|proposal|proposing|i\s+propose|we\s+should\s+consider|worth\s+considering|option\s+[a-c]\b|draft|if\s+we)\b/i, -2.5, 'tentative wording'],
  [/\b(might|could|possibly|probably|we\s+should)\b/i, -1.5, 'soft modal'],
  [/\b(didn't\s+we|did\s+we\s+not|wasn't\s+it|i\s+thought\s+we|i\s+remember\s+(we|that)|someone\s+said|i\s+heard|apparently|supposedly|i\s+think\s+we)\b/i, -3.5, 'misquote / hearsay'],
  [/\b(meeting|standup|stand-up|retro|calendar|lunch|reschedul\w*|agenda|invite|time\s+slot)\b/i, -2, 'meeting logistics'],
  [/\b(per|as\s+per|according\s+to|following)\s+(the\s+)?(decision|rfc|adr|policy)\b|\bas\s+(we\s+)?(decided|agreed)\b|\bin\s+line\s+with\b/i, -2.5, 'refers to an existing decision'],
];

// Thread context: a reply that resolves an open question/proposal is likely a decision.
const QUESTIONISH = /\?|\b(should\s+we|can\s+we|could\s+we|what\s+if|how\s+about|any\s+objection|thoughts|proposal|proposing|i\s+propose|option\s+[a-c]|which\s+(one|way)|do\s+we)\b/i;
const RESOLVES = /^\s*(ok(ay)?|yes|yep|yeah|agreed?|fine|sure|right|good|alright|no|nope|nah|lets|let's|go\s+with|do\s+(it|that)|ship\s+it)\b/i;

const wordCount = (s) => String(s).split(/\s+/).filter(Boolean).length;

function splitSentences(line) {
  return String(line)
    .split(/(?<=[.!?])\s+(?=[A-Z"'(\[])/)
    .map((s) => s.trim())
    .filter((s) => s.length > 3);
}

function scoreSegment(seg) {
  const text = String(seg).replace(PREFIX, '');
  let score = 0;
  const reasons = [];
  for (const [re, w, why] of CUES) {
    if (re.test(text)) {
      score += w;
      reasons.push(`+${w} ${why}`);
    }
  }
  let rat = 0;
  for (const [re, w] of RATIONALE) if (re.test(text)) rat += w;
  rat = Math.min(rat, 2);
  if (rat) {
    score += rat;
    reasons.push(`+${rat} rationale`);
  }
  for (const [re, w, why] of HEDGES) {
    if (re.test(text)) {
      score += w;
      reasons.push(`${w} ${why}`);
    }
  }
  if (/\?/.test(text)) {
    score -= 2;
    reasons.push('-2 question mark');
  }
  return { score: Math.max(score, -6), reasons };
}

// Scores a whole text (issue, comment or page). Returns the best-scoring passage.
// opts.prev = text of the previous comment / the issue description (thread context).
function analyseText(text, opts = {}) {
  const lines = String(text || '')
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  const cands = [];
  const prose = [];
  let tableState = null;

  for (const line of lines) {
    if (line.startsWith('|')) {
      if (/^[\s|:\-]+$/.test(line)) continue;
      const cells = line.replace(/^\||\|$/g, '').split('|').map((c) => c.trim()).filter(Boolean);
      const rowText = cells.join(' ; ');
      if (!tableState) {
        tableState = { decisionTable: /decision/i.test(rowText) };
        if (tableState.decisionTable) continue;
      }
      const sc = scoreSegment(rowText);
      if (tableState.decisionTable) {
        sc.score += 4;
        sc.reasons.push('+4 row in a decisions table');
      }
      cands.push({ text: rowText, score: sc.score, reasons: sc.reasons, kind: 'row' });
      continue;
    }
    tableState = null;
    prose.push(...splitSentences(line));
  }

  for (let i = 0; i < prose.length; i++) {
    const one = scoreSegment(prose[i]);
    cands.push({ text: prose[i], score: one.score, reasons: one.reasons, kind: 'single', idx: i });
    if (i + 1 < prose.length) {
      const pair = prose[i] + ' ' + prose[i + 1];
      const two = scoreSegment(pair);
      cands.push({ text: pair, score: two.score, reasons: two.reasons, kind: 'pair', idx: i });
    }
  }

  if (!cands.length) return { score: 0, best: '', reasons: [] };
  cands.sort((a, b) => b.score - a.score);
  const top = cands[0];

  // A short label ("Decision: Login") on its own is useless as evidence: attach its body.
  let bestText = top.text;
  if (top.kind === 'single' && wordCount(bestText) < 8) {
    for (const s of [prose[top.idx + 1], prose[top.idx + 2]].filter(Boolean)) {
      if (wordCount(bestText) >= 40) break;
      bestText += ' ' + s;
    }
  }

  let score = top.score;
  const reasons = [...top.reasons];
  if (opts.prev && score >= 1.5 && QUESTIONISH.test(opts.prev) && RESOLVES.test(String(text).replace(PREFIX, ''))) {
    score += 2;
    reasons.push('+2 answers an open question in the thread');
  }
  return { score, best: bestText, reasons };
}

module.exports = { analyseText, scoreSegment, splitSentences, DEFAULT_THRESHOLD, BORDER };