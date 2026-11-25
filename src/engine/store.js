// Decision store: holds decisions, tracks supersession. Serialisable for Forge storage later.
const { tokens, keyTerms, coverage } = require('./text');
const { decisionStance } = require('./stance');

class DecisionStore {
  constructor(corpus) {
    this.corpus = corpus;
    this.decisions = [];
  }

  // d: { id, location, order, text, context, score }
  add(d) {
    const stance = decisionStance(d.text);
    const rec = {
      ...d,
      stance,
      keyTerms: keyTerms(d.text, d.context, this.corpus, 8),
      status: 'active',
      supersededBy: null,
    };
    if (stance.replace) {
      const stems = new Set(tokens(`${rec.text} ${rec.context || ''}`));
      for (const old of this.decisions) {
        if (old.status !== 'active' || old.order >= rec.order) continue;
        if (coverage(old.keyTerms, stems, this.corpus) >= 0.4) {
          old.status = 'superseded';
          old.supersededBy = rec.id;
        }
      }
    }
    this.decisions.push(rec);
    return rec;
  }

  active() {
    return this.decisions.filter((d) => d.status === 'active');
  }
}

module.exports = { DecisionStore };