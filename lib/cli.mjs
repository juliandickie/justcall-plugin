import { readFile, stat } from 'node:fs/promises';
import { buffer as readStream } from 'node:stream/consumers';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { Client, ENDPOINTS, JustCallError, accountsPath, digits, isRead, listAccounts, pickAccount, saveAccount } from './api.mjs';
import { toCsv } from './csv.mjs';
import { LOAD_COLUMNS, REPLY_COLUMNS, REPORT_COLUMNS, callPack, campaignLoad, isDay, needsReply, oddLength, report, restrictedNumbers, restrictionsOf, tail } from './workflows.mjs';

const RECORDING = 'call-recording-download';
const idsOf = (name) => [...ENDPOINTS[name].route.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
const pages = (name) => Boolean(ENDPOINTS[name].query?.page);

const TEXT = { type: 'string' };

// An older Excel file is not UTF-8, and its accents would overwrite good names with damaged ones.
function readText(bytes) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { throw new JustCallError('The file is not UTF-8. Save it again as UTF-8, which Excel calls "CSV UTF-8"'); }
}

const WORKFLOWS = {
  'call-pack': {
    title: 'One call as files: details, AI summary, transcript and recording',
    usage: '<call id or sid> --out <folder>',
    ids: 1,
    options: { out: TEXT },
    async run(client, [id], { out: folder }, { out }) {
      if (!folder) throw new JustCallError('--out <folder> is required');
      const pack = await callPack(client, id, folder);
      out(JSON.stringify(pack, null, 2));
      return pack.errors.length ? 1 : 0;
    },
  },
  'needs-reply': {
    title: 'Missed calls, voicemails and messages that nobody has answered, as CSV',
    usage: '--from <date> [--to <date>] [--justcall_number <number>]',
    ids: 0,
    options: { from: TEXT, to: TEXT, justcall_number: TEXT },
    async run(client, _, flags, { out, err, now }) {
      const { rows, notes } = await needsReply(client, flags, now);
      out(toCsv(REPLY_COLUMNS, rows));
      notes.forEach((note) => err(note));
      return 0;
    },
  },
  report: {
    title: 'Calls and texts for each agent or number, for up to one month, as CSV',
    usage: '--from <date> --to <date> [--by agent|number]',
    ids: 0,
    options: { from: TEXT, to: TEXT, by: TEXT },
    async run(client, _, flags, { out, err, now }) {
      const { rows, notes } = await report(client, flags, now);
      out(toCsv(REPORT_COLUMNS, rows));
      notes.forEach((note) => err(note));
      return 0;
    },
  },
  'campaign-load': {
    title: 'A CSV of leads into a Sales Dialer campaign, without anyone on a do-not-call list',
    usage: '<leads.csv> --campaign <id> [--yes]',
    ids: 1,
    options: { campaign: TEXT, yes: { type: 'boolean' } },
    async run(client, [file], flags, { out, err }) {
      const { rows, notes, ok } = await campaignLoad(client, readText(await readFile(file)), flags);
      out(toCsv(LOAD_COLUMNS, rows));
      notes.forEach((note) => err(note));
      return ok ? 0 : 1;
    },
  },
};

const flagsOf = (name) => {
  if (Object.hasOwn(WORKFLOWS, name)) return WORKFLOWS[name].options;
  const { query = {}, body } = ENDPOINTS[name];
  return {
    ...Object.fromEntries(Object.entries(query).map(([q, field]) => [q, { ...TEXT, multiple: field.type === 'array' }])),
    ...(pages(name) && { all: { type: 'boolean' } }),
    ...(body && { data: TEXT }),
    ...(name === RECORDING && { out: TEXT }),
    ...(!isRead(name) && { yes: { type: 'boolean' } }),
  };
};

const usage = (name) => {
  if (Object.hasOwn(WORKFLOWS, name)) return `justcall ${name} ${WORKFLOWS[name].usage}`;
  const { query = {}, body } = ENDPOINTS[name];
  return [`justcall ${name}`, ...idsOf(name).map((id) => `<${id}>`), ...Object.entries(query).filter(([, f]) => f.required).map(([q]) => `--${q} <value>`),
    ...(body ? ['--data <json>'] : []), ...(pages(name) ? ['[--all]'] : []), ...(name === RECORDING ? ['--out <file>'] : []), ...(isRead(name) ? [] : ['[--yes]'])].join(' ');
};

const HELP = () => `justcall - JustCall from the command line

Set up
  justcall setup <account>         save an API key (run it yourself in a terminal)
  justcall accounts                list the saved account names
  justcall help <command>          the fields of one command, and its page in the JustCall docs

Ready-made jobs
${Object.entries(WORKFLOWS).map(([name, { title }]) => `  ${usage(name).slice('justcall '.length)}  (${title})`).join('\n')}

Every API endpoint (each prints JSON)
${Object.entries(ENDPOINTS).map(([name, { title }]) => `  ${usage(name).slice('justcall '.length)}  (${title})`).join('\n')}

  --account <name>   which account to use, required when more than one is saved
  --yes              do it. Without it, a command that sends or changes anything only shows what it would do.
  --data             JSON text, a file path, or - for stdin
  --all              every page of a list
`;

function describe(fields, indent) {
  return Object.entries(fields).flatMap(([name, f]) => {
    const inner = f.type === 'array' ? f.items : f;
    const limits = [f.max && `at most ${f.max}`, f.maxItems && `at most ${f.maxItems} items`, inner.enum && `one of: ${inner.enum.join(', ')}`].filter(Boolean);
    const type = f.type === 'array' ? `list of ${inner.type}` : f.type;
    return [`${indent}${name}${f.required ? '*' : ''}  ${[type, ...limits].join(', ')}`, ...(inner.fields ? describe(inner.fields, `${indent}  `) : [])];
  });
}

function helpFor(name) {
  if (Object.hasOwn(WORKFLOWS, name)) return `${WORKFLOWS[name].title}\n${usage(name)}`;
  const { title, method, route, doc, query, body } = ENDPOINTS[name];
  return [`${title} - ${method} ${route}`, usage(name), `Docs: https://developer.justcall.io/reference/${doc}.md`,
    ...(query ? ['', 'Filters, each as --name value (* is required, and a list is given more than once)', ...describe(query, '  ')] : []),
    ...(body ? ['', 'Fields in --data (* is required)', ...describe(body, '  ')] : [])].join('\n');
}

// JustCall can ignore a field that it does not know, so a misspelled filter would answer for everyone.
// `text` is true for values from the command line, which are always text.
function check(fields, values, { text = false, where = '' } = {}) {
  const unknown = Object.keys(values).filter((name) => !Object.hasOwn(fields, name));
  return [
    ...unknown.map((name) => `${where}${name} is not a field here. The fields are: ${Object.keys(fields).join(', ')}`),
    ...Object.entries(fields).flatMap(([name, field]) => {
      if (values[name] === undefined || (field.required && typeof values[name] === 'string' && !values[name].trim())) return field.required ? [`${where}${name} is required`] : [];
      return checkValue(field, values[name], where + name, text);
    }),
  ];
}

function checkValue(field, value, name, text) {
  if (field.type === 'array') {
    if (!Array.isArray(value)) return [`${name} must be a list`];
    if (value.length > field.maxItems) return [`${name} has ${value.length} items, and JustCall takes at most ${field.maxItems}`];
    return value.flatMap((one, i) => checkValue(field.items, one, `${name}[${i}]`, text));
  }
  if (field.type === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return [`${name} must be an object`];
    return field.fields ? check(field.fields, value, { where: `${name}.` }) : [];
  }
  // JustCall's own examples write some numbers as text, so both are fine.
  const right = {
    number: (typeof value === 'number' || typeof value === 'string') && /^[+-]?\d+(\.\d+)?$/.test(String(value).trim()),
    boolean: text ? ['true', 'false'].includes(value) : typeof value === 'boolean',
    string: typeof value === 'string',
  }[field.type];
  if (!right) return [`${name} must be ${{ number: 'a number', boolean: 'true or false', string: 'text' }[field.type]}`];
  if (field.enum && !field.enum.map(String).includes(String(value))) return [`${name} must be one of: ${field.enum.join(', ')}`];
  if (Number(value) > field.max) return [`${name} can be at most ${field.max}`];
  return [];
}

// Rules that JustCall gives only in its text.
// JustCall treats a number as "contains", so a blank or short one could reach the whole account.
// Two numbers in one field, or one with an extension, would pass the do-not-contact check unseen.
function wrongNumbers(name, v) {
  const listed = [...[v.members ?? [], v.contacts ?? []].flat().map((one) => one?.phone_number), ...[v.other_numbers ?? []].flat().map((one) => one?.number)];
  const given = [v.contact_number, v.customer_number, v.phone_number, v.justcall_number, v.default_number, ...listed, ...[v.contact_numbers ?? []].flat()].filter((number) => number !== undefined);
  const wrong = given.filter((number) => digits(number).length < 5 || digits(number).length > 15 || !/^[\d\s+().-]*$/.test(number) || (oddLength(number) && !/remove|delete/.test(name))); // a wrong entry must still be able to go
  return wrong.length ? [`every phone number needs at least 5 digits and at most 15, with nothing else in the field. A +61 or +1 number has 11: ${wrong.map((number) => `"${number}"`).join(', ')}`] : [];
}

// JustCall sends a text at once when it gets no time, so a blank or odd one is refused.
function badTime(time) {
  if (time === undefined) return [];
  const [day, clock, ...rest] = String(time).split(' ');
  if (!isDay(day) || !/^([01]\d|2[0-3])(:[0-5]\d){2}$/.test(clock) || rest.length) return ['schedule_at must be written like 2026-12-31 14:30:00. Leave it out to send the text at once'];
  // Past in every time zone, because nothing here says which one JustCall uses.
  return Date.parse(`${day}T${clock}Z`) + 12 * 3600_000 < Date.now() ? ['schedule_at is in the past'] : [];
}

function rulesBroken(name, v) {
  const one = (fields, given = fields.map((f) => v[f])) => (given.filter((g) => (Array.isArray(g) ? g.length : g)).length === 1 ? [] : [`give one of ${fields.join(' and ')}, and only one`]);
  // JustCall uses only one of these, so a preview that shows both would be wrong.
  const clash = (used, ...ignored) => ignored.filter((f) => v[used] && v[f]).map((f) => `JustCall ignores ${f} when ${used} is given, so leave one of them out`);
  switch (name) {
    case 'texts-new': return badTime(v.schedule_at);
    case 'update-contact-status': case 'update-contact': case 'delete-contact':
      return [
        ...(v.id || v.contact_number ? [] : ['give an id, or a contact_number with at least 5 digits']),
        ...(name === 'update-contact-status' ? one(['add_to', 'remove_from']) : []),
        // For update-contact the pair is normal: the number is the new one for that id.
        ...(name === 'update-contact' ? [] : clash('id', 'contact_number')),
        // Otherwise a team-wide "do not call" would change one copy and look finished.
        ...(v.id && String(v.across_team) === 'true' ? ['across_team works only with contact_number. With an id, JustCall changes that one copy, so leave across_team out and repeat it for each id'] : []),
      ];
    case 'sales-dialer-remove-contact-from-campaign': // remove_all empties the campaign, even when a contact is named
      return one(['contact_id', 'phone_number', 'remove_all'], [v.contact_id, v.phone_number, v.remove_all === 'true']);
    case 'sd-bulk-delete-contacts': case 'sd-bulk-add-dnca':
      return one(['contact_ids', 'contact_numbers']);
    case 'sales-dialer-add-contact-to-campaign':
      return one(['contact_id', 'phone_number']);
    case 'whatsapp-message-send':
      return clash('template_id', 'body');
    case 'rcs-message-send':
      return clash('template_id', 'body', 'media_url');
    case 'call-list':
      return clash('ivr_digit', 'call_type', 'call_direction');
    default: return [];
  }
}

// What a change would hit, for changes that can reach more than the one record they name.
const contactMatches = (client, { id, contact_number, across_team }) => {
  if (id) return client.call('contact-get', { ids: [id] });
  return client.all('contacts-list', { query: { contact_number: digits(contact_number), ...(across_team !== undefined && { across_team }) } });
};
const contactsChanged = async (client, v) => {
  const found = await contactMatches(client, v);
  if (Array.isArray(found) && !found.length) client.warn('warning: no contact has exactly this number, but JustCall says that a change by number reaches every contact that contains it. Use an id instead.');
  return found;
};

// Those of the numbers that are restricted. A number that cannot be checked must be said, or it would look free.
const restrictedAmong = async (client, numbers) => {
  const short = numbers.filter((number) => tail(number).length < 8);
  if (short.length) client.warn(`warning: too short to check against the do-not-contact list: ${short.join(', ')}. Write each number with its country code.`);
  const restricted = await restrictedNumbers(client);
  return numbers.map((phone_number) => ({ phone_number, restricted: restrictionsOf(restricted, phone_number) })).filter((one) => one.restricted.length);
};

// A number alone hides the wrong person, and hides that someone asked not to be contacted.
const whoItReaches = async (client, { contact_number }) => ({
  saved_as: [...new Set((await contactMatches(client, { contact_number, across_team: 'true' })).map((c) => c.name || [c.first_name, c.last_name].filter(Boolean).join(' ') || '(no name)'))],
  restricted: (await restrictedAmong(client, [contact_number]))[0]?.restricted ?? [],
});

// A group message reaches every member, so its preview names those who asked not to be contacted.
const groupReaches = async (client, members) => {
  if (!Array.isArray(members) || !members.length || members.some((one) => !digits(one?.phone_number))) throw new JustCallError('JustCall did not give the number of everyone in this group, so they could not be checked against the do-not-contact list');
  return { restricted_members: await restrictedAmong(client, members.map((one) => one.phone_number)) };
};

const warnOneAgent = (client, { across_team }) => {
  if (String(across_team) !== 'true') client.warn('warning: this changes only the copies of the person who owns the key, and other team members can still call or text. Add "across_team": true to reach every copy.');
};

const LOOKUPS = {
  'texts-groups-create': (client, { members }) => groupReaches(client, members),
  'texts-groups-messages-send': async (client, _, ids) => {
    const group = await client.call('texts-groups-get', { ids });
    return { ...group, ...await groupReaches(client, (group.data ?? group).members) };
  },
  'texts-new': (client, v) => {
    // Its time zone is not known, and a time in the past is sent at once.
    if (v.schedule_at && Date.parse(`${v.schedule_at.replace(' ', 'T')}Z`) - 14 * 3600_000 < Date.now()) client.warn('warning: this schedule_at is less than 14 hours away, so in some time zones it is in the past already, and JustCall would send the text at once. Compare it with the clock of your JustCall account.');
    return whoItReaches(client, v);
  },
  'whatsapp-message-send': whoItReaches,
  'rcs-message-send': whoItReaches,
  'initiate-outbound-call': whoItReaches,
  'delete-contact': async (client, v) => {
    if (!v.id) client.warn('warning: JustCall deletes every contact that contains this number, and "current" shows only those saved with exactly this number. Delete by id instead.');
    return contactsChanged(client, v);
  },
  'update-contact': contactsChanged,
  'update-contact-status': async (client, v) => {
    if (v.contact_number) warnOneAgent(client, v);
    return contactsChanged(client, v);
  },
  'bulk-add-contacts-to-blacklist': async (client, v) => warnOneAgent(client, v),
  'sd-bulk-delete-contacts': async (client, { contact_numbers = [], contact_ids = [] }) => {
    const numbers = new Set(contact_numbers.map(digits));
    const ids = new Set(contact_ids.map(Number));
    return (await client.all('sd-list-contact')).filter((c) => numbers.has(digits(c.phone_number)) || ids.has(Number(c.id)));
  },
  'sales-dialer-remove-contact-from-campaign': async (client, { campaign_id, remove_all }) => {
    if (remove_all !== 'true') return undefined;
    return { contacts_that_would_go: (await client.all('sales-dialer-campaign-contacts-list', { query: { campaign_id } })).length };
  },
};

function currentRecord(client, name, { ids, query, body }) {
  if (LOOKUPS[name]) return LOOKUPS[name](client, { ...query, ...body }, ids);
  // The record that the last id names.
  const route = ENDPOINTS[name].route.replace(/[^}]*$/, '');
  const twin = Object.keys(ENDPOINTS).find((n) => ENDPOINTS[n].method === 'GET' && ENDPOINTS[n].route === route);
  return ids.length && twin ? client.call(twin, { ids }) : undefined;
}

// A change can fail for some people, or for the message itself, all inside one good answer.
function notDone(answer) {
  // A sent text comes back as a list with one record.
  // A do-not-call change can fail for some team members, and then names them and not the number.
  const size = (group) => (Array.isArray(group) ? group.length : Math.max(group?.numbers?.length ?? 0, group?.agent_ids?.length ?? 0));
  return [answer.data ?? answer].flat().reduce((sum, one) => sum + missedIn(one ?? {}, size), 0);
}

function missedIn({ failed, skipped, skipped_ids, results, import_summary, import_status, delivery_status, status }, size) {
  return size(failed) + size(skipped) + size(skipped_ids)
    + (/^failed$/i.test(import_status) ? import_summary?.received || 1 : import_summary?.rejected ?? 0)
    + (Array.isArray(results) ? results.filter((r) => !/^success$/i.test(r.status)).length : 0)
    + (/^(failed|undelivered|not delivered)$/i.test(delivery_status) || /^(failed|error)$/i.test(status) ? 1 : 0);
}

async function readData(value, stdin) {
  if (value === undefined) throw new JustCallError('--data is required (JSON text, a file path, or - for stdin)');
  const text = value.trimStart().startsWith('{') ? value : readText(value === '-' ? await readStream(stdin) : await readFile(value));
  let json;
  try { json = JSON.parse(text); } catch (error) { throw new JustCallError(`--data is not valid JSON: ${error.message}`); }
  if (json === null || typeof json !== 'object' || Array.isArray(json)) throw new JustCallError('--data must be a JSON object');
  return json;
}

async function setup(name, { base, env, out, stdin, stdout }) {
  if (!/^[a-z0-9][\w-]*$/i.test(name) || name === 'environment') throw new JustCallError('Give the account a short name without spaces, for example: justcall setup mycompany');
  if (!stdin.isTTY) throw new JustCallError('Run this yourself in a terminal, so that the secret never passes through a chat');
  // Nothing typed after the first line break is shown, even if the key and the secret are pasted together.
  let hidden = false;
  const output = new Writable({
    write(chunk, _encoding, done) {
      if (!hidden) stdout.write(chunk);
      hidden ||= chunk.includes('\n');
      done();
    },
  });
  const rl = createInterface({ input: stdin, output, terminal: true });
  try {
    const api_key = (await rl.question('API key: ')).trim();
    stdout.write('API secret (not shown): ');
    rl.write(null, { ctrl: true, name: 'u' }); // drop the rest of a paste, or the secret is sent twice in a row
    const api_secret = (await rl.question('')).trim();
    stdout.write('\n');
    if (!api_key || !api_secret) throw new JustCallError('Both the key and the secret are needed. Paste the key and press Enter, then do the same with the secret');
    const { data = [] } = await new Client({ api_key, api_secret }, { base }).call('phone-number-list');
    out(`Signed in. This account's phone lines: ${data.map((n) => `${n.justcall_line_name || 'no name'} (${n.justcall_number})`).join(', ') || 'none'}`);
    out(`Saved "${name}" to ${await saveAccount(name, { api_key, api_secret }, env)}`);
  } finally {
    rl.close();
  }
}

async function endpoint(name, client, { ids, query, data, all, yes, file }, { out, err, stdin }) {
  const { method, route, query: filters = {}, body: fields } = ENDPOINTS[name];
  const place = Object.keys(query).find((flag) => /^(page|last_\w+_id_fetched)$/.test(flag));
  if (all && place) throw new JustCallError(`--all reads the whole list, so leave out --${place}`);
  const body = fields && await readData(data, stdin);
  const problems = [...check(filters, query, { text: true }), ...(fields ? check(fields, body) : [])];
  problems.push(...rulesBroken(name, { ...query, ...body }), ...(isRead(name) ? [] : wrongNumbers(name, { ...query, ...body })));
  if (problems.length) throw new JustCallError(problems.join('\n       '));

  if (name === RECORDING) {
    if (!file) throw new JustCallError('--out <file> is required');
    if (await stat(file).catch(() => null)) throw new JustCallError(`${file} exists already. Give a new name, so that nothing is replaced`);
    out(JSON.stringify({ file: await client.download(ids[0], () => file) }, null, 2));
    return 0;
  }
  const request = { ids, query, body };
  if (!isRead(name) && !yes) {
    const current = await currentRecord(client, name, request);
    out(JSON.stringify({ dry_run: true, method, route: ids.reduce((r, id) => r.replace(/\{\w+\}/, () => id), route), ...(Object.keys(query).length && { query }), body, current }, null, 2));
    err('Preview only, nothing was sent or changed. Add --yes to do it.');
    return 0;
  }
  const answer = all ? await client.all(name, request) : await client.call(name, request);
  out(JSON.stringify(answer, null, 2));
  const missed = isRead(name) ? 0 : notDone(answer);
  if (missed) err(`warning: JustCall did not do all of this (${missed} failed, skipped or rejected). The answer says which.`);
  return missed ? 1 : 0;
}

async function dispatch(argv, io) {
  const { base, env, out, err, sleep } = io;
  const known = (command) => Object.hasOwn(ENDPOINTS, command) || Object.hasOwn(WORKFLOWS, command);
  const [name, ...rest] = argv;
  if (!name || ['help', '--help', '-h'].includes(name)) {
    if (rest[0] && !known(rest[0])) throw new JustCallError(`Unknown command "${rest[0]}". Run: justcall help`);
    out(rest[0] ? helpFor(rest[0]) : HELP());
    return 0;
  }
  if (name === 'setup') { await setup(rest.join(' '), io); return 0; }
  if (name === 'accounts') {
    const names = Object.keys(await listAccounts(env));
    out(names.length ? names.join('\n') : `No accounts in ${accountsPath(env)}`);
    return 0;
  }
  if (!known(name)) throw new JustCallError(`Unknown command "${name}". Run: justcall help`);

  const workflow = WORKFLOWS[name];
  const flags = { account: TEXT, ...flagsOf(name) };
  const { values, positionals, tokens } = parseArgs({
    args: rest,
    allowPositionals: true,
    tokens: true,
    options: flags,
  });
  const given = tokens.filter((t) => t.kind === 'option').map((t) => t.name);
  const twice = given.find((flag, i) => given.indexOf(flag) !== i && !flags[flag].multiple);
  if (twice) throw new JustCallError(`--${twice} takes one value, and was given more than once`);
  // An unset shell variable gives '', and a blank filter would ask for everyone.
  const blank = Object.keys(values).find((flag) => [values[flag]].flat().some((value) => typeof value === 'string' && !value.trim()));
  if (blank) throw new JustCallError(`--${blank} is empty`);
  const wanted = workflow ? workflow.ids : idsOf(name).length;
  // A URL drops a blank id, '.' and '..', so each would reach another endpoint.
  if (positionals.length !== wanted || positionals.some((p) => /^\.{0,2}$/.test(p.trim()))) throw new JustCallError(`Usage: ${usage(name)}`);
  const account = await pickAccount(values.account, env);
  err(`account: ${account.name}`);
  const client = new Client(account, { base, sleep, warn: err });
  if (workflow) return workflow.run(client, positionals, values, io);
  const { account: _, data, yes, all, out: file, ...query } = values;
  return endpoint(name, client, { ids: positionals, query, data, all, yes, file }, io);
}

export async function run(argv, { base, now = Date.now(), env = process.env, out = console.log, err = console.error, sleep, stdin = process.stdin, stdout = process.stdout } = {}) {
  try {
    return await dispatch(argv, { base, now, env, out, err, sleep, stdin, stdout });
  } catch (error) {
    err(`error: ${error.message}`);
    return 1;
  }
}
