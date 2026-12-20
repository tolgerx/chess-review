'use strict';

// CLI wrapper: analysis JSON + template.html + assets -> single-file offline HTML
const fs = require('fs');
const path = require('path');
const { renderOfflineReviewPage } = require('./src/renderer');

const outPath = path.resolve(process.argv[2] || path.join(__dirname, 'out.html'));
const analysisPath = path.resolve(process.argv[3] || path.join(__dirname, 'analysis.json'));

const analysis = JSON.parse(fs.readFileSync(analysisPath, 'utf8'));
const html = renderOfflineReviewPage(analysis);

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, html, 'utf8');
console.log('Built', outPath, (Buffer.byteLength(html, 'utf8') / 1024).toFixed(1) + ' KB');
