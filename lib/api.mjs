import { createWriteStream } from 'node:fs';
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as wait } from 'node:timers/promises';

export const ENDPOINTS = JSON.parse(await readFile(new URL('./endpoints.json', import.meta.url), 'utf8'));

export const digits = (number) => String(number ?? '').replace(/\D/g, '');

const BASE = 'https://api.justcall.io';
const UNCERTAIN = 'This may or may not have happened, so check in JustCall before you repeat it.';
// A POST that only looks something up.
export const isRead = (name) => ENDPOINTS[name].method === 'GET' || name === 'texts-checkreply';

// uncertain: a change may have happened. status: the HTTP status, when there was an answer.
export class JustCallError extends Error {
  constructor(message, { uncertain = false, status } = {}) {
    super(message);
    Object.assign(this, { uncertain, status });
  }
}

export const accountsPath = (env = process.env) =>
  path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'justcall', 'accounts.json');

async function readAccounts(env) {
  const file = accountsPath(env);
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch {
    // The parser's own message can quote the file, and the file holds secrets.
    throw new JustCallError(`${file} is not valid JSON. Fix it, or delete it and run: justcall setup <account>`);
  }
}

export async function saveAccount(name, credentials, env = process.env) {
  const file = accountsPath(env);
  const accounts = await readAccounts(env);
  accounts[name] = credentials;
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  // A new private file swapped into place, so no one can read it early and a crash cannot empty it.
  const temporary = `${file}.${process.pid}`;
  await writeFile(temporary, `${JSON.stringify(accounts, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, file);
  return file;
}

export async function listAccounts(env = process.env) {
  const { JUSTCALL_API_KEY: api_key, JUSTCALL_API_SECRET: api_secret } = env;
  return { ...await readAccounts(env), ...((api_key || api_secret) && { environment: { api_key, api_secret } }) };
}

// There is no default account on purpose. With several, a guess would text a customer from the wrong business.
export async function pickAccount(name, env = process.env) {
  const accounts = await listAccounts(env);
  const names = Object.keys(accounts);
  if (!names.length) throw new JustCallError('No JustCall account is set up. Run in a terminal: justcall setup <account>');
  if (!name && names.length > 1) throw new JustCallError(`Several accounts are set up. Add --account with one of: ${names.join(', ')}`);
  const chosen = name ?? names[0];
  if (!Object.hasOwn(accounts, chosen)) throw new JustCallError(`No account named "${chosen}". Accounts: ${names.join(', ')}`);
  // A key loaded from a file can end in a hidden line break, which no header accepts.
  const [api_key, api_secret] = [accounts[chosen].api_key, accounts[chosen].api_secret].map((value) => value?.trim());
  if (!api_key || !api_secret) throw new JustCallError(`Account "${chosen}" needs both an API key and an API secret`);
  return { name: chosen, api_key, api_secret };
}

// Seconds until a rate limit resets, by JustCall's own clock (the Date header), so a wrong clock
// on this computer does not matter. NaN when a header is missing.
const secondsLeft = (res, header) =>
  Number(res.headers.get(header) ?? NaN) - Date.parse(res.headers.get('date')) / 1000;

const burstWait = (res, fallback) => {
  const seconds = secondsLeft(res, 'x-rate-limit-burst-reset');
  return Number.isFinite(seconds) ? Math.min(60, Math.max(1, seconds)) : fallback;
};

// JustCall can answer 200 and put the reason for a failure in "status". These are its good words for a write.
// Only exact wordings, because a failure can put its own sentence here, such as "SMS cannot be sent successfully".
const GOOD_STATUS = /^(success|active|dnca|approved|pending|2\d\d|(sms|mms) sent successfully)$/i;

async function audioType(file) {
  const handle = await open(file);
  try {
    const { buffer } = await handle.read(Buffer.alloc(12), 0, 12);
    if (buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 12) === 'WAVE') return 'wav';
    if (buffer.toString('latin1', 0, 3) === 'ID3' || (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0)) return 'mp3';
    return null;
  } finally {
    await handle.close();
  }
}

export class Client {
  #pause = 0;

  constructor({ api_key, api_secret }, { base = BASE, sleep = wait, warn = () => {} } = {}) {
    Object.assign(this, { base, sleep, warn });
    this.authorization = `${api_key}:${api_secret}`;
    // The longer one first, in case one contains the other.
    const secrets = [api_secret, api_key].sort((a, b) => b.length - a.length);
    this.redact = (text) => secrets.reduce((t, secret) => t.replaceAll(secret, '***'), text);
  }

  // Sends one request, and hands the answer to `receive`. Repeating a write whose answer was lost could
  // text someone twice, so only reads repeat. A 429 was refused before it ran, so anything may repeat after it.
  async #send(name, { ids = [], query = {}, body }, receive, timeout) {
    const { method, route } = ENDPOINTS[name];
    const read = isRead(name);
    const rest = [...ids];
    const url = new URL(this.base + route.replace(/\{\w+\}/g, () => encodeURIComponent(rest.shift())));
    for (const [key, value] of Object.entries(query)) for (const one of [value].flat()) url.searchParams.append(key, one);
    for (let drops = 0, refusals = 0; ;) {
      if (this.#pause) await this.sleep(this.#pause * 1000);
      this.#pause = 0;
      let res;
      let answer;
      try {
        res = await fetch(url, {
          method,
          headers: {
            Authorization: this.authorization, Accept: 'application/json', 'x-justcall-client': 'justcall-plugin', ...(body && { 'Content-Type': 'application/json' }),
          },
          body: body && JSON.stringify(body),
          // Following a redirect would turn a POST into a GET, and report success for something never sent.
          redirect: read ? 'follow' : 'manual',
          signal: AbortSignal.timeout(timeout),
        });
        answer = res.ok ? await receive(res) : await res.text();
      } catch (error) {
        if (error.syscall) throw error; // the disk, not JustCall
        const reason = this.redact(error.cause?.code ?? error.message);
        if (!read && !/^(ECONNREFUSED|ENOTFOUND)$/.test(reason)) throw new JustCallError(`No answer from JustCall (${reason}). ${UNCERTAIN}`, { uncertain: true });
        if (++drops === 3) throw new JustCallError(`JustCall could not be reached (${reason})`);
        await this.sleep(1000 * drops);
        continue;
      }
      if (res.status === 429) {
        if (res.headers.get('x-rate-limit-remaining') === '0') {
          const minutes = Math.ceil(secondsLeft(res, 'x-rate-limit-reset') / 60);
          throw new JustCallError(`The hourly JustCall limit is used up${minutes > 0 ? `. It resets in ${minutes} minutes` : ''}. Nothing was sent.`, { status: 429 });
        }
        if (++refusals === 5) throw new JustCallError(`JustCall refused this 5 times for too many requests, so nothing was sent. ${this.#reason(answer)}`, { status: 429 });
        this.#pause = burstWait(res, 5 * 2 ** (refusals - 1));
        continue;
      }
      if (res.headers.get('x-rate-limit-burst-remaining') === '0') this.#pause = burstWait(res, 5);
      if (res.ok) return answer;
      if (res.status >= 500 && read && ++drops < 3) {
        await this.sleep(1000 * drops);
        continue;
      }
      // Only a 4xx is a clear no. A redirect can follow a change that was made.
      const uncertain = !read && !(res.status >= 400 && res.status < 500);
      throw new JustCallError(`HTTP ${res.status}: ${this.#reason(answer)}${uncertain ? ` ${UNCERTAIN}` : ''}`, { uncertain, status: res.status });
    }
  }

  #reason(text) {
    let json;
    try { json = JSON.parse(text); } catch { /* a page or plain text, shown as it is */ }
    const message = json?.message ?? json?.error?.message ?? json?.error ?? json?.status;
    return this.redact(typeof message === 'string' ? message : text).slice(0, 500) || 'no reason given';
  }

  async call(name, request = {}) {
    const text = await this.#send(name, request, (res) => res.text(), 30_000);
    const read = isRead(name);
    let json;
    try { json = JSON.parse(text); } catch { /* handled below */ }
    if (json === null || typeof json !== 'object') {
      throw new JustCallError(`JustCall's answer was not JSON: ${this.redact(text).slice(0, 200)}${read ? '' : ` ${UNCERTAIN}`}`, { uncertain: !read });
    }
    const { status, status_code } = json;
    if (/^(failed|error)$/i.test(status) || Number(status_code) >= 400) {
      const uncertain = !read && Number(status_code) >= 500;
      throw new JustCallError(`JustCall answered ${this.redact(String(status || status_code))}: ${this.redact(text).slice(0, 500)}${uncertain ? ` ${UNCERTAIN}` : ''}`, { status: Number(status_code) || undefined, uncertain });
    }
    // An object here is the state of a contact, and not an outcome.
    const plainStatus = status !== undefined && status !== null && typeof status !== 'object' && status !== true;
    if (!read && ((plainStatus && !GOOD_STATUS.test(status)) || /^false$/i.test(json.success) || json.error || Object.keys(json.errors ?? {}).length)) {
      throw new JustCallError(`This is not a clear success, and JustCall answered: ${this.redact(text).slice(0, 500)} ${UNCERTAIN}`, { uncertain: true });
    }
    return json;
  }

  // Every record of a list. Paging by number is the only way that works on all of them: some leave out
  // current_page and the total, and next_page_link can lose the filters.
  async all(name, { query = {}, ...request } = {}) {
    const records = new Map();
    let total;
    for (let page = 0; ; page++) {
      const answer = await this.call(name, { ...request, query: { per_page: ENDPOINTS[name].query.per_page?.max ?? 100, ...query, page } });
      // A failed list can put the reason in "status" next to an empty list, which would read as "nobody".
      if (typeof answer.status === 'string' && !/^success$/i.test(answer.status)) throw new JustCallError(`${name} answered: ${this.redact(answer.status)}`);
      if (!Array.isArray(answer.data)) throw new JustCallError(`${name} page ${page} has no list of records, so the result would be incomplete`);
      if (page === 0) total = answer.total_count ?? answer.total_texts ?? answer.total;
      const before = records.size;
      for (const record of answer.data) {
        // An id of 0 is no id. Two people who share it are two people.
        const key = [record.id, record.call_id].find((id) => id && String(id) !== '0') ?? JSON.stringify(record);
        if (!records.has(key)) records.set(key, record);
      }
      // A list that starts at page 1 gives the same records for pages 0 and 1, so page 2 decides.
      if (records.size === before && !(page === 1 && answer.data.length)) break;
    }
    if (records.size < total) {
      const problem = `${name} gave ${records.size} records and said there are ${total}`;
      // This total also counts people who were removed from the campaign.
      if (name !== 'sales-dialer-campaign-contacts-list') throw new JustCallError(`${problem}. Something may have been deleted during the read, so run it again.`);
      this.warn(`note: ${problem}, which includes past contacts`);
    }
    return [...records.values()];
  }

  // Streams a recording to disk. `nameFor` turns 'wav' or 'mp3' into the final file name.
  // JustCall sends the file itself. If it ever redirects to another host, fetch drops the Authorization header.
  async download(id, nameFor) {
    const part = `${nameFor('audio')}.part`;
    try {
      await this.#send('call-recording-download', { ids: [id] }, (res) => pipeline(Readable.fromWeb(res.body), createWriteStream(part)), 600_000);
      const type = await audioType(part);
      if (!type) throw new JustCallError('JustCall sent something that is not a recording');
      const file = nameFor(type);
      await rename(part, file);
      return file;
    } finally {
      await rm(part, { force: true });
    }
  }
}
