/**
 * Every AgentArea route the app calls must exist on the live API: a release
 * keeps running after the platform retires a route, and then breaks at sign-in.
 *
 *   node scripts/check-api-routes.mjs [api base]...
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const servers = process.argv.slice(2);
if (!servers.length) servers.push('https://api.agentarea.ai', 'https://api.agentarea.ru');

/** Paths in string literals, `${…}` as `{}`; comments are not calls. */
function routesIn(file) {
  const source = readFileSync(file, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    // `${inWorkspace(slug)}/x` is a workspace route, as is a plain `/v1/x` (see `scoped` in api.ts).
    .replace(/\$\{(?:inWorkspace|placeOf)\(\w+\)\}/g, '/v1')
    .replace(/\$\{(?:[^{}]|\{[^{}]*\})*\}/g, '{}');
  return [...source.matchAll(/['"`](?:\{\})?(\/v1\/[^'"`?\s]*)/g)].map((m) => m[1]);
}

function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [join(dir, e.name)] : [],
  );
}

// Billing ships with the enterprise build, outside the public spec; the app expects its 404.
// Events over all workspaces: a server without them is asked workspace by workspace (`getMine` in api.ts).
const OPTIONAL = [/^\/v1\/billing\//, /^\/v1\/me\/(?:events|alerts)$/];

const shape = (path) => path.replace(/\{[^}]*\}/g, '{}').replace(/\/$/, '');

const used = new Map();
for (const file of files('src'))
  for (const route of routesIn(file)) {
    // Prefixes used for matching (`/v1/`) and bases joined later are not whole routes.
    // A key made of a place and an id (`${placeOf(item)}/${id}:${status}`) is no route.
    if (route.includes(':')) continue;
    if (route === '/v1/' || route === '/v1/workspaces/' || route.endsWith('{}{}')) continue;
    if (OPTIONAL.some((o) => o.test(route))) continue;
    used.set(shape(route), file);
  }
if (used.size < 15) throw new Error(`found only ${used.size} routes in src: the scan is broken`);

let missing = 0;
for (const server of servers) {
  const res = await fetch(`${server}/openapi.json`);
  if (!res.ok) throw new Error(`${server}/openapi.json: ${res.status}`);
  const paths = Object.keys((await res.json()).paths).map(shape);
  const known = [...paths, ...paths.map((p) => p.replace('/v1/workspaces/{}/', '/v1/'))].map((p) => p.split('/'));
  // The app's `{}` may stand for a fixed segment (`clients/${id}/${member}`); a base like
  // `/v1/agents/{}/tasks` is extended at the call.
  const exists = (route) => {
    const want = route.split('/');
    return known.some((p) => want.every((part, i) => p[i] !== undefined && (part === p[i] || part === '{}')));
  };
  for (const [route, file] of used) {
    if (exists(route)) continue;
    console.error(`${server}: no ${route} (${file})`);
    missing++;
  }
}
console.log(`${used.size} routes checked on ${servers.length} server(s), ${missing} missing`);
process.exitCode = missing ? 1 : 0;
