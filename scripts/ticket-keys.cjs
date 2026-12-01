const fs = require('fs');
const path = require('path');
const map = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'seed', 'holdout', 'import-map.json'), 'utf8'));
console.log(Object.values(map.issues).map((i) => i.key).join(','));