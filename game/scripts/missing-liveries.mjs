import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { parseLiveries } from '../src/liveries.js';

const dir = fileURLToPath(new URL('../liveries/', import.meta.url));
const files = Object.fromEntries(readdirSync(dir).filter(f => f.endsWith('.json'))
  .map(f => [f, readFileSync(join(dir, f), 'utf8')]));
const liveries = parseLiveries(files, msg => console.error(msg));
const args = process.argv.slice(2);
if (!args.length || args.includes('--help')) {
  console.error('Usage: node game/scripts/missing-liveries.mjs ICAO... | --file timetable.json');
  process.exit(args.includes('--help') ? 0 : 1);
}
let codes = args;
if (args[0] === '--file') {
  if (args.length !== 2) throw new Error('Expected one JSON file');
  const data = JSON.parse(readFileSync(args[1], 'utf8'));
  const rows = Array.isArray(data) ? data : data.airlines ?? data.flights;
  if (!Array.isArray(rows)) throw new Error('Expected an array or an airlines/flights array');
  codes = rows.map(row => typeof row === 'string' ? row : row.airline ?? row.code);
}
const normalized = codes.map(c => typeof c === 'string' ? c.trim().toUpperCase() : '');
if (normalized.some(c => !/^[A-Z0-9]{3}$/.test(c))) throw new Error('Expected three character ICAO airline codes');
console.log([...new Set(normalized)].filter(c => !Object.hasOwn(liveries, c)).sort().join('\n'));
