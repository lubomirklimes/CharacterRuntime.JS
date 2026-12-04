// Preloaded with `node --import ./register-import-log.mjs`: records every resolved module URL into the file named by IMPORT_LOG.
import { register } from 'node:module';

if (process.env.IMPORT_LOG) register('./import-log.mjs', import.meta.url, { data: { log: process.env.IMPORT_LOG } });
