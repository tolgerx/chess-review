const fs = require('fs');
const path = require('path');

const analysisPath = path.resolve(process.argv[3] || path.join(__dirname, 'analysis.json'));
const analysis = JSON.parse(fs.readFileSync(analysisPath, 'utf8'));
const tpl = fs.readFileSync(path.join(__dirname, 'template.html'), 'utf8');

// Chess.com "Neo" piece set (WebP 300px with alpha, mirrored from chess.com's neo theme)
const pieceFiles = ['K','Q','R','B','N','P','k','q','r','b','n','p'];
const pieces = {};
for (const p of pieceFiles){
  const file = (p === p.toUpperCase() ? 'w' : 'b') + p.toUpperCase();
  const buf = fs.readFileSync(path.join(__dirname, 'pieces_neo_webp', file + '.webp'));
  pieces[p] = 'data:image/webp;base64,' + buf.toString('base64');
}

// Lichess open-source "standard" sound set (base64 mp3, embedded)
const soundFiles = { move: 'move.mp3', capture: 'capture.mp3', check: 'check.mp3', promote: 'promote.mp3', end: 'end.mp3' };
const sounds = {};
for (const [k, f] of Object.entries(soundFiles)){
  const p = path.join(__dirname, 'sounds', f);
  if (fs.existsSync(p)) sounds[k] = 'data:audio/mpeg;base64,' + fs.readFileSync(p).toString('base64');
}

// chess.js (BSD-2-Clause, 1.0.0-beta.8, dist/cjs) 内嵌进页面，用于分支试走的合法性生成
const chessSrc = fs.readFileSync(path.join(__dirname, 'node_modules', 'chess.js', 'dist', 'cjs', 'chess.js'), 'utf8');
const chessWrap = '(function(){var exports={},module={exports:exports};\n' + chessSrc + '\nwindow.ChessLib = module.exports.Chess || exports.Chess;})();';

// Stockfish 19 Lite（single 单线程 WASM，约 1.85MB）内嵌进页面：仅用于分支局面的实时评估（Blob Worker 里跑）
const liteDir = path.join(__dirname, 'node_modules', 'stockfish', 'bin');
const liteJs = fs.readFileSync(path.join(liteDir, 'stockfish-19-lite-single.js'), 'utf8');
const liteWasmB64 = fs.readFileSync(path.join(liteDir, 'stockfish-19-lite-single.wasm')).toString('base64');
const sfLite = 'window.__SF_LITE__ = ' + JSON.stringify({ js: liteJs, wasm: liteWasmB64 }) + ';';


let out = tpl;
out = out.split('__DATA_JSON__').join(JSON.stringify(analysis));
out = out.split('__PIECES_JSON__').join(JSON.stringify(pieces));
out = out.split('__SOUNDS_JSON__').join(JSON.stringify(sounds));
out = out.split('/*__CHESSLIB__*/').join(chessWrap);
out = out.split('/*__SF_LITE__*/').join(sfLite);

const outPath = process.argv[2] || path.join(__dirname, 'out.html');
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, out);
console.log('Built', outPath, (out.length / 1024).toFixed(1) + ' KB');
