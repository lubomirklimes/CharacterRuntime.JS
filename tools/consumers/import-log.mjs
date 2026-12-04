// Module resolution hook of the Node.js consumers (registered by register-import-log.mjs, runs in the loader thread): appends every
// resolved module URL to the log file the registration names, so the checker can verify which package modules a consumer loaded.
import { appendFileSync } from 'node:fs';

let log = null;

export function initialize(data) {
  log = data.log;
}

export async function resolve(specifier, context, nextResolve) {
  const result = await nextResolve(specifier, context);
  if (log !== null) appendFileSync(log, result.url + '\n');
  return result;
}
