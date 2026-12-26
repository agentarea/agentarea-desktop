/**
 * Bundles: ready-made agent teams (agents, their skills, apps, schedules and
 * limits). The list is the published catalog, readable without signing in; a
 * bundle is installed by the platform from its spec.
 */
import { apiRequest, connectorSignedIn, inWorkspace } from './api';
import { bundleRules, type BundleRules } from './bundleRules';
import { POPULAR } from './publicCatalog';

export interface SetupField {
  key: string;
  label: string;
  /** `secret` is typed hidden */
  type: string;
  required: boolean;
  help: string;
  initial: string;
}

export interface Bundle {
  /** its id in the catalog */
  name: string;
  title: string;
  description: string;
  agents: { name: string; apps: string[] }[];
  skills: string[];
  apps: { name: string; icons: string[] }[];
  schedules: string[];
  channels: string[];
  rules: BundleRules;
  /** asked from the user; the model is chosen for them */
  setup: SetupField[];
  /** as published: what the platform is sent */
  spec: Record<string, any>;
}

const BUNDLES_URL = 'https://agentarea-mcp-registry.s3.amazonaws.com/registry/system/bundles.json';

const ASSETS = 'https://agentarea-mcp-registry.s3.amazonaws.com/registry/system/assets/mcp-icons/';
/** Logos of the apps bundles use that aren't among the popular ones. */
const ICONS: Record<string, string> = {
  Gmail: 'https://www.google.com/s2/favicons?domain=mail.google.com&sz=128',
  HubSpot: `${ASSETS}hubspot.png`,
  Semrush: `${ASSETS}semrush.png`,
  'WordPress.com': `${ASSETS}wordpress-com.png`,
  Klaviyo: `${ASSETS}klaviyo.png`,
};
const iconOf = (name: string) => POPULAR.find((c) => c.name === name)?.icon ?? ICONS[name];

const DAYS: Record<string, string> = { '*': 'Every day', '1-5': 'Weekdays', '0': 'Sundays', '1': 'Mondays', '2': 'Tuesdays', '3': 'Wednesdays', '4': 'Thursdays', '5': 'Fridays', '6': 'Saturdays' };

/** When a schedule runs, for the cron forms bundles use. */
function whenOf(cron: unknown, timezone: unknown): string {
  const [minute, hour, day, month, weekday] = String(cron ?? '').split(/\s+/);
  if (!/^\d+$/.test(minute ?? '') || !/^\d+$/.test(hour ?? '') || day !== '*' || month !== '*' || !DAYS[weekday]) return 'On a schedule';
  return `${DAYS[weekday]} at ${hour.padStart(2, '0')}:${minute.padStart(2, '0')} ${timezone ?? 'UTC'}`;
}

const listOf = (v: unknown): any[] => (Array.isArray(v) ? v : []);

function toBundle(b: any): Bundle {
  const mcps = [...listOf(b.mcps), ...listOf(b.connections)];
  const appName = new Map(mcps.map((m) => [m.key, String(m.name ?? m.key)]));
  return {
    name: String(b.name),
    title: String(b.display_name ?? b.name),
    description: String(b.description ?? ''),
    agents: listOf(b.agents).map((a) => ({
      name: String(a.name ?? a.key),
      apps: [...listOf(a.mcps), ...listOf(a.connections)].flatMap((k) => appName.get(k) ?? []),
    })),
    skills: listOf(b.skills).map((s) => String(s.name ?? s.key)),
    apps: mcps.map((m) => {
      const name = String(m.name ?? m.key);
      const icon = iconOf(name);
      return { name, icons: icon ? [icon] : [] };
    }),
    schedules: listOf(b.automations).map((a) => (a.prompt ? `${whenOf(a.cron, a.timezone)}: ${a.prompt}` : whenOf(a.cron, a.timezone))),
    channels: listOf(b.channels).map((c) => {
      const type = String(c.type ?? '');
      return `${c.name ?? c.key}${type ? `, ${type[0].toUpperCase()}${type.slice(1)}` : ''}`;
    }),
    rules: bundleRules(listOf(b.policies), listOf(b.agents).map((a) => ({ key: String(a.key ?? a.name), name: String(a.name ?? a.key) }))),
    setup: listOf(b.setup)
      .filter((f) => f.key !== 'model')
      .map((f) => ({
        key: String(f.key),
        label: String(f.label ?? f.key),
        type: String(f.type ?? 'string'),
        required: !!f.required,
        help: String(f.help ?? ''),
        initial: f.default == null ? '' : String(f.default),
      })),
    spec: b,
  };
}

let all: Promise<Bundle[]> | null = null;

/** Every published bundle; whole companies first. */
export function listBundles(): Promise<Bundle[]> {
  all ??= (async () => {
    const { fetch } = await import('@tauri-apps/plugin-http');
    const res = await fetch(BUNDLES_URL);
    if (!res.ok) throw new Error(`The bundles failed to load (${res.status})`);
    const { bundles } = (await res.json()) as { bundles?: any[] };
    const company = (b: Bundle) => b.spec.metadata?.category === 'organizations';
    const list = listOf(bundles).map(toBundle);
    return [...list.filter(company), ...list.filter((b) => !company(b))];
  })();
  // A failed load isn't kept.
  all.catch(() => (all = null));
  return all;
}

export function matchesBundle(b: Bundle, query: string): boolean {
  const q = query.trim().toLowerCase();
  return [b.title, b.description, ...b.apps.map((a) => a.name)].some((s) => s.toLowerCase().includes(q));
}

// ── Installing ───────────────────────────────────────────────────────────────

/** Why it can't be installed from here; the web app may still do it. */
export class BundleBlocked extends Error {}

export interface Installed {
  agents: { id: string; name: string }[];
  /** apps that nobody has signed in to yet */
  signIn: { id: string; name: string }[];
  /** schedules and channels that arrived switched off */
  off: number;
}

async function post(path: string, body: unknown): Promise<{ status: number; body: any }> {
  const res = await apiRequest(path, { method: 'POST', body: JSON.stringify(body) });
  const got = await res.json().catch(() => ({}));
  return { status: res.status, body: got };
}

/** The API's own words for what went wrong. */
function problem(got: { status: number; body: any }): string {
  const issues = listOf(got.body?.issues).flatMap((i) => (typeof i?.message === 'string' ? [i.message] : []));
  const fields = listOf(got.body?.errors).flatMap((e) => (typeof e?.msg === 'string' ? [e.msg] : []));
  const said = issues.length ? issues : fields.length ? fields : typeof got.body?.detail === 'string' ? [got.body.detail] : [];
  return said.join('\n') || `The server refused it (${got.status})`;
}

async function analyze(slug: string, body: unknown): Promise<any> {
  const got = await post(`${inWorkspace(slug)}/bundles/analyze`, body);
  if (got.status === 404) throw new BundleBlocked('This server can’t install bundles from here.');
  if (got.status >= 400) throw new BundleBlocked(problem(got));
  return got.body;
}

const nameTaken = (plan: any) => listOf(plan.issues).some((i) => i.code === 'bundle_exists');
const ALREADY = 'This workspace already has this bundle. Update it in AgentArea.';

/** Whether the workspace already has it, known before the user fills anything in. */
export async function alreadyInstalled(slug: string, bundle: Bundle): Promise<boolean> {
  return nameTaken(await analyze(slug, { bundle: bundle.spec }));
}

/** The platform model tagged as the default: what the web app starts a new agent on too. */
async function defaultModel(slug: string): Promise<string | null> {
  const res = await apiRequest(`${inWorkspace(slug)}/model-instances/`);
  if (!res.ok) throw new Error(`The models failed to load (${res.status})`);
  const raw = await res.json();
  const models = listOf(Array.isArray(raw) ? raw : raw.items).filter(
    (m) => m.is_active && m.managed_by === 'platform' && listOf(m.tags).includes('default'),
  );
  models.sort((a, b) => String(a.model_name ?? '').localeCompare(String(b.model_name ?? '')) || String(a.id).localeCompare(String(b.id)));
  return models[0] ? String(models[0].id) : null;
}

/** Install it into the workspace, every agent on the default model. */
export async function installBundle(slug: string, bundle: Bundle, values: Record<string, string>): Promise<Installed> {
  const setup_values: Record<string, unknown> = {};
  for (const f of bundle.setup) {
    const v = values[f.key]?.trim();
    if (!v) continue;
    const number = f.type === 'number' || f.type === 'integer';
    if (number && !(f.type === 'integer' ? Number.isInteger(Number(v)) : Number.isFinite(Number(v))))
      throw new Error(`${f.label}: enter a ${f.type === 'integer' ? 'whole number' : 'number'}`);
    setup_values[f.key] = number ? Number(v) : f.type === 'boolean' ? /^(true|yes|1)$/i.test(v) : v;
  }
  const model = await defaultModel(slug);
  if (!model) throw new BundleBlocked('This workspace has no default model, so the agents need one picked for them.');
  if (listOf(bundle.spec.setup).some((f) => f.key === 'model')) setup_values.model = model;
  const read = await analyze(slug, { bundle: bundle.spec, setup_values });
  const draft = { bundle: { ...read.bundle, agents: listOf(read.bundle.agents).map((a) => ({ ...a, model })) }, setup_values };

  for (let attempt = 0; ; attempt++) {
    const plan = await analyze(slug, draft);
    if (nameTaken(plan)) throw new BundleBlocked(ALREADY);
    if (!plan.installable || !plan.plan_digest) {
      const why = listOf(plan.issues).flatMap((i) => (i.severity === 'block' ? [String(i.message)] : []));
      throw new BundleBlocked(why.join('\n') || 'AgentArea can’t install it as it is.');
    }
    const got = await post(`${inWorkspace(slug)}/bundles/install`, {
      ...draft,
      plan_digest: plan.plan_digest,
      install_id: plan.install?.id ?? null,
    });
    // The workspace changed between the plan and the install: plan once more.
    if (got.status === 409 && attempt === 0 && JSON.stringify(got.body).includes('bundle_plan_changed')) continue;
    if (got.status >= 400) throw new BundleBlocked(problem(got));
    return summary(slug, draft.bundle, listOf(got.body.entities));
  }
}

async function summary(slug: string, bundle: any, entities: any[]): Promise<Installed> {
  const made = entities.filter((e) => e.id && e.action !== 'skipped' && e.action !== 'orphaned');
  const remote = new Set(
    listOf(bundle.connections).flatMap((c) => (c.kind === 'mcp' && c.json_spec?.type === 'url' ? [c.key] : [])),
  );
  const signIn = await Promise.all(
    made
      .filter((e) => e.kind === 'mcp' && remote.has(e.key))
      // Can't tell: better a needless link than an app that silently doesn't work.
      .map(async (e) => ((await connectorSignedIn(slug, String(e.id)).catch(() => false)) ? [] : [{ id: String(e.id), name: String(e.name) }])),
  );
  return {
    agents: made.filter((e) => e.kind === 'agent').map((e) => ({ id: String(e.id), name: String(e.name) })),
    signIn: signIn.flat(),
    off: [...listOf(bundle.automations), ...listOf(bundle.channels)].filter((x) => !x.enabled).length,
  };
}

/** Its page in the web app's catalog; the whole catalog when the server doesn't list it. */
export async function bundlePage(slug: string, bundle: Bundle): Promise<string> {
  const q = new URLSearchParams({ registry_type: 'bundles', limit: '20', q: bundle.title });
  const place = `/w/${encodeURIComponent(slug)}/explore`;
  const res = await apiRequest(`${inWorkspace(slug)}/registries/catalog/browse?${q}`).catch(() => null);
  const items = res?.ok ? listOf((await res.json()).items) : [];
  const item = items.find((x) => x.spec?.name === bundle.name || x.name === bundle.title);
  return item ? `${place}?item=${encodeURIComponent(String(item.id))}` : place;
}
