// Reads direction: what a decision restricts/requires, and what new work does.

const norm = (t) => String(t || '').toLowerCase().replace(/’/g, "'");

function decisionStance(text) {
  const t = norm(text);
  const out = { restrict: 0, require: 0, replace: false, reasons: [] };

  const R = [
    [/\b(not|never|no|won'?t|wont|don'?t|dont|cannot|can'?t|avoid\w*|ban(ned)?|prohibit\w*|forbid\w*|reject\w*|ruled?\s+out|must\s+not|mustn'?t|stop\w*|without)\b/, 'prohibition'],
    [/\b(only|sole|solely|exclusive\w*|no\s+exceptions)\b/, 'exclusive'],
    [/\b(instead\s+of|rather\s+than)\b/, 'alternative rejected'],
    [/\b(drop\w*|deprecat\w*|sunset\w*|retir\w*|decommission\w*)\b/, 'retirement'],
    [/\b(stays?|remain\w*|kept)\s+(in|within|on|inside)\b/, 'containment'],
  ];
  for (const [re, why] of R) {
    if (re.test(t)) {
      out.restrict++;
      out.reasons.push(why);
    }
  }
  if (/\b(supersede\w*|replac\w*|switch\w*\s+(to|from)|(mov|migrat)\w*\s+(off|away|from)|moving\s+off)\b/.test(t)) {
    out.replace = true;
    out.restrict++;
    out.reasons.push('replaces something');
  }
  if (
    /\b(must|always|required?|mandatory|standardi[sz]e\w*|(go|going)\s+with|stick(ing)?\s+with|from\s+now\s+on|every|(will|ll)\s+(use|keep|stay|remain|go)|keep\s+using|stays?|remain\w*)\b/.test(t)
  ) {
    out.require++;
    out.reasons.push('requirement');
  }
  return out;
}

const STRONG = /\b(add|adding|adds|introduc\w*|implement\w*|integrat\w*|enabl\w*|build\w*|creat\w*|launch\w*|ship\w*|roll\s*out|set\s*up|(switch|migrat|mov)\w*\s+to|adopt\w*|install\w*)\b/;
const WEAK = /\b(us(e|es|ed|ing)|stor(e|es|ed|ing)|sav(e|es|ed|ing)|persist\w*|send\w*|poll\w*|cach\w*|collect\w*|track\w*|log(s|ged|ging)?|upload\w*|sync\w*|call\w*|expos\w*|connect\w*|support\w*|host\w*|push\w*|fetch\w*|stream\w*)\b/;
const REMOVE = /\b(remov\w*|drop\w*|delet\w*|disabl\w*|deprecat\w*|retir\w*|sunset\w*|stop\w*|strip\w*|decommission\w*|rip\s+out|get\s+rid|turn\s+off|kill\w*|clean\s*up)\b/;
const CONTINUE = /\b(fix\w*|improv\w*|harden\w*|extend\w*|expand\w*|optimi[sz]\w*|updat\w*|refactor\w*|tun(e|ing)\w*|maintain\w*|patch\w*|upgrade\w*|enhanc\w*|speed\s+up|tweak\w*)\b/;
const NEG = /\b(not|never|without|don'?t|dont|won'?t|no\s+longer)\b[^.;\n]{0,20}\b(add|use|using|implement\w*|integrat\w*|enable|send\w*|poll\w*|stor\w*|cach\w*|build\w*)/;

// kind: 'issue' | 'comment'. A brand-new ticket defaults to "proposes work".
function workStance(text, kind) {
  const t = norm(text);
  const s = { adopt: false, remove: false, continue: false, reasons: [] };
  const strong = STRONG.test(t);
  const weak = WEAK.test(t);
  const rem = REMOVE.test(t);
  const cont = CONTINUE.test(t);

  if (rem && !strong) {
    s.remove = true;
    s.reasons.push('removes or retires');
  } else if (NEG.test(t)) {
    s.remove = true;
    s.reasons.push('negated action');
  } else if (strong || weak) {
    s.adopt = true;
    s.reasons.push('introduces or uses');
  } else if (kind === 'issue') {
    s.adopt = true;
    s.reasons.push('new ticket assumed to propose work');
  }
  if (cont && !rem) {
    s.continue = true;
    s.reasons.push('continues or extends');
  }
  return s;
}

// How strongly do decision and work contradict each other? (+ conflict, - agreement)
function polarity(dec, work) {
  const reasons = [];
  let adj = 0;
  const dRestrict = dec.restrict > 0;
  const dRequire = dec.require > 0;

  if (dRestrict && work.adopt) {
    adj = 2.5;
    reasons.push('decision restricts, new work adopts');
  } else if (dRestrict && work.continue) {
    adj = dec.replace ? 2.5 : 1;
    reasons.push(dec.replace ? 'decision replaced this, work continues it' : 'decision restricts, work extends it');
  } else if (dRestrict && work.remove) {
    adj = -3;
    reasons.push('work removes what the decision restricts (agreement)');
  } else if (dRequire && work.remove) {
    adj = 2.5;
    reasons.push('work removes what the decision requires');
  }
  return { adj, reasons };
}

module.exports = { decisionStance, workStance, polarity };