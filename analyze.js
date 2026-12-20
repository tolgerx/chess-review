'use strict';

// CLI wrapper: PGN -> analysis JSON (Stockfish 19 WASM, parallel worker_threads)
const fs = require('fs');
const path = require('path');
const { analyzePgn } = require('./src/analyzer');

const pgnPath = path.resolve(process.argv[2] || path.join(__dirname, 'game.pgn'));
const outJsonPath = path.resolve(process.argv[3] || path.join(__dirname, 'analysis.json'));
const depth = Number(process.env.DEPTH || 18);
const workers = process.env.WORKERS ? Number(process.env.WORKERS) : undefined;

(async () => {
  const raw = fs.readFileSync(pgnPath, 'utf8');
  const result = await analyzePgn(raw, {
    depth,
    workers,
    onProgress: (p) => {
      if (p.phase === 'analyzing' && (p.done % 20 === 0 || p.done === p.total)) {
        console.log(`  [${(p.elapsedMs / 1000).toFixed(1)}s] ${p.done}/${p.total}`);
      }
    },
  });
  fs.mkdirSync(path.dirname(outJsonPath), { recursive: true });
  fs.writeFileSync(outJsonPath, JSON.stringify(result), 'utf8');
  console.log('Wrote', outJsonPath, 'positions:', result.positions.length, 'depth:', result.engine.depth);
})().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
