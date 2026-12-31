import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { JustCallError, digits } from './api.mjs';
import { parseCsv } from './csv.mjs';

// The time that a record happened. Only the UTC fields are safe: call_user_time is on the clock of the agent,
// which differs from one agent to the next. JustCall can also write 8:25:43 without the zero.
const utcOf = (date, clock) => Date.parse(`${date}T${String(clock).padStart(8, '0')}Z`);

export const isDay = (day) => /^\d{4}-\d\d-\d\d$/.test(day) && !Number.isNaN(Date.parse(day)) && new Date(Date.parse(day)).toISOString().startsWith(day);

// A plain date means the whole day, so an end date runs to its last second.
export function moment(value, flag, clock) {
  const [, day, time = clock] = /^(\d{4}-\d\d-\d\d)(?: ((?:[01]\d|2[0-3])(?::[0-5]\d){2}))?$/.exec(value ?? '') ?? [];
  if (!isDay(day)) throw new JustCallError(`${flag} needs a date such as 2026-12-31, or "2026-12-31 14:30:00"`);
  return `${day} ${time}`;
}

export const monthsAgo = (months, now) => {
  const day = new Date(now);
  day.setUTCMonth(day.getUTCMonth() - months);
  if (day.getUTCDate() !== new Date(now).getUTCDate()) day.setUTCDate(0); // 31 September is 30 September, not 1 October
  return day.toISOString().slice(0, 10);
};

// One phone can be stored as 0412..., 61412... or 610412..., and a restriction must hold for all of them, so
// restrictions match on the last 8 digits. Two people who share them are rare, and then a lead is only skipped.
export const tail = (number) => digits(number).replace(/^0+/, '').slice(-8);

// Countries where a number never keeps its first 0 after the country code, so it can only be a slip.
// Italy keeps it.
const ZERO_AFTER_CODE = /^\+(27|31|32|33|353|41|43|44|46|49|60|61|62|63|64|66|81|82|84|90|91)0/;

// Every ending that one phone can have, with and without a 0 after a country code of 2 or 3 digits. Both the saved
// number and the one looked up go through this, because either can be the one with the 0. A saved field can also hold
// an extension or a second number, so each part of it counts.
const formsOf = (number) => {
  const whole = digits(number).replace(/^0+/, '');
  return [whole, ...[2, 3].filter((at) => whole[at] === '0').map((at) => whole.slice(0, at) + whole.slice(at + 1))];
};
const endings = (number) => [...new Set(String(number ?? '').split(/[^\d\s+().-]+/).flatMap((part) => {
  const forms = formsOf(part);
  // Longer than any number there, so the rest is an extension.
  for (const form of [...forms]) if (/^(1|61[2-478])/.test(form) && form.length > 11) forms.push(form.slice(0, 11));
  // Too long for one phone, so it is two in a row with nothing between them.
  const runs = forms[0].length > 15 ? eights(forms[0]) : [];
  return [...forms.flatMap((form) => [tail(form), tail(tail(form))]), ...runs];
}))].filter(Boolean);
const eights = (text) => Array.from({ length: Math.max(text.length - 7, 0) }, (_, at) => text.slice(at, at + 8));
// A number of 13 digits or more can end in an extension with nothing before it, so look at every 8 digits in a row.
const lookups = (number) => [...endings(number), ...(digits(number).length > 12 ? eights(digits(number)) : [])];
export const restrictionsOf = (restricted, number) => [...new Set(lookups(number).flatMap((end) => [...restricted.get(end) ?? []]))];

// Numbers in these two countries have one length, so another one means an extension or a slip.
export const oddLength = (number) => /^\+(1|61[2-478])/.test(String(number).replace(/[^\d+]/g, '')) && digits(number).length !== 11;

// An entry that is too short to match must be said, or an empty answer would look like a full check.
const warnShort = (client, numbers, list) => {
  const none = numbers.filter((number) => !digits(number)).length;
  if (none) client.warn(`warning: ${none} ${list} entries have no number that can be read, so nobody could be checked against them`);
  const short = new Set(numbers.map(tail).filter((number) => number && number.length < 8)).size;
  if (short) client.warn(`warning: ${short} ${list} entries have fewer than 8 digits, so nobody could be checked against them`);
};

// Everyone on DND, DNM or the blacklist, for every agent, under each of their numbers.
export async function restrictedNumbers(client) {
  const restricted = new Map();
  const everyone = [];
  for (const contact of await client.all('list-blacklist-contacts', { query: { across_team: 'true' } })) {
    if (!Object.keys(Object(contact.status)).some((flag) => /^(dnd|dnm|blacklist)$/i.test(flag))) throw new JustCallError('A restricted contact does not say what it is restricted from, so nobody can be checked against the list');
    const flags = Object.entries(contact.status).filter(([, on]) => !/^(false|0|no|null|)$/i.test(String(on))).map(([flag]) => flag.toLowerCase());
    const others = [contact.other_numbers ?? []].flat();
    if (others.some((other) => typeof other === 'object' && !Object.hasOwn(other ?? {}, 'number'))) throw new JustCallError('A restricted contact has another number that cannot be read, so nobody can be checked against the list');
    const numbers = [contact.contact_number, ...others.map((other) => other?.number ?? other)];
    everyone.push(...(numbers.some(digits) ? numbers.filter(digits) : ['']));
    for (const number of numbers) {
      for (const end of endings(number)) restricted.set(end, new Set([...restricted.get(end) ?? [], ...flags]));
    }
  }
  warnShort(client, everyone, 'do-not-contact');
  return restricted;
}

const clockOf = (seconds) => [Math.floor(seconds / 60), Math.floor(seconds % 60)].map((n) => String(n).padStart(2, '0')).join(':');

// Everything about one call, in its own folder, so that two calls never mix.
export async function callPack(client, wanted, parent) {
  const answer = await client.call('call-get', { ids: [wanted] });
  const call = answer.data ?? answer;
  if (!/^\d+$/.test(call.id)) throw new JustCallError(`JustCall gave no call for ${wanted}`);
  const folder = path.join(parent, String(call.id));
  await mkdir(folder, { recursive: true });
  const [files, missing, errors] = [[], [], []];
  const save = async (name, text) => {
    await writeFile(path.join(folder, name), text);
    files.push(path.join(folder, name));
  };
  await save('call.json', `${JSON.stringify(call, null, 2)}\n`);

  try {
    const analysis = await client.call('call-ai-get', { ids: [call.id], query: { fetch_transcription: 'true' } });
    const ai = analysis.data ?? analysis;
    await save('ai.json', `${JSON.stringify(ai, null, 2)}\n`);
    const lines = [ai.call_transcription || []].flat();
    if (lines.some((l) => typeof l.sentence !== 'string')) throw new JustCallError('the transcript has a shape that this command does not know, so read ai.json');
    if (lines.length) {
      await save('transcript.md', `# Call ${call.id} - JustCall's own transcript\n\nJustCall can get names, numbers and product terms wrong. Check them against the recording.\n\n${
        lines.map((l) => `[${clockOf(l.timestamp?.starttime ?? 0)}] ${l.speaker_name || `Speaker ${l.speaker_id}`}: ${l.sentence}`).join('\n\n')}\n`);
    } else missing.push('transcript: JustCall has none for this call');
  } catch (error) {
    // 403 and 404 mean that the account or the call has no AI data.
    ([403, 404].includes(error.status) ? missing : errors).push(`AI data: ${error.message}`);
  }

  if (call.call_info?.recording) {
    try {
      files.push(await client.download(call.id, (type) => path.join(folder, `recording.${type}`)));
    } catch (error) {
      errors.push(`recording: ${error.message}`);
    }
  } else missing.push('recording: this call has none');
  return { folder, files, missing, errors };
}

// Named by the good words, so that one nobody expected keeps the person on the list.
const isFailed = (status) => !/^(sent|delivered|read|received|)$/i.test(status ?? '');

function isIncoming(word) {
  if (/^(incoming|inbound)$/i.test(word)) return true;
  if (/^(outgoing|outbound)$/i.test(word)) return false;
  throw new JustCallError(`JustCall gave a direction that this command does not know ("${word}"), so the list could miss someone`);
}

// Each event is a "try" by the person, or something that came back: "reached" them, "rang", "template" or "automatic".
function callEvent(call) {
  const { direction, type, call_traits, voicemail_transcription } = call.call_info ?? {};
  const byAgent = /voiceagent/.test(String(call_traits ?? '').toLowerCase().replace(/[\s_-]/g, ''));
  const word = String(type ?? '').toLowerCase();
  const event = { at: utcOf(call.call_date, call.call_time) };
  if (isIncoming(direction)) {
    if (/^(blocked|restricted|in progress)$/.test(word)) return null;
    if (word === 'answered' && !byAgent) return { ...event, kind: 'reached' };
    return { ...event, kind: 'try', what: byAgent ? 'call taken by the AI voice agent' : word === 'voicemail' ? 'voicemail' : `call (${word || 'no type'})`, text: voicemail_transcription };
  }
  if (byAgent) return { ...event, kind: 'automatic' };
  return { ...event, kind: { answered: 'reached', unanswered: 'rang' }[word] ?? 'automatic' };
}

function textEvent(text) {
  const event = { at: utcOf(text.sms_date, text.sms_time) };
  if (isIncoming(text.direction)) return { ...event, kind: 'try', what: 'text', text: text.sms_info?.body };
  if (isFailed(text.delivery_status)) return { ...event, kind: 'automatic' };
  // JustCall leaves the source blank on texts that a person typed and on some automatic ones.
  return { ...event, kind: !text.medium ? 'unsourced' : /^one-to-one/i.test(text.medium) ? 'reached' : 'automatic' };
}

function whatsappEvent(message) {
  const event = { at: utcOf(message.message_date, message.message_time) };
  if (isIncoming(message.direction)) return { ...event, kind: 'try', what: 'WhatsApp message', text: message.message_info?.body };
  if (isFailed(message.delivery_status)) return { ...event, kind: 'automatic' };
  return { ...event, kind: /^no$/i.test(message.message_info?.is_template) ? 'reached' : 'template' };
}

const OPT_OUT = /^[^\p{L}\p{N}]*(stop|unsubscribe)[^\p{L}\p{N}]*$/iu;
// Blank, and the numbers that phone networks send for ANONYMOUS, RESTRICTED, BLOCKED, UNKNOWN and UNAVAILABLE.
const WITHHELD = new Set(['', '266696687', '7378742833', '2562533', '8656696', '86282452253']);

function statusOf(tries, since) {
  if (tries.every((t) => OPT_OUT.test(t.text ?? '') && ['text', 'WhatsApp message'].includes(t.what))) return 'opted out';
  if (since.includes('rang')) return 'called back, no answer';
  if (since.includes('unsourced')) return 'texted, source not stated';
  if (since.includes('template')) return 'template message only';
  if (since.includes('automatic')) return 'automatic or failed reply only';
  return 'no reply';
}

export const REPLY_COLUMNS = ['contact_number', 'name', 'status', 'last_action', 'last_time', 'line', 'hours_waiting', 'tries', 'text', 'restricted'];

export async function needsReply(client, { from, to, justcall_number }, now) {
  const start = moment(from, '--from', '00:00:00');
  const end = to === undefined ? '9999' : moment(to, '--to', '23:59:59');
  if (start > end) throw new JustCallError('--from is after --to');
  // The list is read from one day early and cut here, because the docs do not say whose clock the filter uses.
  const day = (ms) => new Date(ms).toISOString().slice(0, 10);
  const dayBefore = day(utcOf(...start.split(' ')) - 86_400_000);
  if (dayBefore < monthsAgo(3, now)) throw new JustCallError(`JustCall keeps calls and texts for 3 months, so --from cannot be before ${day(Date.parse(monthsAgo(3, now)) + 86_400_000)}`);

  if (justcall_number) {
    const lines = (await client.all('phone-number-list')).map((line) => line.justcall_number);
    if (!lines.some((line) => digits(line) === digits(justcall_number))) throw new JustCallError(`${justcall_number} is not a line on this account. The lines are: ${lines.join(', ')}`);
  }
  const notes = [];
  const zone = (await client.all('users-list')).find((user) => /^owner$/i.test(user.role))?.timezone;
  if (!zone) throw new JustCallError('JustCall gave no time zone for the account owner, so the dates cannot be placed');
  const two = '2-digit';
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: two, day: two, hour: two, minute: two, second: two });
  const onClock = (at) => {
    const p = Object.fromEntries(parts.formatToParts(at).map(({ type, value }) => [type, value]));
    return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
  };
  // No end date is sent, because a reply after --to still counts.
  const query = { from_datetime: dayBefore };
  const sources = [[await client.all('call-list', { query }), callEvent], [await client.all('texts-list', { query }), textEvent]];
  let whatsapp = true;
  try {
    await client.call('whatsapp-messages-list', { query: { per_page: 1 } });
  } catch (error) {
    if (error.status !== 403) throw error;
    whatsapp = false;
    notes.push(`WhatsApp was not checked. JustCall said: ${error.message}`);
  }
  if (whatsapp) sources.push([await client.all('whatsapp-messages-list', { query }), whatsappEvent]);
  const restricted = await restrictedNumbers(client);

  const people = new Map();
  for (const [records, toEvent] of sources) {
    for (const record of records) {
      const event = toEvent(record);
      if (!event) continue;
      if (Number.isNaN(event.at)) throw new JustCallError(`JustCall gave a record with no readable time (id ${record.id}), so the list could miss someone`);
      const local = onClock(event.at);
      if (local < start) continue; // the extra day
      // Everyone who hides their number would otherwise look like one person.
      const number = digits(record.contact_number);
      const key = WITHHELD.has(number) ? Symbol('withheld') : number;
      if (!people.has(key)) people.set(key, []);
      people.get(key).push({ ...event, local, name: record.contact_name, line: record.justcall_number, lineName: record.justcall_line_name });
    }
  }

  const waiting = [];
  for (const [key, events] of people) {
    // In the same second the person's own try goes last, because a reply must come after it.
    let tries = [];
    let since = []; // what came back after the last try
    for (const event of events.sort((a, b) => a.at - b.at || (a.kind === 'try') - (b.kind === 'try'))) {
      if (event.kind === 'reached') tries = [];
      if (event.kind === 'try') tries.push(event);
      since = ['reached', 'try'].includes(event.kind) ? [] : [...since, event.kind];
    }
    if (!tries.length || tries[0].local > end) continue;
    if (justcall_number && !tries.some((t) => digits(t.line) === digits(justcall_number))) continue;
    const last = tries.at(-1);
    waiting.push({
      first: tries[0].at,
      contact_number: typeof key === 'symbol' ? 'number withheld' : key,
      name: events.findLast((e) => e.name)?.name,
      status: statusOf(tries, since),
      last_action: last.what,
      last_time: last.local,
      line: last.lineName ? `${last.lineName} (${last.line})` : last.line,
      hours_waiting: ((now - tries[0].at) / 3_600_000).toFixed(1),
      tries: tries.length,
      text: tries.findLast((t) => t.text)?.text,
      restricted: restrictionsOf(restricted, key).join(' '),
    });
  }
  waiting.sort((a, b) => a.first - b.first);
  const read = sources.map(([records]) => records.length);
  notes.push(`${waiting.length} waiting, from ${read[0]} calls, ${read[1]} texts${whatsapp ? ` and ${read[2]} WhatsApp messages` : ''}. RCS, group texts and Sales Dialer calls are not covered.`);
  return { rows: waiting, notes };
}

const PEOPLE_METRICS = ['total_calls', 'outgoing_calls', 'outgoing_connected_calls', 'outgoing_connect_rate', 'incoming_calls', 'incoming_answered_calls', 'incoming_missed_calls', 'incoming_answer_rate', 'avg_talk_time', 'avg_ring_time'];
export const REPORT_COLUMNS = ['who', ...PEOPLE_METRICS, 'texts_sent', 'texts_received'];

// Calls from JustCall's own analytics, and texts counted from the text list, which has no analytics.
export async function report(client, { from, to, by = 'agent' }, now) {
  const [start, end] = [moment(from, '--from', '00:00:00'), moment(to, '--to', '23:59:59')];
  const [from_date, to_date] = [start, end].map((time) => time.slice(0, 10));
  if (!['agent', 'number'].includes(by)) throw new JustCallError('--by is agent or number');
  if ([from, to].some((date) => date.length > 10)) throw new JustCallError('report works in whole days, so leave out the time');
  if (from_date > to_date) throw new JustCallError('--from is after --to');
  if (from_date < monthsAgo(4, now)) throw new JustCallError(`JustCall keeps call analytics for 4 months, so --from cannot be before ${monthsAgo(4, now)}`);
  if (from_date < monthsAgo(1, Date.parse(to_date))) throw new JustCallError('JustCall gives one month at a time, and averages cannot be added up. Run it once for each month.');

  const range = { query: { from_date, to_date } };
  const notes = ['WhatsApp messages, RCS, group texts and Sales Dialer calls are not included.'];
  const analytics = async (name) => {
    const answer = await client.call(name, range);
    return answer.data ?? answer;
  };
  const { summary: account } = await analytics('call-account-analytics');
  if (!account) throw new JustCallError('JustCall gave no totals for the account, so the report would be empty');
  const total = { who: 'whole account', ...account };
  const rows = new Map();
  // One row for each agent or line. Whatever has neither goes in one row of its own.
  const row = (record) => {
    const [key, who] = by === 'agent' ? [record.agent_id, record.agent_name] : [digits(record.justcall_number) || record.justcall_number, record.justcall_number];
    const place = Number(key ?? 0) === 0 ? 'unassigned' : `= ${key}`; // left out, blank, null or 0, also as text
    if (!rows.has(place)) rows.set(place, { who: place === 'unassigned' ? place : who || String(key) });
    return rows.get(place);
  };
  const { records } = await analytics(by === 'agent' ? 'call-agent-analytics' : 'call-number-analytics');
  if (!Array.isArray(records)) throw new JustCallError('JustCall gave no list of records, so the report would be incomplete');
  for (const record of records) Object.assign(row(record), record.summary);

  if (from_date < monthsAgo(3, now)) notes.push(`The text columns are blank, because JustCall keeps texts only since ${monthsAgo(3, now)}.`);
  else {
    for (const text of await client.all('texts-list', { query: { from_datetime: start, to_datetime: end } })) {
      const column = isIncoming(text.direction) ? 'texts_received' : 'texts_sent';
      for (const one of [total, row(text)]) one[column] = (one[column] ?? 0) + 1;
    }
    for (const one of [total, ...rows.values()]) for (const column of ['texts_sent', 'texts_received']) one[column] ??= 0;
  }
  return { rows: [total, ...rows.values()], notes };
}

const LEAD_COLUMNS = ['name', 'phone_number', 'email', 'occupation', 'address', 'birthday'];
export const LOAD_COLUMNS = ['line', 'name', 'phone_number', 'result', 'note'];

// Every lead of the file, or an error that lists every bad row, so that a half-good file never loads.
function readLeads(columns, records, fieldId) {
  const problems = [];
  const leads = records.map(({ fields, line }) => {
    const value = Object.fromEntries(columns.map((column, i) => [column, fields[i] ?? '']));
    const bad = (why) => problems.push(`line ${line}: ${why}`);
    if (fields.length !== columns.length) bad(`has ${fields.length} values for ${columns.length} columns`);
    if (!value.name) bad('has no name');
    const typed = value.phone_number.replace(/\(0\)/, 'x').replace(/[\s.()-]/g, '');
    const number = typed.replace(ZERO_AFTER_CODE, '+$1');
    if (!/^\+[1-9]\d{7,14}$/.test(number) || oddLength(number)) bad(`"${value.phone_number}" is not a number with its country code. Write it like +61412345678 or +14155550123, without the 0 that follows the country code`);
    if (value.birthday && !isDay(value.birthday)) bad(`the birthday "${value.birthday}" is not written like 1990-12-31`);
    const contact = { phone_number: number };
    const custom_fields = [];
    // A blank cell is left out, so that it never erases a saved detail.
    for (const column of columns.filter((c) => c !== 'phone_number' && value[c])) {
      if (LEAD_COLUMNS.includes(column)) contact[column] = value[column];
      else custom_fields.push({ id: fieldId.get(column), value: value[column] });
    }
    return { line, name: value.name, phone_number: number, typed, contact: { ...contact, ...(custom_fields.length && { custom_fields }) } };
  });
  if (problems.length) throw new JustCallError(`Nothing was loaded. Fix these rows first:\n  ${problems.join('\n  ')}`);
  if (!leads.length) throw new JustCallError('The file has no leads');
  return leads;
}

async function customFields(client, columns) {
  const extra = columns.filter((column) => !LEAD_COLUMNS.includes(column));
  const ids = new Map();
  if (!extra.length) return ids;
  // JustCall answers 400 when an account has no custom fields, so ask only when the file needs them.
  const { data } = await client.call('sd-list-contact-custom-fields');
  for (const column of extra) {
    const found = data.filter((field) => field.label === column);
    if (found.length !== 1) throw new JustCallError(`${found.length ? 'Two Sales Dialer custom fields are' : 'No Sales Dialer custom field is'} called "${column}". The fields are: ${data.map((field) => field.label).join(', ')}`);
    ids.set(column, found[0].key);
  }
  return ids;
}

const BATCH = 250;
const DONE = /^(completed|failed)$/i;
const OUTCOME = /^(created|updated|duplicate|rejected|failed|unprocessed|queued)$/;

// Sends one batch and waits for it. Only the status answer lists the outcome of each lead, by its place in the batch.
async function importBatch(client, campaign_id, leads) {
  const { batch_id } = await client.call('bulk-import-contacts', { body: { campaign_id, contacts: leads.map((lead) => lead.contact) } });
  if (!batch_id) throw new JustCallError('JustCall gave no batch id, so nobody can tell what happened to this batch', { uncertain: true });
  // Said at once, because a run that is cut off prints no table.
  client.warn(`Sent batch ${batch_id} with ${leads.length} leads. Waiting for the result.`);
  try {
    let answer = {};
    for (let waited = 0; !DONE.test(answer.import_status) && waited < 600; waited += 5) {
      await client.sleep(5000);
      answer = await client.call('bulk-import-contacts-status', { ids: [batch_id] });
    }
    const finished = DONE.test(answer.import_status);
    const outcomes = new Map((answer.results ?? []).map((result) => [Number(result.index), result]));
    leads.forEach((lead, i) => {
      const outcome = outcomes.get(i);
      const word = String(outcome?.status ?? '').toLowerCase();
      lead.result = finished && OUTCOME.test(word) ? word : 'unknown';
      const why = finished ? outcome?.message || 'JustCall says nothing about this lead' : 'still importing after 10 minutes';
      lead.note = lead.result === 'unknown' ? `${why} (batch ${batch_id})` : outcome.message ?? '';
    });
  } catch (error) { // JustCall already has the batch, so these leads may well be in
    throw new JustCallError(`Batch ${batch_id} was sent, but its result could not be read: ${error.message}`, { uncertain: true });
  }
}

export async function campaignLoad(client, text, { campaign, yes }) {
  if (!/^\d+$/.test(campaign ?? '')) throw new JustCallError('--campaign needs the number of a campaign');
  const [head, ...records] = parseCsv(text);
  const columns = head?.fields ?? [];
  const absent = ['name', 'phone_number'].filter((column) => !columns.includes(column));
  if (absent.length) throw new JustCallError(`The file has no column called ${absent.join(' or ')}`);
  const twice = columns.find((column, i) => columns.indexOf(column) !== i);
  if (twice !== undefined) throw new JustCallError(`The file has two columns called "${twice}"`);
  const leads = readLeads(columns, records, await customFields(client, columns));
  const answer = await client.call('sales-dialer-campaign-get', { ids: [campaign] });
  const { name, type, status } = answer.data ?? answer;
  if (!name) throw new JustCallError(`JustCall gave no campaign ${campaign}`);
  // Said at once, so that a wrong id is seen before anyone is loaded.
  client.warn(`Campaign ${campaign}: "${name}", ${type}, ${status}`);
  const notes = [];

  const members = new Set((await client.all('sales-dialer-campaign-contacts-list', { query: { campaign_id: campaign } })).flatMap((c) => endings(c.phone_number)));
  // All of them, because a lookup in a format that JustCall does not match looks the same as "not on the do-not-call list".
  // shortcut: 100 contacts a request, about 3 minutes for 20,000. Read by number once the live format is known.
  const contacts = await client.all('sd-list-contact');
  const stopped = contacts.filter((c) => !/^active$/i.test(c.status)).map((c) => c.phone_number);
  const [saved, doNotCall] = [contacts.map((c) => c.phone_number), stopped].map((list) => new Set(list.flatMap(endings)));
  const restricted = await restrictedNumbers(client);

  warnShort(client, stopped, 'Sales Dialer do-not-call');

  const [seen, seenForms] = [new Set(), new Set()];
  for (const lead of leads) {
    const number = digits(lead.phone_number);
    const ends = lookups(lead.typed);
    const flags = restrictionsOf(restricted, lead.typed);
    const blocks = flags.filter((flag) => flag !== 'dnm'); // DNM stops messages, not calls
    const forms = formsOf(number); // whole, because two US numbers can share their last 8 digits
    const skip = seenForms.has(number) || forms.some((form) => seen.has(form)) ? 'repeated in the file'
      : ends.some((end) => members.has(end)) ? 'already in the campaign'
        : ends.some((end) => doNotCall.has(end)) ? 'on the Sales Dialer do-not-call list'
          : blocks.length ? `restricted in JustCall (${blocks.join(', ')})` : '';
    seen.add(number);
    for (const form of forms) seenForms.add(form);
    Object.assign(lead, skip ? { result: 'skipped', note: skip } : { result: 'would add', note: [ends.some((end) => saved.has(end)) && 'would add and update saved details', flags.includes('dnm') && 'on do not message (dnm)'].filter(Boolean).join(', ') });
  }

  const wanted = leads.filter((lead) => lead.result === 'would add');
  if (yes) {
    for (const lead of wanted) Object.assign(lead, { result: 'not tried', note: '' });
    for (let i = 0; i < wanted.length; i += BATCH) {
      const batch = wanted.slice(i, i + BATCH);
      try {
        await importBatch(client, Number(campaign), batch);
      } catch (error) {
        for (const lead of batch) Object.assign(lead, { result: error.uncertain ? 'unknown' : 'failed', note: error.message });
        if (!error.uncertain) break; // refused, and the next batch would be too
      }
      if (batch.some((lead) => lead.result === 'unknown')) {
        notes.push('Stopped, because JustCall did not say what happened to a batch. Wait until that import has finished, then run a new preview, without --yes. It skips everyone who made it in.');
        break;
      }
    }
  } else notes.push('Preview only, nobody was loaded. Add --yes to do it.');
  const counts = Object.entries(Object.groupBy(leads, (lead) => lead.result)).map(([result, group]) => `${group.length} ${result}`);
  notes.push(counts.join(', '));
  return { rows: leads, notes, ok: leads.every((lead) => ['skipped', 'would add', 'created', 'updated', 'duplicate'].includes(lead.result)) };
}
