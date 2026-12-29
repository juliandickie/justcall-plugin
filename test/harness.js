import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { saveAccount } from '../lib/api.mjs';
import { run } from '../lib/cli.mjs';
import { startMock } from './mock.js';

// One saved account, one stand-in API, and the command. `io` overrides what the command is given.
export async function start() {
  const mock = await startMock();
  const dir = await mkdtemp(path.join(os.tmpdir(), 'justcall-'));
  const env = { XDG_CONFIG_HOME: dir };
  const slept = [];
  const io = {};
  await saveAccount('main', { api_key: 'key', api_secret: 'secret' }, env);
  const justcall = async (...argv) => {
    const out = []; const err = [];
    const code = await run(argv, { base: mock.base, env, out: (s) => out.push(s), err: (s) => err.push(s), sleep: async (ms) => { slept.push(ms / 1000); }, ...io });
    return { code, out: out.join('\n'), err: err.join('\n'), json: () => JSON.parse(out.join('\n')) };
  };
  return { mock, dir, env, slept, io, justcall, stop: async () => { mock.stop(); await rm(dir, { recursive: true }); } };
}
