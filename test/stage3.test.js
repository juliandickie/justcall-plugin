import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseCsv } from '../lib/csv.mjs';
import { start } from './harness.js';
import { list } from './mock.js';

let mock; let dir; let io; let slept; let justcall; let stop;
beforeEach(async () => {
  ({ mock, dir, io, slept, justcall, stop } = await start());
  io.now = Date.parse('2026-12-29T00:00:00Z');
});
afterEach(() => stop());
const table = (csv) => { const [head, ...rows] = parseCsv(csv); return rows.map((r) => Object.fromEntries(head.fields.map((h, i) => [h, r.fields[i]]))); };

const sms = (id, direction, over = {}) => ({ id, direction, agent_id: 1, agent_name: 'Sam', justcall_number: '61700000001', ...over });
function activity(texts = []) {
  mock.on = {
    'GET /calls/analytics/account': { json: { summary: { total_calls: 9, incoming_missed_calls: 2 } } },
    'GET /calls/analytics/agent': { json: { records: [{ agent_id: 1, agent_name: 'Sam', summary: { total_calls: 7, avg_talk_time: 60 } }, { agent_id: 2, agent_name: 'Kim', summary: { total_calls: 2 } }] } },
    'GET /calls/analytics/number': { json: { records: [{ justcall_number: '+61700000001', summary: { total_calls: 9 } }] } },
    'GET /texts': list(texts),
  };
}

test('report puts calls and texts side by side, and leaves nobody out', async () => {
  activity([sms(1, 'Outgoing', { justcall_number: '+61 700 000 001' }), sms(2, 'Incoming'), sms(3, 'Outbound'), sms(4, 'Incoming', { agent_id: 3, agent_name: 'Lee' }), sms(6, 'Outgoing', { agent_id: '0', agent_name: '' }), sms(7, 'Outgoing', { agent_id: undefined, agent_name: undefined }), sms(8, 'Outgoing', { agent_id: 4, agent_name: '' }), sms(5, 'Incoming', { agent_id: null, agent_name: '', justcall_number: '61700000002' })]);
  const month = ['report', '--from', '2026-12-01', '--to', '2026-12-28'];
  const agents = await justcall(...month);
  assert.equal(agents.code, 0, agents.err);
  assert.deepEqual(table(agents.out).map((r) => [r.who, r.total_calls, r.avg_talk_time, r.texts_sent, r.texts_received]), [
    ['whole account', '9', '', '5', '3'], ['Sam', '7', '60', '2', '1'], ['Kim', '2', '', '0', '0'], ['Lee', '', '', '0', '1'], ['unassigned', '', '', '2', '1'], ['4', '', '', '1', '0'],
  ]);
  assert.match(agents.err, /WhatsApp messages, RCS, group texts and Sales Dialer calls are not included/);
  const query = (route) => Object.fromEntries(mock.requests.findLast((r) => r.route === route).query);
  assert.deepEqual(query('/calls/analytics/agent'), { from_date: '2026-12-01', to_date: '2026-12-28' });
  assert.deepEqual([query('/texts').from_datetime, query('/texts').to_datetime], ['2026-12-01 00:00:00', '2026-12-28 23:59:59']);

  const numbers = table((await justcall(...month, '--by', 'number')).out);
  assert.deepEqual(numbers.map((r) => [r.who, r.total_calls, r.texts_received]), [['whole account', '9', '3'], ['+61700000001', '9', '2'], ['61700000002', '', '1']]);
});

test('a line or agent with no name never touches the account row', async () => {
  activity([sms(1, 'Outgoing', { justcall_number: 'account' }), sms(3, 'Outgoing', { justcall_number: 'unassigned' }), sms(2, 'Outgoing', { justcall_number: '' })]);
  mock.on['GET /calls/analytics/number'] = { json: { data: { records: [{ justcall_number: '', summary: { total_calls: 3 } }] } } };
  const rows = table((await justcall('report', '--from', '2026-12-01', '--to', '2026-12-28', '--by', 'number')).out);
  assert.deepEqual(rows.map((r) => [r.who, r.total_calls, r.texts_sent]), [['whole account', '9', '3'], ['unassigned', '3', '1'], ['account', '', '1'], ['unassigned', '', '1']]);
});

test('report leaves texts blank, not zero, when JustCall no longer has them', async () => {
  activity([sms(1, 'Outgoing')]);
  const old = await justcall('report', '--from', '2026-09-01', '--to', '2026-09-30');
  assert.deepEqual(table(old.out).map((r) => [r.who, r.total_calls, r.texts_sent]), [['whole account', '9', ''], ['Sam', '7', ''], ['Kim', '2', '']]);
  assert.match(old.err, /text columns are blank, because JustCall keeps texts only since 2026-09-29/);
  assert.equal(mock.requests.some((r) => r.route === '/texts'), false);
});

test('report refuses what it cannot answer truthfully', async () => {
  activity();
  const refused = async (pattern, from, to, ...more) => assert.match((await justcall('report', '--from', from, '--to', to, ...more)).err, pattern);
  await refused(/one month at a time/, '2026-11-01', '2026-12-02');
  await refused(/4 months, so --from cannot be before 2026-08-29/, '2026-08-28', '2026-09-01');
  await refused(/--from is after --to/, '2026-12-02', '2026-12-01');
  await refused(/whole days/, '2026-12-01 10:00:00', '2026-12-02');
  await refused(/--by is agent or number/, '2026-12-01', '2026-12-02', '--by', 'team');
  assert.match((await justcall('report', '--from', '2026-12-01')).err, /--to needs a date/);
  assert.deepEqual(mock.requests, []);
  assert.equal((await justcall('report', '--from', '2026-11-01', '--to', '2026-12-01')).code, 0);
  mock.on['GET /calls/analytics/agent'] = { json: { status: 'success' } };
  await refused(/no list of records/, '2026-12-01', '2026-12-02');
  mock.on['GET /calls/analytics/account'] = { json: { status: 'success' } };
  await refused(/no totals/, '2026-12-01', '2026-12-02');
});

const NO = { dnd: false, dnm: false, blacklist: false };
function dialer({ members = [], saved = [], blocked = [], imports } = {}) {
  mock.on = {
    'GET /sales_dialer/campaigns/7': { json: { id: 7, name: 'Scanner leads', type: 'Autodial', status: 'Remaining' } },
    'GET /sales_dialer/campaigns/contacts': list(members),
    'GET /sales_dialer/contacts': list(saved),
    'GET /contacts/blacklist': list(blocked),
    'GET /sales_dialer/contacts/custom-fields': { json: { data: [{ key: 11, label: 'City' }, { key: 12, label: 'Twin' }, { key: 13, label: 'Twin' }] } },
    'POST /sales_dialer/contacts/bulk_import': imports ?? { json: { batch_id: 'B', import_status: 'Completed' } }, // the outcomes come only from the status
    'GET /sales_dialer/contacts/bulk_import/status/B': () => ({ json: { batch_id: 'B', import_status: 'Completed', results: mock.writes().at(-1).body.contacts.map((c, index) => ({ index, status: 'created' })) } }),
  };
}
const load = async (csv, ...flags) => {
  const file = path.join(dir, 'leads.csv');
  await writeFile(file, csv);
  const result = await justcall('campaign-load', file, '--campaign', '7', ...flags);
  return { ...result, rows: result.out ? table(result.out) : [] };
};
const leads = (...numbers) => ['name,phone_number', ...numbers.map((n, i) => `Lead ${i + 1},${n}`)].join('\n');
const outcome = (rows) => rows.map((r) => [r.result, r.note]);

test('campaign-load never loads a do-not-call person, under any of their numbers', async () => {
  dialer({
    members: [{ id: 1, phone_number: '61400000001' }],
    saved: [{ id: 2, phone_number: '+61 400 000 002', status: 'DNCA' }, { id: 3, phone_number: '61400000003', status: 'DNCA' }, { id: 4, phone_number: '61400000003', status: 'Active' }, { id: 5, phone_number: '61400000004', status: null }, { id: 6, phone_number: '61400000009', status: 'Active' }],
    blocked: [{ contact_number: '61400000005', status: { ...NO, dnd: true } }, { contact_number: '61499999999', other_numbers: [{ number: '61400000006' }], status: { ...NO, blacklist: true } }, { contact_number: '61400000007', status: { ...NO, dnm: true } }],
  });
  const csv = leads('+61 400 000 001', '+61400000002', '+61400000003', '+61400000004', '+61-400-000-005', '+61400000006', '+61400000007', '+61400000008', '+61 (4) 0000.0008', '+61400000009');
  const expected = [
    ['skipped', 'already in the campaign'], ['skipped', 'on the Sales Dialer do-not-call list'], ['skipped', 'on the Sales Dialer do-not-call list'], ['skipped', 'on the Sales Dialer do-not-call list'],
    ['skipped', 'restricted in JustCall (dnd)'], ['skipped', 'restricted in JustCall (blacklist)'], ['would add', 'on do not message (dnm)'], ['would add', ''], ['skipped', 'repeated in the file'], ['would add', 'would add and update saved details'],
  ];
  const preview = await load(csv);
  assert.equal(preview.code, 0, preview.err);
  assert.deepEqual(outcome(preview.rows), expected);
  assert.match(preview.err, /Campaign 7: "Scanner leads", Autodial, Remaining(.|\n)*Preview only(.|\n)*7 skipped, 3 would add/);
  assert.deepEqual(mock.writes(), []);

  const real = await load(csv, '--yes');
  assert.equal(real.code, 0, real.err);
  const [sent] = mock.writes();
  assert.equal(mock.writes().length, 1);
  assert.equal(sent.body.campaign_id, 7);
  assert.deepEqual(sent.body.contacts.map((c) => c.phone_number), ['+61400000007', '+61400000008', '+61400000009']);
  assert.equal(mock.requests.findLast((r) => r.route === '/contacts/blacklist').query.get('across_team'), 'true');
});

test('a do-not-call entry holds however either number is written', async () => {
  const dnd = { ...NO, dnd: true };
  for (const [stored, lead] of [['61412345678', '+61 0412 345 678'], ['0412 345 678', '+61412345678'], ['4155550123', '+14155550123'], ['0412345678', '+61 0412 345 678'], ['06 123456', '+39 06 123456'], ['+610412345678', '+61412345678'], ['+44 (0)7911 123456', '+447911123456'], ['+46 08 123456', '+46 08 123456'], ['0046 08 123456', '+46 08 123456'], ['+46 08 123456', '+46 8 123456'], ['+46 8 123456', '+46 08 123456'], ['+46 (0)8 123456', '+468123456']]) {
    dialer({ blocked: [{ contact_number: stored, status: dnd }] });
    assert.deepEqual(outcome((await load(leads(lead))).rows), [['skipped', 'restricted in JustCall (dnd)']], `${stored} ${lead}`);
    dialer({ saved: [{ id: 1, phone_number: stored, status: 'DNCA' }] });
    assert.deepEqual(outcome((await load(leads(lead))).rows), [['skipped', 'on the Sales Dialer do-not-call list']], `${stored} ${lead}`);
  }
  dialer({ blocked: [{ contact_number: '03 123 456', status: dnd }] }); // 7 digits without the 0
  assert.match((await load(leads('+61412345678'))).err, /warning: 1 do-not-contact entries have fewer than 8 digits/);
  dialer({ saved: [{ id: 1, phone_number: '03 123 456', status: 'DNCA' }] });
  assert.match((await load(leads('+61412345678'))).err, /warning: 1 Sales Dialer do-not-call entries have fewer than 8 digits/);
  dialer();
  assert.deepEqual(outcome((await load(leads('+971 050 1234567', '+971 50 1234567', '+961 3 123456', '+961 03 123456'))).rows), [['would add', ''], ['skipped', 'repeated in the file'], ['would add', ''], ['skipped', 'repeated in the file']]);
  assert.deepEqual(outcome((await load(leads('+971 50 1234567', '+971 050 1234567', '+1 202 555 0123', '+1 220 555 0123'))).rows), [['would add', ''], ['skipped', 'repeated in the file'], ['would add', ''], ['would add', '']]);
  assert.match((await load(leads('+61412345678-12'))).err, /not a number with its country code/);
  dialer({ saved: [{ id: 1, phone_number: null, status: 'DNCA' }] });
  assert.match((await load(leads('+61412345678'))).err, /1 Sales Dialer do-not-call entries have no number that can be read/);
  dialer({ members: [{ id: 1, phone_number: '+46 08 123456' }] });
  assert.deepEqual(outcome((await load(leads('+46 8 123456'))).rows), [['skipped', 'already in the campaign']]);
  dialer({ saved: [{ id: 1, phone_number: '61412345678', status: 'Active' }], blocked: [{ contact_number: '61412345678', other_numbers: [{ number: '' }], status: { ...NO, dnm: true } }] });
  const both = await load(leads('+61412345678'));
  assert.equal(both.rows[0].note, 'would add and update saved details, on do not message (dnm)');
  assert.doesNotMatch(both.err, /fewer than 8/);
});

test('one phone is loaded once, however it is written', async () => {
  dialer({ saved: [{ id: 1, phone_number: '0412 345 678', status: 'Active' }] });
  assert.match((await load(leads('+61412345678'))).rows[0].note, /update saved details/);
  assert.deepEqual((await load(leads('+61 0498 765 432', '+39 06 123456', '+1 415 555 0123', '+1 215 555 0123'))).rows.map((r) => [r.phone_number, r.result]), [['+61498765432', 'would add'], ['+3906123456', 'would add'], ['+14155550123', 'would add'], ['+12155550123', 'would add']]);
  mock.on['GET /sales_dialer/contacts/bulk_import/status/B'] = { json: { import_status: 'COMPLETED', results: [{ index: '0', status: 'Created' }] } };
  const loaded = await load(leads('+61412345678'), '--yes');
  assert.equal(loaded.code, 0);
  assert.match(loaded.err, /Sent batch B with 1 leads/);
  mock.requests.length = 0;
  dialer({ members: [{ id: 1, phone_number: '0412 345 678' }] });
  assert.deepEqual(outcome((await load(leads('+61412345678', '+61498765432', '+61 0498 765 432'))).rows), [['skipped', 'already in the campaign'], ['would add', ''], ['skipped', 'repeated in the file']]);
});

test('the campaign is named before anyone is loaded, and a damaged file never is', async () => {
  dialer();
  let named;
  const answer = mock.on['POST /sales_dialer/contacts/bulk_import'];
  const seen = [];
  io.err = (line) => seen.push(line);
  mock.on['POST /sales_dialer/contacts/bulk_import'] = () => { named = seen.some((line) => /Scanner leads/.test(line)); return answer; };
  await load(leads('+61400000001'), '--yes');
  assert.equal(named, true);
  delete io.err;
  mock.requests.length = 0;
  const file = path.join(dir, 'latin.csv');
  await writeFile(file, Buffer.from('name,phone_number\nRen\xe9e,+61400000001', 'latin1'));
  assert.match((await justcall('campaign-load', file, '--campaign', '7', '--yes')).err, /not UTF-8/);
  assert.deepEqual(mock.requests, []);
});

test('campaign-load imports nobody when a check cannot be made', async () => {
  for (const route of ['/sales_dialer/campaigns/7', '/sales_dialer/campaigns/contacts', '/sales_dialer/contacts', '/contacts/blacklist']) {
    for (const answer of [{ status: 403, json: {} }, { json: { status: 'Something went wrong', data: [] } }]) {
      dialer();
      mock.on[`GET ${route}`] = answer;
      const { code, out } = await load(leads('+61400000001'), '--yes');
      assert.equal(code, 1, route);
      assert.equal(out, '', route);
      assert.deepEqual(mock.writes(), [], route);
    }
  }
});

test('campaign-load refuses the whole file for one bad row, and names every one', async () => {
  dialer();
  const bad = await load(['name,phone_number,birthday', 'Local,0412 345 678,', 'Plus zero,+0412 345 678,', 'Zero kept,+61 (0)412 345 678,', 'Sheet,6.14E+10,', 'No code,(415) 555-0123,', ',+61400000001,', 'Date,+61400000002,31/12/1990', 'Fine,+61400000003,1990-12-31', 'Short,+61400000004'].join('\n'), '--yes');
  assert.equal(bad.code, 1);
  for (const line of [2, 3, 4, 5, 6]) assert.match(bad.err, new RegExp(`line ${line}: .* is not a number with its country code`));
  assert.match(bad.err, /line 7: has no name(.|\n)*line 8: the birthday(.|\n)*line 10: has 2 values for 3 columns/);
  assert.doesNotMatch(bad.err, /line 9/);
  mock.requests.length = 0;
  assert.match((await load('name,phone\nA,+61400000001')).err, /The file has no column called phone_number/);
  assert.deepEqual(mock.requests, []);
  assert.match((await load('name,phone_number,phone\nA,+61400000001,x')).err, /No Sales Dialer custom field is called "phone"/);
  assert.match((await load('name\nA')).err, /no column called phone_number/);
  assert.match((await load('name,name,phone_number\nA,B,+61400000001')).err, /two columns called "name"/);
  assert.match((await load('name,phone_number\n')).err, /no leads/);
  assert.match((await load('name,phone_number,Twin\nA,+61400000001,x')).err, /Two Sales Dialer custom fields are called "Twin"/);
  assert.match((await justcall('campaign-load', path.join(dir, 'leads.csv'))).err, /--campaign needs the number/);
  assert.deepEqual(mock.writes(), []);
});

test('campaign-load sends details and custom fields, and never a blank', async () => {
  dialer();
  await load('\uFEFFname,phone_number,email,City,birthday\nAnna,+61400000001,,Brisbane,1990-12-31\nBob,+61400000002,bob@x.test,,', '--yes');
  assert.deepEqual(mock.writes()[0].body.contacts, [{ phone_number: '+61400000001', name: 'Anna', birthday: '1990-12-31', custom_fields: [{ id: 11, value: 'Brisbane' }] }, { phone_number: '+61400000002', name: 'Bob', email: 'bob@x.test' }]);
  mock.requests.length = 0;
  await load(leads('+61400000001'));
  assert.equal(mock.requests.some((r) => r.route.endsWith('custom-fields')), false); // an account with none answers 400
});

test('campaign-load waits for each batch, and reports each lead', async () => {
  const many = leads(...Array.from({ length: 251 }, (_, i) => `+614000${String(i).padStart(5, '0')}`));
  dialer({ imports: { json: { batch_id: 'B', import_status: 'Pending' } } });
  let polls = 0;
  mock.on['GET /sales_dialer/contacts/bulk_import/status/B'] = () => (++polls % 3 ? { json: { batch_id: 'B', import_status: 'InProgress' } } : { json: { batch_id: 'B', import_status: 'Completed', results: Array.from({ length: polls === 3 ? 250 : 1 }, (_, index) => ({ index, status: index === 1 ? 'rejected' : 'created', message: index === 1 ? 'Enter a valid phone number.' : undefined })) } });
  const { code, rows, err } = await load(many, '--yes');
  assert.deepEqual(mock.writes().map((w) => w.body.contacts.length), [250, 1]);
  assert.deepEqual(outcome(rows.slice(0, 2)), [['created', ''], ['rejected', 'Enter a valid phone number.']]);
  assert.equal(code, 1);
  assert.match(err, /250 created, 1 rejected/);
  assert.deepEqual(slept, Array(6).fill(5));
});

test('campaign-load stops when it cannot tell what happened, and never says "failed" for a lead that may be in', async () => {
  const many = leads(...Array.from({ length: 251 }, (_, i) => `+614000${String(i).padStart(5, '0')}`));
  const ends = async (imports, status, result, pattern) => {
    dialer({ imports });
    mock.requests.length = 0;
    if (status) mock.on['GET /sales_dialer/contacts/bulk_import/status/B'] = status;
    const { code, rows, err } = await load(many, '--yes');
    assert.equal(code, 1);
    assert.equal(mock.writes().length, 1);
    assert.deepEqual([rows[0].result, rows[249].result, rows[250].result], [result, result, 'not tried']);
    assert.match(`${rows[0].note}\n${err}`, pattern);
  };
  const accepted = { json: { batch_id: 'B', import_status: 'Pending' } };
  await ends((_, res) => { res.destroy(); }, null, 'unknown', /may or may not have happened(.|\n)*run a new preview, without --yes/);
  await ends(accepted, { status: 400, json: { message: 'no' } }, 'unknown', /Batch B was sent, but its result could not be read: HTTP 400/);
  await ends(accepted, accepted, 'unknown', /still importing after 10 minutes \(batch B\)/);
  assert.equal(slept.length, 121); // one before the refusal above, then 10 minutes
  await ends(accepted, { json: { batch_id: 'B', import_status: 'Completed' } }, 'unknown', /says nothing about this lead/);
  await ends(accepted, { json: { batch_id: 'B', import_status: 'Completed', results: [null] } }, 'unknown', /Batch B was sent, but its result could not be read/);
  for (const odd of ['', 'Skipped']) await ends(accepted, { json: { batch_id: 'B', import_status: 'Completed', results: Array.from({ length: 250 }, (_, index) => ({ index, status: odd, message: '' })) } }, 'unknown', /says nothing about this lead \(batch B\)/);
  await ends({ json: { status: 'error', status_code: 500 } }, null, 'unknown', /answered error(.|\n)*may or may not have happened/);
  await ends({ json: { import_status: 'Pending' } }, null, 'unknown', /no batch id/);
  await ends({ status: 400, json: { message: 'bad campaign' } }, null, 'failed', /bad campaign/);
});
