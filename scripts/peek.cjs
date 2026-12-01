const d = require('../export.json');
const c = {};
d.decisions.forEach((x) => { const k = (x.source && x.source.type) + '/' + x.origin; c[k] = (c[k] || 0) + 1; });
console.log('decisions:', d.decisions.length, c);
console.log('alerts:', d.alerts.length);