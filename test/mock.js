import { createServer } from 'node:http';

// A stand-in for the JustCall API, built from the published docs. `on` holds one answer or function
// for each "METHOD /route", and `next` holds answers that are used up first, for failures.
export async function startMock() {
  const mock = { requests: [], on: {}, next: [], key: 'key:secret' };

  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, 'http://mock');
    const route = url.pathname.replace('/v2.1', '');
    const request = { method: req.method, route, query: url.searchParams, headers: req.headers, body: raw ? JSON.parse(raw) : undefined };
    mock.requests.push(request);
    const send = ({ status = 200, headers = {}, json, bytes }) => {
      res.writeHead(status, { 'content-type': json ? 'application/json' : 'application/octet-stream', ...headers });
      res.end(json ? JSON.stringify(json) : bytes);
    };

    const planned = mock.next.shift();
    if (planned === 'drop') return req.socket.destroy();
    if (planned) return send(planned);
    if (req.headers.authorization !== mock.key) return send({ status: 401, json: { status: 'error', message: `bad credentials ${req.headers.authorization}` } });
    const answer = mock.on[`${req.method} ${route}`] ?? { json: { status: 'success' } };
    const result = typeof answer === 'function' ? await answer(request, res) : answer;
    if (result) send(result);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  mock.base = `http://127.0.0.1:${server.address().port}`;
  mock.stop = () => { server.closeAllConnections(); server.close(); };
  mock.writes = () => mock.requests.filter((r) => r.method !== 'GET');
  return mock;
}

// Contacts that can be changed. JustCall refuses a number that the same team member already holds, as written.
export const contactBook = (mock, contacts) => {
  mock.on['PUT /contacts'] = ({ body }) => {
    const contact = contacts.find((c) => c.id === body.id);
    const taken = contacts.some((c) => c !== contact && c.agent_id === contact.agent_id && c.contact_number === body.contact_number);
    if (taken) return { status: 400, json: { status: 'error', message: `A contact with the contact number ${body.contact_number} already exists for the agent with agent_id ${contact.agent_id}` } };
    Object.assign(contact, body);
    return { json: { status: 'success', data: [contact] } };
  };
};

// A list that pages the way JustCall's do. `start` is the number of its first page. Page 0 of a list
// that starts at 1 answers with page 1.
export const list = (records, { start = 0, ...extra } = {}) => ({ query }) => {
  const size = Number(query.get('per_page') ?? 20);
  const page = Math.max(0, Number(query.get('page') ?? start) - start);
  return { json: { status: 'success', data: records.slice(page * size, (page + 1) * size), ...extra } };
};
