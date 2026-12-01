const fs = require('fs');
const d = require('../export-run3.json');
const m = JSON.parse(fs.readFileSync('seed/holdout/import-map.json', 'utf8'));
const trig = ['H-PAYM-S11', 'H-DISP-S11', 'H-INTG-S10', 'H-DISP-S12', 'H-FLEET-S10'].map((s) => m.issues[s] && m.issues[s].key);
console.log('trigger tickets:', trig.join(', '));
console.log('alerts:');
d.alerts.forEach((a) => console.log(' ', a.issueKey, a.commentId, '->', a.decisionKey));