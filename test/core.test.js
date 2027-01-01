import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { ENDPOINTS, accountsPath, isRead, saveAccount } from '../lib/api.mjs';
import { run } from '../lib/cli.mjs';
import { start } from './harness.js';
import { contactBook, list, startMock } from './mock.js';

let mock; let dir; let env; let slept; let io; let justcall; let stop;
beforeEach(async () => { ({ mock, dir, env, slept, io, justcall, stop } = await start()); });
afterEach(() => stop());

const people = (n, from = 1) => Array.from({ length: n }, (_, i) => ({ id: from + i }));

// The smallest value that each field accepts, from the definitions themselves.
const sample = (field, name) => {
  if (field.enum) return field.enum[0];
  if (field.type === 'array') return [sample(field.items, name)];
  if (field.type === 'object') return Object.fromEntries(Object.entries(field.fields ?? {}).filter(([, f]) => f.required).map(([n, f]) => [n, sample(f, n)]));
  return { string: /number/.test(name) ? '61400000000' : 'x', number: 7, boolean: true }[field.type];
};

// Commands that need one thing out of several, which the field list cannot say.
const ALSO = {
  'delete-contact': { flags: ['--id', '5'] },
  'sales-dialer-remove-contact-from-campaign': { flags: ['--contact_id', '5'] },
  'update-contact': { data: { id: 5 } },
  'update-contact-status': { data: { id: 5, add_to: ['dnd'] } },
  'sd-bulk-delete-contacts': { data: { contact_ids: [5] } },
  'sd-bulk-add-dnca': { data: { contact_ids: [5] } },
  'sales-dialer-add-contact-to-campaign': { data: { contact_id: 5 } },
};

test('every endpoint sends its own method, route, filters and body, and no write goes out without --yes', async () => {
  assert.equal(Object.keys(ENDPOINTS).length, 103);
  for (const [name, { method, route, query = {}, body }] of Object.entries(ENDPOINTS)) {
    if (name === 'call-recording-download') continue;
    const ids = [...route.matchAll(/\{/g)].map((_, i) => `9${i}`);
    const filters = Object.entries(query).filter(([, f]) => f.required).flatMap(([q, f]) => [`--${q}`, String([sample(f, q)].flat()[0])]);
    const data = body && { ...sample({ type: 'object', fields: body }), ...ALSO[name]?.data };
    const args = [name, ...ids, ...filters, ...(ALSO[name]?.flags ?? []), ...(data ? ['--data', JSON.stringify(data)] : [])];
    mock.on = { 'GET /contacts': list([]), 'GET /contacts/blacklist': list([]), 'GET /texts/groups/90': { json: { members: [{ phone_number: '61400000000' }] } }, 'GET /sales_dialer/contacts': list([]) };

    if (!isRead(name)) {
      mock.requests.length = 0;
      const preview = await justcall(...args);
      assert.equal(preview.json().dry_run, true, name);
      assert.deepEqual(mock.writes(), [], `${name} wrote during a preview`);
      args.push('--yes');
    }
    mock.requests.length = 0;
    const done = await justcall(...args);
    assert.equal(done.code, 0, `${name}: ${done.err}`);
    const [sent] = mock.requests;
    assert.equal(`${sent.method} /v2.1${sent.route}`, `${method} ${ids.reduce((r, id) => r.replace(/\{\w+\}/, id), route)}`);
    assert.deepEqual(sent.body, data, name);
    for (const q of Object.keys(query).filter((k) => query[k].required)) assert.ok(sent.query.has(q), `${name} lost ${q}`);
  }
});

test('the key goes in the header, and never into a message', async () => {
  await justcall('users-list');
  assert.equal(mock.requests[0].headers.authorization, 'key:secret');
  assert.equal(mock.requests[0].headers['x-justcall-client'], 'justcall-plugin');
  mock.key = 'something else'; // the mock repeats the key that it was sent
  const refused = await justcall('users-list');
  assert.equal(refused.code, 1);
  assert.match(refused.err, /HTTP 401: bad credentials \*\*\*:\*\*\*/);

  mock.key = 'livekey:livesecret'; // saved with the line endings of a Windows file
  Object.assign(env, { JUSTCALL_API_KEY: 'livekey\r', JUSTCALL_API_SECRET: 'livesecret\r\n' });
  const windows = await justcall('users-list', '--account', 'environment');
  assert.equal(windows.code, 0, windows.err);
  mock.next = [{ status: 400, json: { message: `${'x'.repeat(495)}livesecret` } }]; // a secret at the cut
  assert.doesNotMatch((await justcall('users-list', '--account', 'environment')).err, /live/);
  mock.next = [{ json: { status_code: 401, status: 'Invalid key livekey:livesecret' } }];
  assert.doesNotMatch((await justcall('users-list', '--account', 'environment')).err, /live/);

  Object.assign(env, { JUSTCALL_API_KEY: 'abc123', JUSTCALL_API_SECRET: 'abc' }); // one inside the other
  assert.doesNotMatch((await justcall('users-list', '--account', 'environment')).err, /123/);
});

test('a contact command without a real id or number is refused, with or without --yes', async () => {
  for (const number of ['+', '12', '+1 (2']) {
    for (const yes of [[], ['--yes']]) {
      assert.match((await justcall('delete-contact', '--contact_number', number, '--across_team', 'true', ...yes)).err, /at least 5 digits/);
      assert.match((await justcall('update-contact', '--data', JSON.stringify({ contact_number: number, first_name: 'X' }), ...yes)).err, /at least 5 digits/);
    }
  }
  assert.match((await justcall('delete-contact', '--contact_number', '', '--yes')).err, /contact_number is empty/);
  assert.match((await justcall('texts-list', '--contact_number', ' ')).err, /contact_number is empty/);
  assert.match((await justcall('contacts-list', '--status', '')).err, /status is empty/);
  assert.match((await justcall('delete-contact', '--across_team', 'true', '--yes')).err, /at least 5 digits/);
  assert.match((await justcall('update-contact-status', '--data', '{"add_to":["dnd"]}', '--yes')).err, /at least 5 digits/);
  assert.match((await justcall('update-contact-status', '--data', '{"id":5,"add_to":["dnd"],"remove_from":["blacklist"]}', '--yes')).err, /give one of add_to and remove_from/);
  // A preview by id shows one contact, and a number next to it could reach more.
  assert.match((await justcall('delete-contact', '--id', '5', '--contact_number', '61400000000')).err, /ignores contact_number when id is given/);
  assert.match((await justcall('update-contact-status', '--data', '{"id":5,"contact_number":"61400000000","add_to":["dnd"]}')).err, /ignores contact_number when id is given/);
  for (const data of ['{}', '{"contact_ids":[]}', '{"contact_ids":[],"contact_numbers":[]}', '{"contact_ids":[1],"contact_numbers":["61400000000"]}']) {
    assert.match((await justcall('sd-bulk-delete-contacts', '--data', data, '--yes')).err, /give one of contact_ids and contact_numbers/);
  }
  assert.deepEqual(mock.requests, []);
});

test('two fields are refused when JustCall would use only one of them', async () => {
  const people = { contact_number: '61400000000', justcall_number: '61700000000' };
  const send = (name, data) => justcall(name, '--yes', '--data', JSON.stringify(data));
  assert.match((await send('whatsapp-message-send', { ...people, template_id: 1, body: 'Hi Anna' })).err, /ignores body when template_id is given/);
  assert.match((await send('rcs-message-send', { contact_number: '61400000000', rcs_phone_id: 1, template_id: 1, media_url: 'https://x.test/a.png' })).err, /ignores media_url/);
  assert.match((await send('sales-dialer-add-contact-to-campaign', { campaign_id: 1, contact_id: 5, phone_number: '61400000000' })).err, /give one of contact_id and phone_number/);
  assert.match((await justcall('call-list', '--ivr_digit', '0', '--call_type', 'INCOMING_MISSED')).err, /ignores call_type when ivr_digit is given/);
  assert.deepEqual(mock.requests, []);
  assert.equal((await send('whatsapp-message-send', { ...people, template_id: 1, media_url: 'https://x.test/a.png' })).code, 0);
});

test('--data can be a file or stdin', async () => {
  const data = '{"contact_number":"61400000000"}';
  const file = path.join(dir, 'data.json');
  await writeFile(file, data);
  await justcall('texts-checkreply', '--data', file);
  io.stdin = Readable.from([data]);
  await justcall('texts-checkreply', '--data', '-');
  assert.deepEqual(mock.requests.map((r) => r.body), [JSON.parse(data), JSON.parse(data)]);
});

test('an option that takes one value is refused when it is given twice', async () => {
  assert.match((await justcall('texts-list', '--contact_number', '61400000001', '--contact_number', '61400000002')).err, /--contact_number takes one value/);
  assert.deepEqual(mock.requests, []);
});

test('an id cannot reach another endpoint', async () => {
  await justcall('call-get', '5/journey?x=1');
  assert.equal(mock.requests[0].route, '/calls/5%2Fjourney%3Fx%3D1');
});

test('a write does not follow a redirect, which would drop it', async () => {
  mock.on['POST /texts/new'] = { status: 302, headers: { location: `${mock.base}/v2.1/users` }, json: {} };
  const moved = await justcall('texts-new', '--yes', '--data', '{"body":"Hi","contact_number":"+61400000000","justcall_number":"+61700000000"}');
  assert.equal(moved.code, 1);
  assert.match(moved.err, /HTTP 302/);
  assert.equal(mock.requests.length, 1);
});

test('a list filter given twice is sent twice', async () => {
  await justcall('contacts-list', '--status', 'dnd', '--status', 'blacklist');
  assert.deepEqual(mock.requests[0].query.getAll('status'), ['dnd', 'blacklist']);
});

test('reads repeat after a dropped connection or a server error, and writes never do', async () => {
  mock.next = ['drop', { status: 502, json: {} }];
  assert.equal((await justcall('users-list')).code, 0);
  assert.equal(mock.requests.length, 3);

  const text = ['texts-new', '--yes', '--data', '{"body":"Hi","contact_number":"+61400000000","justcall_number":"+61700000000"}'];
  for (const failure of ['drop', { status: 500, json: { message: 'oops' } }]) {
    mock.requests.length = 0;
    mock.next = [failure];
    const lost = await justcall(...text);
    assert.equal(lost.code, 1);
    assert.match(lost.err, /may or may not have happened/);
    assert.equal(mock.requests.length, 1);
  }
});

test('a refused request waits by the clock of JustCall, not of this computer', async () => {
  const anHourAgo = Date.now() - 3_600_000;
  const headers = { date: new Date(anHourAgo).toUTCString(), 'x-rate-limit-burst-reset': String(Math.floor(anHourAgo / 1000) + 20) };
  mock.next = [{ status: 429, headers, json: {} }];
  const text = await justcall('texts-new', '--yes', '--data', '{"body":"Hi","contact_number":"+61400000000","justcall_number":"+61700000000"}');
  assert.equal(text.code, 0, text.err);
  assert.equal(mock.requests.length, 2); // a 429 never ran, so even a write goes again
  assert.deepEqual(slept, [20]);
});

test('a refusal with no headers still waits, and gives up in the end', async () => {
  mock.next = Array(5).fill({ status: 429, json: { message: 'slow down' } });
  const result = await justcall('users-list');
  assert.match(result.err, /refused this 5 times.*slow down/);
  assert.deepEqual(slept, [5, 10, 20, 40]);
});

test('an hourly limit stops at once', async () => {
  const now = Date.now();
  mock.next = [{ status: 429, json: {}, headers: { date: new Date(now).toUTCString(), 'x-rate-limit-remaining': '0', 'x-rate-limit-reset': String(Math.floor(now / 1000) + 1200) } }];
  assert.match((await justcall('users-list')).err, /hourly JustCall limit is used up. It resets in 20 minutes/);
  assert.equal(mock.requests.length, 1);
});

test('the last request of a minute makes the next one wait', async () => {
  const now = Date.now();
  mock.on['GET /users'] = list(people(3));
  mock.next = [{ json: { data: people(3) }, headers: { date: new Date(now).toUTCString(), 'x-rate-limit-burst-remaining': '0', 'x-rate-limit-burst-reset': String(Math.floor(now / 1000) + 30) } }];
  assert.equal((await justcall('users-list', '--all')).json().length, 3);
  assert.deepEqual(slept, [30]);
});

test('a failure inside a 200 answer is a failure', async () => {
  const remove = ['delete-contact', '--id', '5', '--yes'];
  for (const json of [{ status: 'failed' }, { status: 'error', message: 'no' }, { status_code: 404 }, { status: 'Contact not found' }, { status_code: 401, status: '' }]) {
    mock.on['DELETE /contacts'] = { json };
    assert.equal((await justcall(...remove)).code, 1, JSON.stringify(json));
  }
  mock.on['DELETE /contacts'] = { bytes: '<html>' };
  assert.match((await justcall(...remove)).err, /not JSON.*may or may not/);
  mock.on['GET /texts'] = { json: { status: 'error', data: [] } };
  assert.equal((await justcall('texts-list')).code, 1);
  // A read can use "status" for the record itself.
  mock.on['GET /sales_dialer/campaigns/1'] = { json: { id: 1, status: 'Completed' } };
  assert.equal((await justcall('sales-dialer-campaign-get', '1')).code, 0);
});

test('a sent text is a success in the words of the live API, and any other sentence is not', async () => {
  const text = ['texts-new', '--yes', '--data', '{"body":"Hi","contact_number":"+61400000000","justcall_number":"+61700000000"}'];
  mock.on['POST /texts/new'] = { json: { status: 'SMS sent successfully', data: [{ id: 5, delivery_status: '' }] } };
  const sent = await justcall(...text);
  assert.equal(sent.code, 0, sent.err);
  assert.equal(sent.json().data[0].id, 5);
  for (const status of ['SMS cannot be sent successfully', '0 of 1 SMS sent successfully', 'No SMS sent successfully', 'SMS already sent successfully', 'SMS sent successfully: false', 'Insufficient credit']) {
    mock.on['POST /texts/new'] = { json: { status, data: [] } };
    const unclear = await justcall(...text);
    assert.equal(unclear.code, 1, status);
    assert.match(unclear.err, /may or may not have happened/, status);
  }
  for (const delivery_status of ['failed', 'undelivered']) {
    mock.on['POST /texts/new'] = { json: { status: 'SMS sent successfully', data: [{ id: 5, delivery_status }] } };
    const lost = await justcall(...text);
    assert.equal(lost.code, 1, delivery_status);
    assert.match(lost.err, /JustCall did not do all of this/);
  }
});

test('a bulk change that leaves people out says so', async () => {
  const add = ['bulk-add-contacts-to-blacklist', '--yes', '--data', '{"add_to":["dnd"],"contact_numbers":["61400000000"]}'];
  mock.on['POST /contacts/bulk-add/blacklist'] = { json: { status: 'success', data: { failed: { numbers: ['61400000000'], agent_ids: [1] }, skipped: { numbers: [] } } } };
  const partial = await justcall(...add);
  assert.equal(partial.code, 1);
  assert.match(partial.err, /did not do all of this \(1 /);
  assert.equal(partial.json().data.failed.numbers[0], '61400000000');
  mock.on['POST /contacts/bulk-add/blacklist'] = { json: { status: 'success', data: { failed: [], skipped: [] } } };
  assert.equal((await justcall(...add)).code, 0);

  mock.on['PUT /sales_dialer/campaigns/contacts/timezone'] = { json: { status: 'success', data: { results: [{ contact_id: 1, status: 'success' }, { contact_id: 2, status: 'Failed' }] } } };
  assert.match((await justcall('sales-dialer-update-campaign-contacts-timezone', '--yes', '--data', '{"campaign_id":1,"contacts":[{"contact_id":1},{"contact_id":2}]}')).err, /\(1 /);
  mock.on['POST /sales_dialer/contacts/bulk-delete'] = { json: { status: 'success', data: { deleted: [], skipped: ['1', '2'], skipped_ids: [3] } } };
  assert.match((await justcall('sd-bulk-delete-contacts', '--yes', '--data', '{"contact_ids":[3]}')).err, /\(3 /);
  mock.on['POST /sales_dialer/contacts/bulk_import'] = { json: { batch_id: 'B', import_status: 'Pending', import_summary: { rejected: 2 } } };
  const load = ['bulk-import-contacts', '--yes', '--data', '{"contacts":[{"phone_number":"61400000000"}]}'];
  assert.match((await justcall(...load)).err, /\(2 /);
  mock.on['POST /sales_dialer/contacts/bulk_import'] = { json: { batch_id: 'B', import_status: 'Failed', import_summary: { received: 250, rejected: 2 } } };
  assert.match((await justcall(...load)).err, /\(250 /);
  mock.on['POST /sales_dialer/contacts/bulk_import'] = { json: { batch_id: 'B', import_status: 'Failed', import_summary: { received: 0, rejected: 0 } } };
  assert.equal((await justcall(...load)).code, 1);
  mock.on['POST /whatsapp/messages/send'] = { json: { id: 1, delivery_status: 'failed', failure_reason: 'Invalid number' } };
  const message = await justcall('whatsapp-message-send', '--yes', '--data', '{"contact_number":"61400000000","justcall_number":"61700000000","body":"Hi"}');
  assert.equal(message.code, 1);
  assert.match(message.out, /Invalid number/);
});

test('looking for a reply needs no --yes', async () => {
  assert.equal((await justcall('texts-checkreply', '--data', '{"contact_number":"61400000000"}')).code, 0);
  assert.equal(mock.requests[0].method, 'POST');
});

test('--all reads every page, wherever the list starts, and keeps the filters', async () => {
  for (const start of [0, 1]) {
    mock.requests.length = 0;
    mock.on['GET /contacts'] = list(people(1200), { start }); // no current_page and no total
    const all = (await justcall('contacts-list', '--all', '--across_team', 'true')).json();
    assert.equal(new Set(all.map((c) => c.id)).size, 1200, `a list that starts at page ${start}`);
    assert.equal(all.length, 1200);
    for (const { query } of mock.requests) assert.equal(query.get('across_team'), 'true');
    assert.equal(mock.requests[0].query.get('per_page'), '500');
  }
  mock.on['GET /contacts'] = list([]);
  assert.deepEqual((await justcall('contacts-list', '--all')).json(), []);
});

test('--all refuses to pass off part of a list as the whole', async () => {
  mock.on['GET /users'] = list(people(3), { total_count: 5 });
  assert.match((await justcall('users-list', '--all')).err, /gave 3 records and said there are 5/);
  for (const total of ['total_texts', 'total']) {
    mock.on['GET /texts'] = list(people(3), { [total]: 5 });
    assert.match((await justcall('texts-list', '--all')).err, /gave 3 records and said there are 5/);
  }
  mock.on['GET /contacts/blacklist'] = { json: { status: 'Something went wrong', data: [] } };
  assert.match((await justcall('list-blacklist-contacts', '--all')).err, /answered: Something went wrong/);
  mock.on['GET /contacts'] = { json: { status: 'Invalid agent id' } };
  assert.match((await justcall('contacts-list', '--all')).err, /answered: Invalid agent id/);
  let reads = 0; // a dialer call whose note changes between two reads of the same page
  mock.on['GET /sales_dialer/calls'] = ({ query }) => ({ json: { data: Number(query.get('page')) < 2 ? [{ call_id: 1, notes: `read ${reads++}` }] : [] } });
  assert.equal((await justcall('sales-dialer-call-list', '--all')).json().length, 1);
  mock.on['GET /contacts/blacklist'] = list([{ ref_id: 'a' }, { ref_id: 'b' }, { name: 'no id' }, { name: 'none here either' }]);
  assert.equal((await justcall('list-blacklist-contacts', '--all')).json().length, 4);
  mock.on['GET /users'] = { json: { status: 'success' } };
  assert.match((await justcall('users-list', '--all')).err, /no list of records/);
  assert.match((await justcall('users-list', '--all', '--page', '2')).err, /leave out --page/);
  assert.match((await justcall('contacts-list', '--all', '--last_contact_id_fetched', '5')).err, /leave out --last_contact_id_fetched/);
  mock.on['GET /sales_dialer/campaigns/contacts'] = list(people(3), { total_count: 5 });
  const campaign = await justcall('sales-dialer-campaign-contacts-list', '--campaign_id', '1', '--all');
  assert.equal(campaign.code, 0);
  assert.match(campaign.err, /includes past contacts/);
});

test('a wrong field or value is refused before anything is sent', async () => {
  const refused = async (pattern, ...argv) => {
    const { code, err } = await justcall(...argv);
    assert.equal(code, 1);
    assert.match(err, pattern);
  };
  await refused(/Unknown option '--contact_no'/, 'contacts-list', '--contact_no', '1');
  await refused(/status\[0\] must be one of: blacklist, dnd, dnm/, 'contacts-list', '--status', 'blocked');
  await refused(/per_page can be at most 20/, 'call-ai-list', '--per_page', '100');
  await refused(/across_team must be true or false/, 'contacts-list', '--across_team', 'yes');
  await refused(/campaign_id is required/, 'sales-dialer-campaign-contacts-list');
  await refused(/agent_id must be a number/, 'call-list', '--agent_id', 'sam');
  await refused(/contact_no is not a field here(.|\n)*contact_number is required/, 'texts-new', '--data', '{"body":"x","justcall_number":"1","contact_no":"2"}');
  await refused(/across_team must be true or false/, 'create-contact', '--data', '{"first_name":"A","contact_number":"1","across_team":"false"}');
  await refused(/contacts has 251 items, and JustCall takes at most 250/, 'bulk-import-contacts', '--data', JSON.stringify({ contacts: Array(251).fill({ phone_number: '1' }) }));
  await refused(/contacts\[0\].phone is not a field here/, 'bulk-import-contacts', '--data', '{"contacts":[{"phone":"1"}]}');
  await refused(/not valid JSON/, 'texts-new', '--data', '{nope');
  for (const who of [[], ['--contact_id', '2', '--remove_all', 'true'], ['--phone_number', '61400000000', '--remove_all', 'true']]) {
    await refused(/and remove_all, and only one/, 'sales-dialer-remove-contact-from-campaign', '--campaign_id', '1', ...who, '--yes');
  }
  for (const id of ['', '.', '..']) await refused(/Usage: justcall call-get <id>/, 'call-get', id);
  assert.deepEqual(mock.requests, []);
});

test('a preview shows who a message or call would reach', async () => {
  mock.on['GET /contacts'] = list([{ id: 1, name: 'Sam Lee' }, { id: 2, first_name: 'Sam', last_name: 'Lee' }, { id: 3, name: '' }]); // one copy for each agent
  mock.on['GET /contacts/blacklist'] = list([{ contact_number: '0400 000 000', status: { blacklist: false, dnd: false, dnm: true } }]);
  for (const name of ['texts-new', 'whatsapp-message-send', 'rcs-message-send', 'initiate-outbound-call']) {
    const data = { ...sample({ type: 'object', fields: ENDPOINTS[name].body }), contact_number: '+61 400 000 000' };
    assert.deepEqual((await justcall(name, '--data', JSON.stringify(data))).json().current, { saved_as: ['Sam Lee', '(no name)'], restricted: ['dnm'] }, name);
    assert.equal(mock.requests.find((r) => r.route === '/contacts').query.get('across_team'), 'true');
    assert.equal(mock.requests.find((r) => r.route === '/contacts').query.get('contact_number'), '61400000000');
    mock.requests.length = 0;
    assert.match((await justcall(name, '--data', JSON.stringify({ ...data, contact_number: ' ' }), '--yes')).err, /at least 5 digits/, name);
    assert.deepEqual(mock.requests, []);
  }
});

test('a blank or short number is refused wherever a change can carry one', async () => {
  for (const number of ['', '123']) {
    for (const args of [
      ['sd-bulk-delete-contacts', '--data', JSON.stringify({ contact_numbers: ['61400000000', number] })],
      ['sd-bulk-add-dnca', '--data', JSON.stringify({ contact_numbers: [number] })],
      ['bulk-add-contacts-to-blacklist', '--data', JSON.stringify({ add_to: ['dnd'], contact_numbers: [number] })],
      ['sales-dialer-remove-contact-from-campaign', '--campaign_id', '1', '--phone_number', number],
      ['texts-groups-create', '--data', JSON.stringify({ body: 'Hi', group_name: 'G', justcall_number: '61700000000', members: [{ type: 'contact', phone_number: number }] })],
      ['bulk-import-contacts', '--data', JSON.stringify({ contacts: [{ phone_number: number }] })],
      ['appointment-create', '--data', JSON.stringify({ ...sample({ type: 'object', fields: ENDPOINTS['appointment-create'].body }), customer_number: number })],
    ]) for (const yes of [[], ['--yes']]) assert.match((await justcall(...args, ...yes)).err, /at least 5 digits|phone_number is empty/, args.join(' '));
  }
  assert.deepEqual(mock.requests, []);
  mock.on['GET /sales_dialer/contacts'] = list([]);
  assert.equal((await justcall('sd-list-contact', '--phone_number', '123')).code, 0); // a search may be short
});

test('a number that is too short to check against the do-not-contact list is said', async () => {
  mock.on['GET /contacts'] = list([]);
  mock.on['GET /contacts/blacklist'] = list([{ contact_number: '390212345678', status: { dnd: false, dnm: true } }]);
  const text = async (contact_number) => (await justcall('texts-new', '--data', JSON.stringify({ body: 'Hi', justcall_number: '61700000000', contact_number }))).err;
  for (const number of ['5550123', '02123456']) assert.match(await text(number), new RegExp(`too short to check against the do-not-contact list: ${number}\\.`));
  assert.doesNotMatch(await text('+390212345678'), /too short/);
});

test('a change by a number that nobody has warns that it can still reach others', async () => {
  mock.on['GET /contacts'] = list([]);
  assert.match((await justcall('delete-contact', '--contact_number', '412345')).err, /no contact has exactly this number/);
  mock.on['GET /contacts'] = list(people(1));
  assert.doesNotMatch((await justcall('delete-contact', '--contact_number', '+61 400 000 000')).err, /no contact has/);
  assert.equal(mock.requests.at(-1).query.get('contact_number'), '61400000000');
});

test('across_team with an id is refused, because JustCall then changes one copy only', async () => {
  for (const argv of [
    ['delete-contact', '--id', '5', '--across_team', 'true'],
    ['update-contact', '--data', '{"id":5,"across_team":true,"email":"a@b.co"}'],
    ['update-contact-status', '--data', '{"id":5,"across_team":true,"add_to":["dnd"]}'],
  ]) assert.match((await justcall(...argv, '--yes')).err, /across_team works only with contact_number/);
  assert.deepEqual(mock.requests, []);
  assert.equal((await justcall('delete-contact', '--id', '5', '--across_team', 'false')).code, 0);
});

test('a delete by number always says that it can reach more than the preview shows', async () => {
  mock.on['GET /contacts'] = list(people(1));
  assert.match((await justcall('delete-contact', '--contact_number', '61400000000')).err, /deletes every contact that contains this number/);
  assert.doesNotMatch((await justcall('delete-contact', '--id', '5')).err, /every contact/);
});

test('a number that the same team member already holds is refused, with the reason', async () => {
  const contacts = [{ id: 1, agent_id: 7, contact_number: '61400000001' }, { id: 2, agent_id: 7, contact_number: '61400000002' }, { id: 3, agent_id: 8, contact_number: '61400000003' }];
  contactBook(mock, contacts);
  const change = (id) => justcall('update-contact', '--data', JSON.stringify({ id, contact_number: '61400000002' }), '--yes');
  const refused = await change(1);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /already exists for the agent with agent_id 7/);
  assert.equal(contacts[0].contact_number, '61400000001');
  assert.equal((await change(3)).code, 0); // another team member's copy
});

test('a preview of a group message names the members who asked for no messages', async () => {
  mock.on['GET /contacts/blacklist'] = list([{ contact_number: '0400 000 000', status: { blacklist: false, dnd: false, dnm: true } }]);
  const members = [{ type: 'contact', phone_number: '+61400000000' }, { type: 'contact', phone_number: '+61400000001' }];
  const found = [{ phone_number: '+61400000000', restricted: ['dnm'] }];
  const message = { body: 'Hi', justcall_number: '61700000000' };
  assert.deepEqual((await justcall('texts-groups-create', '--data', JSON.stringify({ ...message, group_name: 'G', members }))).json().current, { restricted_members: found });
  for (const json of [{ group_name: 'G', members }, { data: { group_name: 'G', members } }]) {
    mock.on['GET /texts/groups/12'] = { json };
    assert.deepEqual((await justcall('texts-groups-messages-send', '12', '--data', JSON.stringify(message))).json().current, { ...json, restricted_members: found });
  }
  for (const unknown of [undefined, [{ id: 1 }], [members[0], null], [{ number: '61400000000' }]]) {
    mock.on['GET /texts/groups/12'] = { json: { group_name: 'G', members: unknown } };
    assert.match((await justcall('texts-groups-messages-send', '12', '--data', JSON.stringify(message))).err, /did not give the number of everyone in this group/);
  }
});

test('a preview shows what would be lost', async () => {
  mock.on['GET /calls/5'] = { json: { data: { id: 5, call_info: { notes: 'the old note' } } } };
  const note = await justcall('call-update', '5', '--data', '{"notes":"new"}');
  assert.equal(note.json().current.data.call_info.notes, 'the old note');
  assert.match(note.err, /nothing was sent or changed/);

  mock.on['GET /contacts'] = list(people(2));
  assert.equal((await justcall('delete-contact', '--contact_number', '61400000000', '--across_team', 'true')).json().current.length, 2);
  assert.deepEqual(['contact_number', 'across_team'].map((q) => mock.requests.at(-1).query.get(q)), ['61400000000', 'true']);
  assert.equal((await justcall('update-contact', '--data', '{"id":5,"contact_number":"61400000009"}')).code, 0); // a new number for one contact
  await justcall('update-contact-status', '--data', '{"contact_number":"61400000000","across_team":true,"remove_from":["dnd"]}');
  assert.equal(mock.requests.at(-1).query.get('across_team'), 'true');

  mock.on['GET /contacts/5'] = { json: { data: { first_name: 'Emily' } } };
  assert.equal((await justcall('delete-contact', '--id', '5')).json().current.data.first_name, 'Emily');
  mock.on['GET /texts/groups/12'] = { json: { group_name: 'Rentals', members: ['1', '2', '3'].map((n) => ({ phone_number: `6140000000${n}` })) } };
  mock.on['GET /contacts/blacklist'] = list([]);
  assert.equal((await justcall('texts-groups-messages-send', '12', '--data', '{"body":"Hi","justcall_number":"61700000000"}')).json().current.members.length, 3);
  assert.equal((await justcall('texts-groups-members-remove', '12', '--data', '{"members":[{"type":"contact","phone_number":"61400000000"}]}')).json().current.group_name, 'Rentals');

  mock.on['GET /sales_dialer/contacts'] = list([{ id: 1, phone_number: '+61 400 000 000' }, { id: 2, phone_number: '61400000000' }, { id: 3, phone_number: '61400000003' }, { id: 4, phone_number: '1' }]);
  const gone = async (data) => (await justcall('sd-bulk-delete-contacts', '--data', JSON.stringify(data))).json().current.map((c) => c.id);
  assert.deepEqual(await gone({ contact_numbers: ['61400000000'] }), [1, 2]);
  assert.deepEqual(await gone({ contact_ids: [3] }), [3]);
  assert.deepEqual(await gone({ contact_ids: ['03'], contact_numbers: [] }), [3]);

  mock.on['GET /sales_dialer/campaigns/contacts'] = list(people(150));
  assert.deepEqual((await justcall('sales-dialer-remove-contact-from-campaign', '--campaign_id', '1', '--remove_all', 'true')).json().current, { contacts_that_would_go: 150 });
  assert.deepEqual(mock.writes(), []);
});

const WAV = Buffer.concat([Buffer.from('RIFF....WAVE'), Buffer.alloc(5000)]);
test('a recording is saved only when it is one, and only when it is whole', async () => {
  const fileHost = await startMock();
  try {
    fileHost.key = undefined; // refuses any request that carries the JustCall key
    const route = 'GET /calls/5/recording/download';
    const target = path.join(dir, 'call.wav');
    const download = () => justcall('call-recording-download', '5', '--out', target);
    const files = async () => (await readdir(dir)).filter((f) => f.startsWith('call'));

    mock.on[route] = { status: 302, headers: { location: `${fileHost.base}/v2.1/file` } };
    fileHost.on['GET /file'] = { bytes: WAV };
    assert.equal((await download()).json().file, target);
    assert.deepEqual(await readFile(target), WAV);
    await rm(target);

    mock.on[route] = { bytes: Buffer.from('<html>Sorry</html>') };
    assert.match((await download()).err, /not a recording/);
    mock.on[route] = (_, res) => { res.writeHead(200, { 'content-length': WAV.length }); res.write(WAV.subarray(0, 1000)); setTimeout(() => res.destroy(), 20); };
    assert.equal((await download()).code, 1);
    mock.on[route] = { status: 404, json: { message: 'no recording' } };
    assert.match((await download()).err, /HTTP 404: no recording/);
    assert.deepEqual(await files(), []);

    mock.on[route] = { bytes: WAV };
    assert.match((await justcall('call-recording-download', '5', '--out', path.join(dir, 'missing', 'x.wav'))).err, /^account: main\nerror: ENOENT/);
    assert.match((await justcall('call-recording-download', '5')).err, /--out <file> is required/);
  } finally {
    fileHost.stop();
  }
});

test('with several accounts, the user must choose', async () => {
  if (process.platform !== 'win32') assert.equal((await stat(accountsPath(env))).mode & 0o777, 0o600);
  await saveAccount('other', { api_key: 'k2', api_secret: 's2' }, env);
  assert.match((await justcall('users-list')).err, /Add --account with one of: main, other/);
  mock.key = 'k2:s2';
  assert.equal((await justcall('users-list', '--account', 'other')).code, 0);
  assert.match((await justcall('users-list', '--account', 'nobody')).err, /No account named "nobody"/);
  assert.equal((await justcall('accounts')).out, 'main\nother');
});

test('a damaged accounts file is not quoted in the error', async () => {
  await writeFile(accountsPath(env), '{"main":{"api_key":"key","api_secret":"livesecret"');
  const { err } = await justcall('users-list');
  assert.match(err, /accounts\.json is not valid JSON/);
  assert.doesNotMatch(err, /livesecret/);
});

test('environment variables are one more account', async () => {
  env.JUSTCALL_API_KEY = 'key';
  assert.match((await justcall('users-list', '--account', 'environment')).err, /needs both/);
  env.JUSTCALL_API_SECRET = 'secret';
  assert.match((await justcall('users-list')).err, /one of: main, environment/);
  assert.equal((await justcall('users-list', '--account', 'environment')).code, 0);
});

test('setup hides the secret, proves the key, and only runs in a terminal', async () => {
  mock.key = 'k3:s3';
  mock.on['GET /phone-numbers'] = { json: { data: [{ justcall_line_name: 'Sales', justcall_number: '61700000000' }] } };
  const setup = async (typed, tty = true) => {
    const stdin = Object.assign(new PassThrough(), { isTTY: tty, setRawMode() {} });
    const shown = []; const out = [];
    const stdout = { write: (chunk) => { shown.push(String(chunk)); return true; } };
    setTimeout(() => stdin.write(typed[0]), 10);
    setTimeout(() => stdin.write(typed[1]), 40);
    const code = await run(['setup', 'third'], { base: mock.base, env, out: (s) => out.push(s), err: (s) => out.push(s), stdin, stdout });
    return { code, shown: shown.join(''), out: out.join('\n') };
  };
  for (const first of ['k3\r', 'k3\rs3\r', 'k3\rs3']) { // a secret pasted with the key is dropped, then typed again
    const good = await setup([first, 's3\r']);
    assert.equal(good.code, 0, good.out);
    assert.match(good.out, /Sales \(61700000000\)/);
    assert.ok(!good.shown.includes('s3') && !good.out.includes('s3'));
  }
  assert.equal((await justcall('users-list', '--account', 'third')).code, 0);

  mock.key = 'changed';
  assert.equal((await setup(['k3\r', 'wrong\r'])).code, 1);
  assert.match((await setup(['k3\r', '\r'])).out, /Both the key and the secret are needed/);
  assert.match((await setup(['', ''], false)).out, /yourself in a terminal/);
  assert.match((await justcall('setup', 'environment')).err, /short name/);
});

test('help names every command, and the fields of one', async () => {
  const { out } = await justcall('help');
  for (const name of Object.keys(ENDPOINTS)) assert.ok(out.includes(`  ${name} `), name);
  assert.match((await justcall('help', 'texts-new')).out, /body\*  string(.|\n)*restrict_once  string, one of: Yes, No/);
  assert.match((await justcall('nonsense')).err, /Unknown command/);
});

const stopped = async (pattern, ...argv) => {
  const { code, err } = await justcall(...argv);
  assert.equal(code, 1, argv.join(' '));
  assert.match(err, pattern);
};

test('only the lookups are reads, so no change can run without --yes or go out twice', () => {
  for (const [name, { method }] of Object.entries(ENDPOINTS)) assert.equal(isRead(name), method === 'GET' || name === 'texts-checkreply', name);
});

const text = (over = {}) => JSON.stringify({ body: 'Hi', contact_number: '+61400000000', justcall_number: '+61700000000', ...over });

test('a field with more than one phone number, or none, is refused, because its restrictions would not show', async () => {
  for (const contact_number of ['+61400000000 ext 12', '+61400000000, +61400000001', '6.14E+10', '+614000000001234567']) await stopped(/at most 15, with nothing else/, 'texts-new', '--data', text({ contact_number }), '--yes');
  for (const field of ['body', 'justcall_number', 'contact_number']) await stopped(new RegExp(`${field} is required`), 'texts-new', '--data', text({ [field]: ' ' }), '--yes');
  const contact = { ...sample({ type: 'object', fields: ENDPOINTS['create-contact'].body }), other_numbers: [{ label: 'x', number: '' }] };
  await stopped(/at least 5 digits/, 'create-contact', '--data', JSON.stringify(contact), '--yes');
  for (const id of ['1e3', '0x10', ' ']) assert.equal((await justcall('delete-contact', '--id', id, '--yes')).code, 1);
  await stopped(/Usage/, 'sd-delete-contact', ' ', '--yes');
  assert.deepEqual(mock.requests, []);
});

test('a time that JustCall could read as "send now" is refused', async () => {
  for (const schedule_at of ['', 'tomorrow 9am', '2999-02-30 09:00:00', '2999-01-01', '2999-01-01 25:00:00', '2999-01-01T09:00:00', null]) assert.match((await justcall('texts-new', '--data', text({ schedule_at }), '--yes')).err, /schedule_at must be/, schedule_at);
  await stopped(/in the past/, 'texts-new', '--data', text({ schedule_at: '2020-01-01 00:00:00' }), '--yes');
  assert.deepEqual(mock.requests, []);
  mock.on['POST /texts/new'] = { json: { status: 'success' } };
  assert.equal((await justcall('texts-new', '--data', text({ schedule_at: '2999-12-31 09:00:00' }), '--yes')).code, 0);
});

test('a write is done only when the answer says so', async () => {
  for (const json of [{ status: false, message: 'Insufficient credits' }, { status: 500 }, { success: false }, { error: 'Invalid number' }, { errors: ['x'] }, { status: '' }, { status: 'queued' }]) {
    mock.on['POST /texts/new'] = { json };
    const sent = await justcall('texts-new', '--data', text(), '--yes');
    assert.equal(sent.code, 1, JSON.stringify(json));
  }
  mock.on['POST /texts/new'] = { status: 303, json: {} };
  assert.match((await justcall('texts-new', '--data', text(), '--yes')).err, /HTTP 303.*may or may not have happened/);
  for (const [name, json] of [['initiate-outbound-call', { status: 'success', data: { status: 'failed' } }], ['texts-new', { status: 'success', data: [{ id: 1 }, { id: 2, delivery_status: 'Not Delivered' }] }]]) {
    mock.on[`${ENDPOINTS[name].method} ${ENDPOINTS[name].route.replace('/v2.1', '')}`] = { json };
    const data = { ...sample({ type: 'object', fields: ENDPOINTS[name].body }), contact_number: '+61400000000' };
    assert.match((await justcall(name, '--data', JSON.stringify(data), '--yes')).err, /did not do all of this \(1 /, name);
  }
});

test('a --data file must be UTF-8, or the customer gets damaged letters', async () => {
  const file = path.join(dir, 'body.json');
  await writeFile(file, Buffer.from(text({ body: 'Caf\xe9' }), 'latin1'));
  await stopped(/not UTF-8/, 'texts-new', '--data', file, '--yes');
  await writeFile(file, String.fromCharCode(0xfeff) + text({ body: 'Café' }));
  mock.on['POST /texts/new'] = { json: { status: 'success' } };
  assert.equal((await justcall('texts-new', '--data', file, '--yes')).code, 0);
  assert.equal(mock.writes().at(-1).body.body, 'Café');
});

test('a recording never replaces a file, and an empty group is not a checked one', async () => {
  const file = path.join(dir, 'notes.txt');
  await writeFile(file, 'mine');
  await stopped(/exists already/, 'call-recording-download', '5', '--out', file);
  assert.equal(await readFile(file, 'utf8'), 'mine');
  mock.on['GET /texts/groups/12'] = { json: { members: [], total_members: 3 } };
  await stopped(/could not be checked/, 'texts-groups-messages-send', '12', '--data', JSON.stringify(sample({ type: 'object', fields: ENDPOINTS['texts-groups-messages-send'].body })));
});

test('nobody on a do-not-contact list is lost on the way', async () => {
  const dnm = { blacklist: false, dnd: false, dnm: true };
  mock.on['GET /contacts'] = list([]);
  mock.on['GET /contacts/blacklist'] = list([{ id: 0, contact_number: '61499999999', status: dnm }, { id: 0, contact_number: '61400000000', status: dnm }]);
  assert.deepEqual((await justcall('texts-new', '--data', text())).json().current.restricted, ['dnm']);
  mock.on['GET /contacts/blacklist'] = list([{ id: 1, contact_number: '61499999999', other_numbers: [{ phone_number: '61400000000' }], status: dnm }]);
  await stopped(/another number that cannot be read/, 'texts-new', '--data', text());
  // A saved field that holds more than one phone, or an extension, and a number that does.
  for (const [saved, to] of [['+61400000000 ext 12', '+61400000000'], ['0400 000 000 / 0498 765 432', '+61400000000'], ['0498 765 432 / 0400 000 000', '+61400000000'], ['+61498765432+61400000000', '+61498765432'],
    ['04000000000498765432', '+61400000000'], ['+61400000000 12', '+61400000000'], ['+61 (0)400 000 000 12', '+61400000000'], ['+61 0400 000 000-3', '+61400000000'], ['14155550123 101', '+14155550123'], ['+8613800138000', '+8613800138000 12'], ['491701234567', '+49 170 1234567-12'], ['+351 0212 345', '+351 212 345'], ['+216 71 234 567', '+216 071 234 567']]) {
    mock.on['GET /contacts/blacklist'] = list([{ id: 1, contact_number: saved, status: dnm }]);
    const answer = await justcall('texts-new', '--data', text({ contact_number: to }));
    assert.deepEqual(answer.json().current.restricted, ['dnm'], `${saved} ${to}`);
  }
  for (const [saved, to] of [['+8613800138000', '+8613800139999'], ['61498765432', '+61400000000']]) {
    mock.on['GET /contacts/blacklist'] = list([{ id: 1, contact_number: saved, status: dnm }]);
    assert.deepEqual((await justcall('texts-new', '--data', text({ contact_number: to }))).json().current.restricted, [], `${saved} ${to}`);
  }
  mock.on['GET /contacts/blacklist'] = list([{ id: 1, contact_number: '', status: dnm }]);
  assert.match((await justcall('texts-new', '--data', text())).err, /1 do-not-contact entries have no number that can be read/);
  mock.on['GET /contacts/blacklist'] = list([{ id: '0', contact_number: '', other_numbers: [{ number: '61499999999' }], status: dnm }, { id: '0', contact_number: '61400000000', status: dnm }]);
  const two = await justcall('texts-new', '--data', text());
  assert.deepEqual([two.json().current.restricted, /no number that can be read/.test(two.err)], [['dnm'], false]);
  mock.on['POST /contacts/bulk-add/blacklist'] = { json: { status: 'success', data: { added: { numbers: ['61400000000'] }, failed: { agent_ids: [3] } } } };
  await stopped(/did not do all of this \(1 /, 'bulk-add-contacts-to-blacklist', '--data', '{"add_to":["dnd"],"across_team":true,"contact_numbers":["61400000000"]}', '--yes');
});

test('a number of the wrong length for its country is refused, for your own line too', async () => {
  for (const contact_number of ['+61400000000-12', '+61 400 000 000 (12)', '+61400000000 1', '+1 415-555-0123 101', '+61400000000 +614', '+6140000000']) await stopped(/has 11/, 'texts-new', '--data', text({ contact_number }));
  const wrong = JSON.stringify({ members: [{ phone_number: '+6140000000', type: 'contact' }] });
  mock.on['GET /texts/groups/3'] = { json: { group_name: 'G', members: [{ phone_number: '+6140000000' }] } };
  assert.equal((await justcall('texts-groups-members-remove', '3', '--data', wrong)).code, 0); // it can still be taken out
  await stopped(/has 11/, 'texts-groups-members-add', '3', '--data', wrong);
  for (const justcall_number of ['my line', '12']) await stopped(/every phone number/, 'texts-new', '--data', text({ justcall_number }), '--yes');
  for (const contact_number of ['+61 0400 000 000', '+61 1300 123 456', '+1 (415) 555-0123', '0400 000 000']) assert.equal((await justcall('texts-new', '--data', text({ contact_number }), '--yes')).code, 0, contact_number);
});

test('a scheduled time that may be in the past already gives a warning', async () => {
  const at = (hours) => new Date(Date.now() + hours * 3600_000).toISOString().slice(0, 19).replace('T', ' ');
  for (const [hours, why] of [[-11, /at once/], [13, /at once/], [15, /^((?!at once).)*$/s]]) assert.match((await justcall('texts-new', '--data', text({ schedule_at: at(hours) }))).err, why, String(hours));
  await stopped(/in the past/, 'texts-new', '--data', text({ schedule_at: at(-13) }), '--yes');
  await stopped(/must be written like/, 'texts-new', '--data', text({ schedule_at: `${at(50)} UTC` }), '--yes');
});

test('an answer that names an error in any form is not a success', async () => {
  for (const json of [{ status: 'success', errors: { contact_number: ['invalid'] } }, { success: 'false' }]) {
    mock.on['POST /texts/new'] = { json };
    await stopped(/not a clear success/, 'texts-new', '--data', text(), '--yes');
  }
  mock.on['POST /texts/new'] = { json: { status: 200, data: [{ id: 1 }] } };
  assert.equal((await justcall('texts-new', '--data', text(), '--yes')).code, 0);
});

test('a number with its country code is a number', async () => {
  for (const number of ['+61400000000', '61400000000']) assert.equal((await justcall('call-list', '--contact_number', number, '--per_page', '5')).code, 0);
});

test('a do-not-call change for one copy says that the others stay', async () => {
  mock.on['GET /contacts'] = list([]);
  const change = (more) => justcall('update-contact-status', '--data', JSON.stringify({ contact_number: '61400000000', add_to: ['dnd'], ...more }));
  assert.match((await change()).err, /only the copies of the person who owns the key/);
  assert.doesNotMatch((await change({ across_team: true })).err, /only the copies/);
  assert.match((await justcall('bulk-add-contacts-to-blacklist', '--data', '{"add_to":["dnd"],"contact_numbers":["61400000000"]}')).err, /only the copies/);
});
