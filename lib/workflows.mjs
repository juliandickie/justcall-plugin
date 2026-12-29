import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { JustCallError, digits } from './api.mjs';

// JustCall can write a time as 8:25:43, which would sort after 23:59:59.
const localTime = (date, clock) => `${date} ${String(clock).padStart(8, '0')}`;

// A plain date means the whole day, so an end date runs to its last second.
export function moment(value, flag, clock) {
  const [, day, time = clock] = /^(\d{4}-\d\d-\d\d)(?: (\d\d:\d\d:\d\d))?$/.exec(value ?? '') ?? [];
  const utc = Date.parse(`${day}T${time}Z`);
  if (Number.isNaN(utc) || new Date(utc).toISOString().slice(0, 10) !== day) throw new JustCallError(`${flag} needs a date such as 2026-12-31, or "2026-12-31 14:30:00"`);
  return `${day} ${time}`;
}

export const monthsAgo = (months, now) => {
  const day = new Date(now);
  day.setUTCMonth(day.getUTCMonth() - months);
  if (day.getUTCDate() !== new Date(now).getUTCDate()) day.setUTCDate(0); // 31 September is 30 September, not 1 October
  return day.toISOString().slice(0, 10);
};

// Everyone on DND, DNM or the blacklist, for every agent, under each of their numbers.
export async function restrictedNumbers(client) {
  const restricted = new Map();
  for (const contact of await client.all('list-blacklist-contacts', { query: { across_team: 'true' } })) {
    if (!Object.keys(Object(contact.status)).some((flag) => /^(dnd|dnm|blacklist)$/i.test(flag))) throw new JustCallError('A restricted contact does not say what it is restricted from, so nobody can be checked against the list');
    const flags = Object.entries(contact.status).filter(([, on]) => !/^(false|0|no|null|)$/i.test(String(on))).map(([flag]) => flag.toLowerCase());
    for (const number of [contact.contact_number, ...[contact.other_numbers ?? []].flat().map((other) => other?.number ?? other)].map(digits).filter(Boolean)) {
      restricted.set(number, new Set([...restricted.get(number) ?? [], ...flags]));
    }
  }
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
  const event = { date: call.call_date, clock: call.call_time, local: localTime(call.call_user_date, call.call_user_time) };
  if (isIncoming(direction)) {
    if (/^(blocked|restricted|in progress)$/.test(word)) return null;
    if (word === 'answered' && !byAgent) return { ...event, kind: 'reached' };
    return { ...event, kind: 'try', what: byAgent ? 'call taken by the AI voice agent' : word === 'voicemail' ? 'voicemail' : `call (${word || 'no type'})`, text: voicemail_transcription };
  }
  if (byAgent) return { ...event, kind: 'automatic' };
  return { ...event, kind: { answered: 'reached', unanswered: 'rang' }[word] ?? 'automatic' };
}

function textEvent(text) {
  const event = { date: text.sms_date, clock: text.sms_time, local: localTime(text.sms_user_date, text.sms_user_time) };
  if (isIncoming(text.direction)) return { ...event, kind: 'try', what: 'text', text: text.sms_info?.body };
  return { ...event, kind: /^one-to-one/i.test(text.medium ?? '') && !isFailed(text.delivery_status) ? 'reached' : 'automatic' };
}

function whatsappEvent(message) {
  const event = { date: message.message_date, clock: message.message_time, local: localTime(message.message_user_date, message.message_user_time) };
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
  if (since.includes('template')) return 'template message only';
  if (since.includes('automatic')) return 'automatic or failed reply only';
  return 'no reply';
}

export const REPLY_COLUMNS = ['contact_number', 'name', 'status', 'last_action', 'last_time', 'line', 'hours_waiting', 'tries', 'text', 'restricted'];

export async function needsReply(client, { from, to, justcall_number }, now) {
  const start = moment(from, '--from', '00:00:00');
  const end = to === undefined ? '9999' : moment(to, '--to', '23:59:59');
  if (start > end) throw new JustCallError('--from is after --to');
  if (start < monthsAgo(3, now)) throw new JustCallError(`JustCall keeps calls and texts for 3 months, so --from cannot be before ${monthsAgo(3, now)}`);

  if (justcall_number) {
    const lines = (await client.all('phone-number-list')).map((line) => line.justcall_number);
    if (!lines.some((line) => digits(line) === digits(justcall_number))) throw new JustCallError(`${justcall_number} is not a line on this account. The lines are: ${lines.join(', ')}`);
  }
  const notes = [];
  // No end date is sent, because a reply after --to still counts.
  const sources = [
    [await client.all('call-list', { query: { from_datetime: start } }), callEvent],
    [await client.all('texts-list', { query: { from_datetime: start } }), textEvent],
  ];
  let whatsapp = true;
  try {
    await client.call('whatsapp-messages-list', { query: { per_page: 1 } });
  } catch (error) {
    if (error.status !== 403) throw error;
    whatsapp = false;
    notes.push(`WhatsApp was not checked. JustCall said: ${error.message}`);
  }
  if (whatsapp) {
    // The docs do not say which time zone this filter uses, so read a day more and cut it here.
    const dayBefore = new Date(Date.parse(`${start.replace(' ', 'T')}Z`) - 86_400_000).toISOString().slice(0, 10);
    sources.push([await client.all('whatsapp-messages-list', { query: { from_datetime: dayBefore } }), whatsappEvent]);
  }
  const restricted = await restrictedNumbers(client);

  const people = new Map();
  for (const [records, toEvent] of sources) {
    for (const record of records) {
      const event = toEvent(record);
      if (!event) continue;
      const [at, local] = [localTime(event.date, event.clock), event.local].map((time) => Date.parse(`${time.replace(' ', 'T')}Z`));
      if (Number.isNaN(at + local)) throw new JustCallError(`JustCall gave a record with no readable time (id ${record.id}), so the list could miss someone`);
      if (toEvent === whatsappEvent && event.local < start) continue; // the extra day
      // Everyone who hides their number would otherwise look like one person.
      const number = digits(record.contact_number);
      const key = WITHHELD.has(number) ? Symbol('withheld') : number;
      if (!people.has(key)) people.set(key, []);
      people.get(key).push({ ...event, at, name: record.contact_name, line: record.justcall_number, lineName: record.justcall_line_name });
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
      restricted: [...restricted.get(key) ?? []].join(' '),
    });
  }
  waiting.sort((a, b) => a.first - b.first);
  const read = sources.map(([records]) => records.length);
  notes.push(`${waiting.length} waiting, from ${read[0]} calls, ${read[1]} texts${whatsapp ? ` and ${read[2]} WhatsApp messages` : ''}. RCS, group texts and Sales Dialer calls are not covered.`);
  return { rows: waiting, notes };
}
