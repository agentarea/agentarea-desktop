/**
 * What a bundle's agents have to ask for, may use up, or may never do: read from
 * the fields of its policies. Where a field isn't known here the bundle's own
 * sentence stands for it, so no policy is left out and none is guessed.
 */
import { toolName, visible } from './toolCalls';

export interface RuleItem {
  text: string;
  /** the bundle's own words */
  full: string;
}
export interface RuleRow {
  /** names of agents, or everyone (`all`); both missing: the sentence says it */
  agents: string[];
  all: string | null;
  items: RuleItem[];
}
export interface BundleRules {
  asks: RuleRow[];
  caps: RuleRow[];
  never: RuleRow[];
  /** of an effect this app has no words for */
  others: RuleItem[];
}

const PERIODS: Record<string, string> = { __proto__: null as never, run: 'run', month: 'month' };
const STEPS: Record<string, [one: string, many: string, per: string]> = {
  __proto__: null as never,
  max_tool_calls_total: ['tool call', 'tool calls', 'run'],
  max_tool_calls_per_turn: ['tool call', 'tool calls', 'turn'],
  max_model_turns: ['turn', 'turns', 'run'],
  max_tokens: ['token', 'tokens', 'run'],
  max_tokens_per_call: ['token', 'tokens', 'model call'],
};
const count = new Intl.NumberFormat('en-US');

function money(amount: number, currency: string): string | null {
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency, currencyDisplay: 'narrowSymbol', minimumFractionDigits: amount % 1 ? 2 : 0 }).format(amount);
  } catch {
    return null;
  }
}

/** "$5 per run", "200 tool calls per run"; null when a field says more than that. */
function capOf(p: any): string | null {
  const params: Record<string, unknown> = p.params ?? {};
  if (p.target === 'spend') {
    const { amount_usd, period = 'month', ...more } = params;
    const amount = typeof amount_usd === 'number' || (typeof amount_usd === 'string' && amount_usd.trim()) ? Number(amount_usd) : NaN;
    if (!Number.isFinite(amount) || !(String(period) in PERIODS) || Object.keys(more).length) return null;
    // Without its currency the amount is in the workspace's, unless the sentence says dollars as well.
    const dollars = [...String(p.message ?? '').matchAll(/\$([\d,]+(?:\.\d+)?)/g)].map(([, n]) => Number(n.replace(/,/g, '')));
    const currency = p.billing_currency ?? (dollars.includes(amount) ? 'USD' : null);
    const said = currency && money(amount, String(currency));
    return said ? `${said} per ${PERIODS[String(period)]}` : null;
  }
  if (p.target !== 'execution' && p.target !== 'tokens') return null;
  const all = Object.entries(params).map(([k, v]) => {
    const step = STEPS[k] as (typeof STEPS)[string] | undefined;
    return step && typeof v === 'number' && Number.isInteger(v) ? `${count.format(v)} ${step[v === 1 ? 0 : 1]} per ${step[2]}` : null;
  });
  return all.length && all.every(Boolean) ? all.join(', ') : null;
}

/** AgentArea's own tools that read better in a rule than their names do. */
const OWN: Record<string, string> = { __proto__: null as never, workspace_files_delete: 'Delete workspace files', save_org_files: 'Save to the shared files', fetch: 'Fetch web pages' };
/** The one tool a rule is about: "tool:delete_document", also of any app ("tool:*save_org_files"). Not "tool:*send*": that is many. */
function toolOf(p: any): string | null {
  const name = /^tool:(?:\*(?=[\w.-]*[_-]))?([\w.-]+)$/.exec(String(p.target ?? ''))?.[1];
  return name ? (OWN[name] ?? toolName(name).action) : null;
}

const sentence = (p: any) => visible(String(p.message ?? '').trim()) || visible(`${p.effect ?? 'rule'}: ${p.target ?? 'everything'}`);
/** Who approves is decided by the platform, not by the sentence: "Every letter waits for the chief engineer." → "Every letter". */
const asked = (text: string) => text.replace(/\s+waits for [^.;]+\.?$/i, '').replace(/\s*—\s*только с подтверждением[^.;]*\.?$/i, '').replace(/([^.])\.$/, '$1');

export function bundleRules(policies: any[], agents: { key: string; name: string }[]): BundleRules {
  const names = new Map(agents.map((a) => [a.key, a.name]));
  const out: BundleRules = { asks: [], caps: [], never: [], others: [] };
  for (const p of policies) {
    const full = sentence(p);
    const group = p.effect === 'approval' ? out.asks : p.effect === 'cap' ? out.caps : p.effect === 'deny' ? out.never : null;
    const off = p.enabled === false ? ' (off until it is turned on)' : '';
    if (!group) {
      out.others.push({ text: full + off, full });
      continue;
    }
    const subjects: unknown[] = Array.isArray(p.subject) ? p.subject : [p.subject ?? 'workspace'];
    const [one] = subjects;
    const all = subjects.length > 1 ? null : one === 'workspace' ? (group === out.caps ? 'Whole workspace' : 'Any agent') : one === '*' ? 'Each agent' : null;
    const who = all ? [] : subjects.map((s) => names.get(String(s)));
    const known = who.every((n) => n !== undefined);
    const what = p.condition || !known ? null : group === out.caps ? capOf(p) : (toolOf(p) ?? (group === out.asks ? asked(full) : null));
    const approvers: unknown[] = p.approvers ?? p.params?.approvers ?? [];
    group.push({
      agents: known ? (who as string[]) : [],
      all,
      items: [{ text: (what ?? full) + off, full: approvers.length ? `${full} Decided by ${approvers.map((a) => visible(String(a))).join(', ')}.` : full }],
    });
  }
  return { asks: byAgents(byItem(out.asks)), caps: byAgents(out.caps), never: byAgents(out.never), others: out.others };
}

/** The same rule for several agents is one. */
function byItem(rows: RuleRow[]): RuleRow[] {
  const by = new Map<string, RuleRow>();
  for (const r of rows) {
    const key = JSON.stringify([r.all, r.agents.length > 0, r.items]);
    const same = by.get(key);
    if (same) same.agents = [...new Set([...same.agents, ...r.agents])];
    else by.set(key, { ...r });
  }
  return [...by.values()];
}
/** All rules of the same agents under them. */
function byAgents(rows: RuleRow[]): RuleRow[] {
  const by = new Map<string, RuleRow>();
  for (const r of rows) {
    const key = JSON.stringify([r.all, r.agents]);
    const same = by.get(key);
    if (same) same.items = [...same.items, ...r.items];
    else by.set(key, { ...r });
  }
  return [...by.values()];
}
