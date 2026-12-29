import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { parseCsv, toCsv } from '../lib/csv.mjs';
import { start } from './harness.js';
import { list } from './mock.js';

let mock; let dir; let io; let justcall; let stop;
beforeEach(async () => {
  ({ mock, dir, io, justcall, stop } = await start());
  io.now = Date.parse('2026-12-29T00:00:00Z'); // 10:00 in Brisbane, where these records come from
  mock.on = { 'GET /users': list([{ id: 1, role: 'Admin', timezone: 'America/New_York' }, { id: 2, role: 'Owner', timezone: 'Australia/Brisbane' }]), 'GET /calls': list([]), 'GET /texts': list([]), 'GET /whatsapp/messages': list([]), 'GET /contacts/blacklist': list([]) };
});
afterEach(() => stop());

let id = 0;
const ANNA = '61400000001';
const stamp = (local) => {
  const utc = new Date(Date.parse(`${local.replace(' ', 'T')}Z`) - 36_000_000).toISOString();
  return { utc: [utc.slice(0, 10), utc.slice(11, 19)], local: local.split(' ') };
};
const call = (local, direction, type, over = {}, info = {}) => {
  const { utc, local: [day, clock] } = stamp(local);
  return { id: ++id, contact_number: ANNA, contact_name: 'Anna', justcall_number: '61700000001', justcall_line_name: 'Sales', call_date: utc[0], call_time: utc[1], call_user_date: day, call_user_time: clock, call_info: { direction, type, call_traits: [], ...info }, ...over };
};
const text = (local, direction, body, over = {}) => {
  const { utc, local: [day, clock] } = stamp(local);
  return { id: ++id, contact_number: ANNA, contact_name: 'Anna', justcall_number: '61700000001', justcall_line_name: 'Sales', sms_date: utc[0], sms_time: utc[1], sms_user_date: day, sms_user_time: clock, direction, delivery_status: 'delivered', medium: 'One-To-One via App', sms_info: { body }, ...over };
};
const whatsapp = (local, direction, info = {}, over = {}) => {
  const { utc, local: [day, clock] } = stamp(local);
  return { id: ++id, contact_number: ANNA, contact_name: 'Anna', justcall_number: '61700000001', message_date: utc[0], message_time: utc[1], message_user_date: day, message_user_time: clock, direction, delivery_status: 'delivered', message_info: { body: 'Hello', is_template: 'No', ...info }, ...over };
};
const missed = (local, over) => call(local, 'Incoming', 'Missed', over);

async function waiting({ calls = [], texts = [], messages = [], blocked = [] }, ...flags) {
  Object.assign(mock.on, { 'GET /calls': list(calls), 'GET /texts': list(texts), 'GET /whatsapp/messages': list(messages), 'GET /contacts/blacklist': list(blocked) });
  const result = await justcall('needs-reply', '--from', '2026-12-10', ...flags);
  assert.equal(result.code, 0, result.err);
  const [head, ...rows] = parseCsv(result.out);
  return Object.assign(rows.map((r) => Object.fromEntries(head.fields.map((h, i) => [h, r.fields[i]]))), { err: result.err });
}
const statuses = async (records, ...flags) => (await waiting(records, ...flags)).map((r) => r.status);

test('lists who is waiting, longest first, with what they said', async () => {
  const bob = { contact_number: '61400000002', contact_name: 'Bob' };
  const rows = await waiting({
    calls: [missed('2026-12-28 10:00:00'), call('2026-12-28 12:00:00', 'Incoming', 'Voicemail', {}, { voicemail_transcription: 'Please ring me' }), missed('2026-12-28 14:00:00')],
    texts: [text('2026-12-27 10:00:00', 'Incoming', 'Is it in stock?', bob)],
    messages: [whatsapp('2026-12-28 22:00:00', 'incoming', { body: 'Hi' }, { contact_number: '61400000003', contact_name: '' })],
  });
  assert.deepEqual(rows.map((r) => [r.contact_number, r.name, r.status, r.last_action, r.last_time, r.line, r.hours_waiting, r.tries, r.text]), [
    ['61400000002', 'Bob', 'no reply', 'text', '2026-12-27 10:00:00', 'Sales (61700000001)', '48.0', '1', 'Is it in stock?'],
    [ANNA, 'Anna', 'no reply', 'call (missed)', '2026-12-28 14:00:00', 'Sales (61700000001)', '24.0', '3', 'Please ring me'],
    ['61400000003', '', 'no reply', 'WhatsApp message', '2026-12-28 22:00:00', '61700000001', '12.0', '1', 'Hi'],
  ]);
  assert.match(rows.err, /3 waiting, from 3 calls, 1 texts and 1 WhatsApp messages\. RCS, group texts and Sales Dialer calls are not covered/);
});

test('a real reply takes a person off the list, from any line and any channel', async () => {
  const calls = [missed('2026-12-28 09:00:00')];
  const later = '2026-12-28 11:00:00';
  const support = { justcall_number: '61700000002' };
  assert.deepEqual(await statuses({ calls: [...calls, call(later, 'Outgoing', 'Answered', support)] }), []);
  assert.deepEqual(await statuses({ calls: [...calls, call(later, 'Incoming', 'Answered')] }), []);
  assert.deepEqual(await statuses({ calls, texts: [text(later, 'Outgoing', 'Hi', support)] }), []);
  assert.deepEqual(await statuses({ calls, texts: [text(later, 'Outgoing', 'Hi', { medium: '' })] }), ['texted, source not stated']);
  assert.deepEqual(await statuses({ calls, texts: [text(later, 'Outbound', 'Hi', { medium: 'One-To-One via API' })] }), []);
  assert.deepEqual(await statuses({ calls, messages: [whatsapp(later, 'outgoing')] }), []);
  // An answer before the call is not an answer to it.
  assert.deepEqual(await statuses({ calls, texts: [text('2026-12-28 08:00:00', 'Outgoing', 'Hi')] }), ['no reply']);
  // The person is matched by digits, however the number is written.
  assert.deepEqual(await statuses({ calls, texts: [text(later, 'Outgoing', 'Hi', { contact_number: '+61 400 000 001' })] }), []);
});

test('something that did not reach the person keeps them, and says what it was', async () => {
  const calls = [missed('2026-12-28 09:00:00')];
  const later = '2026-12-28 09:01:00';
  const kept = async (status, records) => assert.deepEqual(await statuses({ calls: [...calls, ...records.calls ?? []], ...records.texts && { texts: records.texts }, ...records.messages && { messages: records.messages } }), [status]);
  await kept('automatic or failed reply only', { texts: [text(later, 'Outgoing', 'Sorry we missed you', { medium: 'Zapier Automation' })] });
  await kept('automatic or failed reply only', { texts: [text(later, 'Outgoing', 'Hi', { delivery_status: 'undelivered' })] });
  await kept('automatic or failed reply only', { messages: [whatsapp(later, 'outgoing', {}, { delivery_status: 'failed' })] });
  for (const delivery_status of ['Not Delivered', 'scheduled']) await kept('automatic or failed reply only', { texts: [text(later, 'Outgoing', 'Hi', { delivery_status })] });
  await kept('template message only', { messages: [whatsapp(later, 'outgoing', { is_template: undefined })] });
  for (const type of ['Failed', 'Blocked', 'Busy', 'Abandoned before ringing']) await kept('automatic or failed reply only', { calls: [call(later, 'Outgoing', type)] });
  await kept('template message only', { messages: [whatsapp(later, 'outgoing', { is_template: 'Yes' })] });
  await kept('called back, no answer', { calls: [call(later, 'Outgoing', 'Unanswered')] });
  // The callback matters more than the automatic text around it.
  await kept('called back, no answer', { calls: [call('2026-12-28 09:30:00', 'Outgoing', 'Unanswered')], texts: [text(later, 'Outgoing', 'Sorry', { medium: 'Bulk SMS' }), text('2026-12-28 10:00:00', 'Outgoing', 'Sorry', { medium: 'Bulk SMS' })] });
});

test('an old callback does not label a new call', async () => {
  const rows = await waiting({ calls: [missed('2026-12-21 09:00:00', { contact_name: '' }), call('2026-12-21 10:00:00', 'Outgoing', 'Unanswered'), missed('2026-12-23 09:00:00')] });
  assert.deepEqual(rows.map((r) => [r.name, r.status, r.tries, r.last_time]), [['Anna', 'no reply', '2', '2026-12-23 09:00:00']]);
});

test('the AI voice agent is not a person', async () => {
  for (const trait of ['VOICE_AGENT', 'Voice Agent', 'voice_agent']) {
    const byAgent = { call_traits: ['IVR', trait] };
    const [row] = await waiting({ calls: [call('2026-12-28 21:00:00', 'Incoming', 'Answered', {}, byAgent)] });
    assert.deepEqual([row.status, row.last_action], ['no reply', 'call taken by the AI voice agent']);
    for (const type of ['Answered', 'Unanswered']) {
      assert.deepEqual(await statuses({ calls: [missed('2026-12-28 09:00:00'), call('2026-12-28 10:00:00', 'Outgoing', type, {}, byAgent)] }), ['automatic or failed reply only']);
    }
  }
});

test('STOP alone is an opt-out, and STOP next to a real request is not', async () => {
  const stopText = text('2026-12-28 09:00:00', 'Incoming', ' Stop. ');
  assert.deepEqual(await statuses({ texts: [stopText] }), ['opted out']);
  assert.deepEqual(await statuses({ texts: [stopText, text('2026-12-28 09:00:05', 'Outgoing', 'You are unsubscribed', { medium: 'Bulk SMS' })] }), ['opted out']);
  for (const time of ['2026-12-28 08:00:00', '2026-12-28 10:00:00']) {
    assert.deepEqual(await statuses({ texts: [stopText], calls: [call(time, 'Incoming', 'Voicemail', {}, { voicemail_transcription: 'Call me' })] }), ['no reply']);
  }
  for (const type of ['Voicemail', 'Missed']) assert.deepEqual(await statuses({ calls: [call('2026-12-28 09:00:00', 'Incoming', type, {}, { voicemail_transcription: 'Stop.' })] }), ['no reply']);
  assert.deepEqual(await statuses({ texts: [text('2026-12-28 09:00:00', 'Incoming', 'Позвоните мне, stop')] }), ['no reply']);
  assert.deepEqual(await statuses({ texts: [text('2026-12-28 09:00:00', 'Incoming', 'Can you stop by on Monday?')] }), ['no reply']);
});

test('in the same second, the person spoke last', async () => {
  const time = '2026-12-28 09:00:00';
  assert.deepEqual(await statuses({ texts: [text(time, 'Incoming', 'And in blue?'), text(time, 'Outgoing', 'Yes, in stock')] }), ['no reply']);
  assert.deepEqual(await statuses({ calls: [missed(time)], messages: [whatsapp(time, 'outgoing')] }), ['no reply']);
});

test('callers who hide their number stay separate', async () => {
  const hidden = { contact_number: 'Anonymous', contact_name: '' };
  const rows = await waiting({ calls: [missed('2026-12-28 09:00:00', hidden), missed('2026-12-28 09:30:00', { ...hidden, contact_number: '' }), call('2026-12-28 10:00:00', 'Incoming', 'Answered', hidden)] });
  assert.deepEqual(rows.map((r) => r.contact_number), ['number withheld', 'number withheld']);
  const anonymous = { contact_number: '+266696687' }; // ANONYMOUS on a keypad
  assert.equal((await waiting({ calls: [missed('2026-12-28 09:00:00', anonymous), missed('2026-12-28 09:10:00', anonymous), call('2026-12-28 10:00:00', 'Incoming', 'Answered', anonymous)] })).length, 2);
});

test('every incoming call that nobody took is waiting, whatever JustCall calls it', async () => {
  for (const type of ['Missed', 'missed', 'Busy', 'Unanswered', 'Failed', 'Abandoned before ringing', 'Something new', '', null]) assert.equal((await waiting({ calls: [call('2026-12-28 09:00:00', 'Incoming', type)] })).length, 1, type);
  for (const type of ['Blocked', 'In Progress', 'Restricted']) assert.equal((await waiting({ calls: [call('2026-12-28 09:00:00', 'Incoming', type)] })).length, 0, type);
});

test('the range follows the local clock, and a reply after it still counts', async () => {
  // The local fields are on the clock of the agent, here one in another country, so they must not count.
  const early = Object.assign(missed('2026-12-20 18:25:43'), { call_time: '8:25:43', call_user_date: '2026-12-19', call_user_time: '01:25:43' });
  assert.equal((await waiting({ calls: [early] }, '--to', '2026-12-20'))[0].last_time, '2026-12-20 18:25:43');
  assert.equal((await waiting({ calls: [early] }, '--to', '2026-12-20')).length, 1);
  assert.equal((await waiting({ calls: [missed('2026-12-20 23:59:59')] }, '--to', '2026-12-20')).length, 1);
  assert.equal((await waiting({ calls: [missed('2026-12-21 00:00:00')] }, '--to', '2026-12-20')).length, 0);
  assert.equal((await waiting({ calls: [missed('2026-12-20 09:00:00'), call('2026-12-24 09:00:00', 'Outgoing', 'Answered')] }, '--to', '2026-12-20')).length, 0);
  assert.equal((await waiting({ calls: [missed('2026-12-20 09:00:00')] }, '--to', '2026-12-20 08:00:00')).length, 0);
  assert.equal((await waiting({ calls: [missed('2026-12-20 09:00:00'), missed('2026-12-21 09:00:00')] }, '--to', '2026-12-20')).length, 1);
  assert.equal((await waiting({ calls: [missed('2026-12-09 23:59:59')] })).length, 0);
  assert.equal((await waiting({ calls: [missed('2026-12-10 00:00:00')] }))[0].last_time, '2026-12-10 00:00:00'); // midnight is 00, not 24
  // A reply is placed by its real time, also when that has no leading zero.
  const reply = Object.assign(call('2026-12-20 18:00:00', 'Outgoing', 'Answered'), { call_time: '8:00:00' });
  assert.equal((await waiting({ calls: [missed('2026-12-20 09:00:00'), reply] })).length, 0);

  const sent = (route) => mock.requests.findLast((r) => r.route === route && r.query.has('from_datetime')).query;
  assert.equal(sent('/calls').get('from_datetime'), '2026-12-09');
  for (const route of ['/calls', '/texts', '/whatsapp/messages']) assert.equal(sent(route).has('to_datetime'), false);
});

test('times are shown on the clock of the account owner, not of this computer', async () => {
  mock.on['GET /users'] = list([{ id: 2, role: 'Owner', timezone: 'America/New_York' }]);
  assert.equal((await waiting({ calls: [missed('2026-12-20 10:00:00')] }, '--to', '2026-12-19'))[0].last_time, '2026-12-19 19:00:00');
});

test('WhatsApp is read a day early and cut at the start', async () => {
  const rows = await waiting({ messages: [whatsapp('2026-12-09 23:00:00', 'incoming', {}, { contact_number: '1' }), whatsapp('2026-12-10 00:00:00', 'incoming')] });
  assert.deepEqual(rows.map((r) => r.contact_number), [ANNA]);
  assert.equal(mock.requests.findLast((r) => r.route === '/whatsapp/messages').query.get('from_datetime'), '2026-12-09');
});

test('an account without WhatsApp is told so, and any other failure stops the list', async () => {
  const fail = async (route, answer) => {
    mock.on[`GET ${route}`] = answer;
    return justcall('needs-reply', '--from', '2026-12-10');
  };
  const without = await fail('/whatsapp/messages', { status: 403, json: { message: 'not enabled' } });
  assert.equal(without.code, 0);
  assert.match(without.err, /WhatsApp was not checked.*not enabled/);
  for (const [route, answer] of [['/whatsapp/messages', { status: 400, json: {} }], ['/contacts/blacklist', { status: 403, json: {} }], ['/texts', { json: { status: 'success' } }], ['/calls', { json: { data: [missed('2026-12-28 09:00:00', { call_date: '' })] } }], ['/calls', { json: { data: [missed('2026-12-28 09:00:00', { call_time: null })] } }], ['/whatsapp/messages', list([whatsapp('2026-12-28 09:00:00', 'incoming', {}, { message_date: '' })])]]) {
    const failed = await fail(route, answer);
    assert.equal(failed.code, 1, route);
    assert.equal(failed.out, '', route);
    if (answer.json?.data) assert.match(failed.err, /no readable time/);
    mock.on[`GET ${route}`] = list([]);
  }
  const odd = await fail('/calls', list([call('2026-12-28 09:00:00', 'Sideways', 'Missed')]));
  const bare = await fail('/calls', list([missed('2026-12-28 09:00:00', { call_info: null })]));
  assert.match(bare.err, /direction that this command does not know/);
  assert.match(odd.err, /direction that this command does not know \("Sideways"\)/);
});

test('a restriction shows on any of the numbers of a person', async () => {
  const contact = (number, status, other_numbers = []) => ({ contact_number: number, other_numbers, status });
  const off = { dnd: false, dnm: false, blacklist: false };
  const calls = [missed('2026-12-28 09:00:00')];
  const flags = async (...blocked) => (await waiting({ calls, blocked }))[0].restricted;
  assert.equal(await flags(contact('+61 400 000 001', { ...off, dnd: true })), 'dnd');
  assert.equal(await flags(contact('61400000009', { ...off, dnm: true }, [{ label: 'Work', number: ANNA }])), 'dnm');
  assert.equal(await flags(contact(ANNA, { ...off, dnd: true }), contact(ANNA, { Blacklist: '1', DND: '0' })), 'dnd blacklist');
  assert.equal(await flags(contact('61400000009', { ...off, dnd: true }, ['61400000008', ANNA])), 'dnd');
  assert.equal(await flags(contact(ANNA, { ...off, dnd: true }, '')), 'dnd');
  assert.equal(await flags(contact(ANNA, { blacklist: '0', dnd: 'false', dnm: 1 })), 'dnm');
  assert.equal(await flags(contact(ANNA, off), contact('61400000009', { ...off, dnd: true })), '');
  assert.equal(mock.requests.findLast((r) => r.route === '/contacts/blacklist').query.get('across_team'), 'true');
  for (const status of [null, {}, { do_not_call: true }]) {
    mock.on['GET /contacts/blacklist'] = list([contact(ANNA, status)]);
    assert.match((await justcall('needs-reply', '--from', '2026-12-10')).err, /does not say what it is restricted from/);
  }
});

test('--justcall_number keeps anyone who tried that line, and still sees replies from the others', async () => {
  mock.on['GET /phone-numbers'] = list([{ id: 1, justcall_number: '61700000001' }, { id: 2, justcall_number: '61700000002' }]);
  const two = { justcall_number: '61700000002' };
  const line = ['--justcall_number', '+61 7 0000 0001'];
  assert.equal((await waiting({ calls: [missed('2026-12-28 09:00:00'), missed('2026-12-28 10:00:00', two)] }, ...line)).length, 1);
  assert.equal((await waiting({ calls: [missed('2026-12-28 09:00:00', two)] }, ...line)).length, 0);
  assert.equal((await waiting({ calls: [missed('2026-12-28 09:00:00'), call('2026-12-28 10:00:00', 'Outgoing', 'Answered', two)] }, ...line)).length, 0);
  assert.match((await justcall('needs-reply', '--from', '2026-12-10', '--justcall_number', '61700000003')).err, /not a line on this account. The lines are: 61700000001, 61700000002/);
});

test('needs-reply refuses a range that it cannot answer', async () => {
  const refused = async (pattern, ...argv) => assert.match((await justcall('needs-reply', ...argv)).err, pattern);
  await refused(/3 months, so --from cannot be before 2026-09-30/, '--from', '2026-09-29'); // the day before it could come back short
  await refused(/--from needs a date/);
  for (const date of ['28/12/2026', '2026-02-30', '2026-12-28T10:00', 'last week', '2026-12-28 24:00:00']) await refused(/--from needs a date/, '--from', date);
  await refused(/--from is after --to/, '--from', '2026-12-20', '--to', '2026-12-19');
  await refused(/--justcall_number is empty/, '--from', '2026-12-20', '--justcall_number', '');
  assert.deepEqual(mock.requests, []);
  assert.equal((await justcall('needs-reply', '--from', '2026-09-30')).code, 0);
  assert.equal(mock.requests.find((r) => r.route === '/calls').query.get('from_datetime'), '2026-09-29');
  const users = mock.on['GET /users'];
  mock.on['GET /users'] = list([{ id: 1, role: 'Admin', timezone: 'America/New_York' }]);
  await refused(/no time zone for the account owner/, '--from', '2026-12-20');
  mock.on['GET /users'] = users;
  io.now = Date.parse('2026-12-31T00:00:00Z');
  assert.equal((await justcall('needs-reply', '--from', '2026-10-01')).code, 0);
});

test('a value that a spreadsheet would run is made harmless, and numbers are left alone', () => {
  const cells = (...values) => parseCsv(toCsv(['v'], values.map((v) => ({ v })))).slice(1).map((r) => r.fields[0]);
  assert.deepEqual(cells('=HYPERLINK("x")', '@SUM(A1)', '+1-555-123-4567', '-5+cmd', 'a=b'), ["'=HYPERLINK(\"x\")", "'@SUM(A1)", "'+1-555-123-4567", "'-5+cmd", 'a=b']);
  assert.ok(toCsv(['v'], [{ v: '\n=1' }]).includes("'\n=1"));
  assert.deepEqual(cells('+61412345678', '-5', '12.5', 0), ['+61412345678', '-5', '12.5', '0']);
});

const WAV = Buffer.concat([Buffer.from('RIFF....WAVE'), Buffer.alloc(100)]);
const analysis = { call_summary: 'Wants a scanner', call_transcription: [{ speaker_id: 1, speaker_name: 'Anna', sentence: 'Hello', timestamp: { starttime: 5 } }, { speaker_id: 0, sentence: 'Hi', timestamp: { starttime: 65.4 } }] };
function oneCall(over = {}) {
  const record = call('2026-12-28 09:00:00', 'Incoming', 'Answered', { id: 5, ...over }, { recording: 'https://recordings.test/5' });
  mock.on['GET /calls/5'] = { json: { data: record } };
  mock.on['GET /calls/CA5'] = { json: { data: record } };
  mock.on['GET /calls_ai/5'] = { json: { data: analysis } };
  mock.on['GET /calls/5/recording/download'] = { bytes: WAV };
  return record;
}

test('call-pack saves a call in its own folder, also when it is asked for by SID', async () => {
  const record = oneCall();
  const pack = (await justcall('call-pack', 'CA5', '--out', dir)).json();
  assert.equal(pack.folder, path.join(dir, '5'));
  assert.deepEqual((await readdir(pack.folder)).sort(), ['ai.json', 'call.json', 'recording.wav', 'transcript.md']);
  assert.deepEqual([pack.missing, pack.errors], [[], []]);
  assert.deepEqual(JSON.parse(await readFile(path.join(pack.folder, 'call.json'))), record);
  assert.match(await readFile(path.join(pack.folder, 'transcript.md'), 'utf8'), /Check them against the recording(.|\n)*\[00:05\] Anna: Hello\n\n\[01:05\] Speaker 0: Hi/);
  assert.equal(mock.requests.find((r) => r.route === '/calls_ai/5').query.get('fetch_transcription'), 'true');
  assert.deepEqual(await readFile(path.join(pack.folder, 'recording.wav')), WAV);
});

test('call-pack says what does not exist, and fails only when something went wrong', async () => {
  const pack = async () => { const result = await justcall('call-pack', '5', '--out', dir); return { code: result.code, ...(result.out && result.json()), err: result.err }; };

  oneCall({ call_info: { direction: 'Incoming', type: 'Missed', recording: '' } });
  mock.on['GET /calls_ai/5'] = { status: 404, json: { message: 'no AI data' } };
  const bare = await pack();
  assert.equal(bare.code, 0);
  assert.deepEqual(bare.missing.map((m) => m.split(':')[0]), ['AI data', 'recording']);
  assert.match(bare.missing[0], /no AI data/);

  oneCall();
  mock.on['GET /calls_ai/5'] = { json: { data: { call_summary: 'x', call_transcription: [] } } };
  assert.match((await pack()).missing[0], /transcript/);
  mock.on['GET /calls_ai/5'] = { json: { data: { call_transcription: '' } } };
  assert.match((await pack()).missing[0], /transcript/);
  mock.on['GET /calls_ai/5'] = { json: { data: { call_transcription: { text: 'Hello' } } } };
  assert.match((await pack()).errors[0], /shape that this command does not know/);
  mock.on['GET /calls_ai/5'] = { status: 403, json: { message: 'not in your plan' } };
  assert.match((await pack()).missing[0], /not in your plan/);
  mock.on['GET /calls_ai/5'] = { status: 400, json: { message: 'broken' } };
  const partial = await pack();
  assert.equal(partial.code, 1);
  assert.match(partial.errors[0], /AI data.*broken/);
  assert.equal(partial.files.length, 2); // the call and the recording are still saved

  oneCall();
  mock.on['GET /calls/5/recording/download'] = { bytes: Buffer.from('<html>') };
  const silent = await pack();
  assert.equal(silent.code, 1);
  assert.match(silent.errors[0], /not a recording/);

  mock.on['GET /calls/5'] = { json: { data: {} } };
  assert.match((await pack()).err, /gave no call for 5/);
  assert.match((await justcall('call-pack', '5')).err, /--out <folder> is required/);
  assert.match((await justcall('call-pack')).err, /Usage: justcall call-pack <call id or sid>/);
});
