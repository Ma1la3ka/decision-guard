// Text utilities: tokenising, stemming, corpus statistics (IDF), key terms.
const STOP = new Set(
  (
    'a an the and or but if then else of to in on at by for with from as is are was were be been being it its this that ' +
    'these those i we you they he she them our your their my me us not no do does did done doing have has had having will ' +
    'would can could should shall may might must just also very so too than there here what which who whom when where why ' +
    'how into onto over under about after before again further once more most other some such own same both each few any ' +
    'all up down out off per via ok okay yes yeah thanks thank please pls hi hey let lets get got going gone make made ' +
    'need needs needed want wants one two ticket issue use uses used using cannot cant wont dont isnt doesnt didnt ' +
    'still already because since while'
  ).split(/\s+/)
);

const ALIAS = {
  postgresql: 'postgres',
  postgre: 'postgres',
  mongodb: 'mongo',
  k8s: 'kubernetes',
  js: 'javascript',
  ts: 'typescript',
  otps: 'otp',
};

function stem(w) {
  if (w.length <= 3) return w;
  let s = w;
  if (/ies$/.test(s) && s.length > 4) s = s.slice(0, -3) + 'y';
  else if (/ing$/.test(s) && s.length > 5) s = s.slice(0, -3);
  else if (/ed$/.test(s) && s.length > 4) s = s.slice(0, -2);
  else if (/es$/.test(s) && s.length > 4) s = s.slice(0, -2);
  else if (/s$/.test(s) && !/ss$/.test(s)) s = s.slice(0, -1);
  // flagged -> flagg -> flag, stopping -> stopp -> stop (but keep poll, pass, stuff, buzz)
  if (/([b-df-hj-np-tv-xz])\1$/.test(s) && !/(ll|ss|zz|ff)$/.test(s)) s = s.slice(0, -1);
  if (/e$/.test(s) && s.length > 3) s = s.slice(0, -1);
  return s;
}

function tokens(text) {
  const raw = String(text || '').toLowerCase().replace(/['’]/g, '').match(/[a-z0-9]+/g) || [];
  return raw
    .filter((t) => t.length > 1 && !STOP.has(t) && !/^\d+$/.test(t))
    .map((t) => ALIAS[t] || t)
    .map(stem);
}

class Corpus {
  constructor() {
    this.N = 0;
    this.df = new Map();
  }
  addDoc(text) {
    const set = new Set(tokens(text));
    this.N++;
    for (const t of set) this.df.set(t, (this.df.get(t) || 0) + 1);
  }
  idf(t) {
    const df = this.df.get(t) || 0;
    return Math.log(1 + (this.N - df + 0.5) / (df + 0.5));
  }
  toJSON() {
    return { N: this.N, df: [...this.df] };
  }
  static fromJSON(j) {
    const c = new Corpus();
    c.N = j.N;
    c.df = new Map(j.df);
    return c;
  }
}

// The k most informative stems of a passage (context counts half).
function keyTerms(text, context, corpus, k = 8) {
  const counts = new Map();
  for (const t of tokens(text)) counts.set(t, (counts.get(t) || 0) + 1);
  for (const t of tokens(context)) counts.set(t, (counts.get(t) || 0) + 0.5);
  return [...counts.entries()]
    .map(([t, tf]) => [t, corpus.idf(t) * (tf >= 1 ? 1 + Math.log(tf) : 0.5)])
    .sort((a, b) => b[1] - a[1])
    .slice(0, k)
    .map((x) => x[0]);
}

// Share of the decision's key-term "importance" that the work item also mentions.
function coverage(terms, stemSet, corpus) {
  let total = 0;
  let hit = 0;
  for (const t of terms) {
    const w = corpus.idf(t);
    total += w;
    if (stemSet.has(t)) hit += w;
  }
  return total ? hit / total : 0;
}

module.exports = { tokens, stem, Corpus, keyTerms, coverage };