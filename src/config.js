import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

export function readConfig(file, env = process.env) {
  let disk = {};
  try { disk = parseEnv(readFileSync(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  return { ...disk, ...env };
}
