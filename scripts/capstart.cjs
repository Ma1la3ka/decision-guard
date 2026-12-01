const L = require('fs').readFileSync('logs-fresh-A.txt', 'utf8').split('\n');
const first = L.findIndex((l) => l.includes('Local daily limit'));
const before = L.slice(0, first < 0 ? L.length : first);
const c = (s) => before.filter((l) => l.includes(s)).length;
console.log('first limit line at', first, 'of', L.length);
console.log('before it: comment triggers', c('[trigger] comment issue='), '| ticket triggers', c('[trigger] issue CREATED'), '| page triggers', c('[trigger] page='));