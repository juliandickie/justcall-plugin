// Rebuilds lib/endpoints.json from JustCall's published API definitions.
// Run `npm run update-endpoints`, then read the diff to see what JustCall changed.
// Pass a folder of downloaded .md pages to work offline.
import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const SITE = 'https://developer.justcall.io';
const folder = process.argv[2];

// Pages under /reference/ that describe no endpoint.
const NOT_ENDPOINTS = new Set(['authentication', 'contacts']);

const OWN_FLAGS = ['account', 'all', 'data', 'out', 'yes'];

// List limits that JustCall states only in its text.
const MAX_ITEMS = {
  bulk_import_contacts_v21: { contacts: 250 },
  bulk_add_contacts_to_blacklist_v21: { contact_numbers: 100 },
  sd_bulk_add_dnca_v21: { contact_numbers: 100, contact_ids: 100 },
  sd_bulk_delete_contacts_v21: { contact_numbers: 100, contact_ids: 100 },
  special_dates_create_v21: { time_slots: 100 },
  special_dates_update_v21: { time_slots: 100 },
};

async function get(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return res.text();
}

const slugs = folder
  ? (await readdir(folder)).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -3))
  : [...(await get(`${SITE}/sitemap.xml`)).matchAll(/\/reference\/([\w-]+)</g)].map((m) => m[1]);
const page = (slug) => (folder ? readFile(path.join(folder, `${slug}.md`), 'utf8') : get(`${SITE}/reference/${slug}.md`));

function specIn(markdown) {
  for (const [, block] of markdown.matchAll(/```json\n(.*?)\n```/gs)) {
    try {
      const json = JSON.parse(block);
      if (json.openapi) return json;
    } catch { /* an example, not the definition */ }
  }
}

function field(schema, spec, seen = []) {
  if (schema.$ref) {
    if (seen.includes(schema.$ref)) throw new Error(`circular ${schema.$ref}`);
    const target = schema.$ref.split('/').slice(1).reduce((node, key) => node[key], spec);
    return field(target, spec, [...seen, schema.$ref]);
  }
  if (schema.allOf || schema.oneOf || schema.anyOf) throw new Error('this definition uses a combined schema, which the generator does not read yet');
  const type = schema.type === 'integer' ? 'number' : schema.type;
  if (!['string', 'number', 'boolean', 'array', 'object'].includes(type)) throw new Error(`this definition has a field of type ${type}, which lib/cli.mjs cannot check yet`);
  const out = { type };
  if (schema.enum) out.enum = schema.enum;
  if (schema.maxItems) out.maxItems = schema.maxItems;
  if (schema.items) out.items = field(schema.items, spec, seen);
  if (schema.properties) {
    out.fields = Object.fromEntries(Object.entries(schema.properties).map(([name, child]) => [name, {
      ...field(child, spec, seen), ...(schema.required?.includes?.(name) && { required: true }),
    }]));
  }
  return out;
}

const endpoints = {};
for (const slug of Object.keys(MAX_ITEMS)) if (!slugs.includes(slug)) throw new Error(`${slug} is gone, so check MAX_ITEMS`);
for (const slug of slugs.sort()) {
  if (NOT_ENDPOINTS.has(slug)) continue;
  const markdown = await page(slug);
  const spec = specIn(markdown);
  if (!spec) throw new Error(`${slug} has no API definition`);
  const [[route, methods]] = Object.entries(spec.paths);
  const [[method, op]] = Object.entries(methods);
  const query = {};
  for (const p of (op.parameters ?? []).filter((q) => q.in === 'query')) {
    if (OWN_FLAGS.includes(p.name)) throw new Error(`${slug} has a field called ${p.name}, which is one of the command's own flags`);
    query[p.name] = { ...field(p.schema, spec), ...(p.required && { required: true }) };
    const max = p.schema.maximum ?? /maximum value is (\d+)/.exec(p.description)?.[1];
    if (p.name === 'per_page' && max) query[p.name].max = Number(max);
  }
  const schema = op.requestBody?.content?.['application/json']?.schema;
  const body = schema && field(schema, spec).fields;
  for (const [name, maxItems] of Object.entries(MAX_ITEMS[slug] ?? {})) {
    if (body?.[name]?.type !== 'array') throw new Error(`${slug} has no list called ${name}, so check MAX_ITEMS`);
    body[name].maxItems = maxItems;
  }
  endpoints[slug.replace(/_v21$/, '').replaceAll('_', '-')] = {
    title: /^# (.+)$/m.exec(markdown)[1], doc: slug, method: method.toUpperCase(), route, ...(Object.keys(query).length && { query }), ...(body && { body }),
  };
}
const lines = Object.entries(endpoints).map(([name, e]) => `${JSON.stringify(name)}: ${JSON.stringify(e)}`);
await writeFile(new URL('../lib/endpoints.json', import.meta.url), `{\n${lines.join(',\n')}\n}\n`);
console.error(`${lines.length} endpoints written`);
