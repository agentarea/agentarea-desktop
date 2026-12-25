/**
 * Models and reasoning ("thinking") levels a local thread can run with, as
 * Claude Code and Codex list them. The last lists are kept, for each account of
 * this app, so that names are there at once at the next start.
 */
import { create } from 'zustand';
import type { Session } from '@/data';
import { accountKey, onAccountChange, sameAccount } from './account';
import type { LocalRunner } from './local';

export interface ModelOption {
  /** for the CLI; null: it is left to the CLI's default */
  id: string | null;
  name: string;
  /** beside the name, where that alone doesn't tell it from another */
  note?: string;
  about?: string;
  /** the full id an alias or the default stands for now */
  resolved?: string;
  /** thinking levels; none: it has no choice of them */
  efforts: string[];
  defaultEffort?: string;
  /** an older one, shown apart */
  more?: boolean;
}

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/** For a Claude Code too old to tell, whose aliases may stand for any version. */
const OLD_CLAUDE: ModelOption[] = [
  { id: null, name: 'Default', efforts: EFFORTS },
  { id: 'opus', name: 'Opus', efforts: EFFORTS },
  { id: 'sonnet', name: 'Sonnet', efforts: EFFORTS },
  { id: 'haiku', name: 'Haiku', efforts: EFFORTS },
  { id: 'claude-fable-5-2', name: 'Fable 5.2', efforts: EFFORTS },
];
const NO_CODEX: ModelOption[] = [{ id: null, name: 'Default', efforts: [] }];

type Lists = Record<LocalRunner, ModelOption[]>;
const key = () => `aa.models:${accountKey()}`;
/** Not a stand-in for a CLI that didn't tell. */
const told = (l: ModelOption[]) => l !== OLD_CLAUDE && l !== NO_CODEX;

function kept(): Lists {
  try {
    // From before each account had its own.
    localStorage.removeItem('aa.models');
    const v = JSON.parse(localStorage.getItem(key()) ?? '{}');
    const usable = (l: any) => Array.isArray(l) && l[0]?.id === null && l.every((m: any) => typeof m?.name === 'string' && Array.isArray(m.efforts));
    return { claude: usable(v.claude) ? v.claude : OLD_CLAUDE, codex: usable(v.codex) ? v.codex : NO_CODEX };
  } catch {
    return { claude: OLD_CLAUDE, codex: NO_CODEX };
  }
}

export const useModels = create<Lists>(() => kept());

interface FromClaude { value: string; name: string; about: string | null; resolved: string | null; efforts: string[]; more: boolean }
interface FromCodex { slug: string; name: string; default?: boolean; default_effort: string | null; efforts: string[] }

/** Two models by one name say in it what differs. */
const toldApart = (list: ModelOption[]) =>
  list.map((m) => {
    const id = m.resolved ?? m.id;
    if (!id || !list.some((o) => o.name === m.name && (o.resolved ?? o.id ?? id) !== id)) return m;
    const long = (o: ModelOption) => !!(o.resolved ?? o.id)?.endsWith('[1m]');
    const byLength = list.every((o) => o.name !== m.name || (o.resolved ?? o.id) === id || long(o) !== long(m));
    return byLength ? (long(m) ? { ...m, name: `${m.name} (1M)` } : m) : { ...m, name: `${m.name} (${id})` };
  });

function claudeList(from: FromClaude[]): ModelOption[] {
  const rest = from
    .filter((m) => m.value !== 'default')
    .map((m): ModelOption => ({ id: m.value, name: m.name, about: m.about ?? undefined, resolved: m.resolved ?? undefined, efforts: m.efforts, more: m.more }));
  const usual = from.find((m) => m.value === 'default');
  const same = usual?.resolved ? rest.find((m) => m.resolved === usual.resolved) : undefined;
  const name = same?.name ?? (usual?.resolved ? modelName(usual.resolved) : null);
  return toldApart([{ id: null, name: name ?? 'Default', note: name ? 'Default' : undefined, about: same?.about, resolved: usual?.resolved ?? undefined, efforts: usual?.efforts ?? [] }, ...rest]);
}

function codexList(from: FromCodex[]): ModelOption[] {
  const rest = from.map((m): ModelOption => ({ id: m.slug, name: m.name, resolved: m.slug, efforts: m.efforts, defaultEffort: m.default_effort ?? undefined }));
  const usual = rest.find((_, i) => from[i].default);
  return [usual ? { ...usual, id: null, note: 'Default' } : { id: null, name: 'Default', efforts: rest[0]?.efforts ?? [] }, ...rest];
}

let asked = 0;
/** Reads the lists again, unless that was just done. A CLI that doesn't tell keeps its last one. */
export async function freshenModels() {
  if (Date.now() - asked < 5 * 60_000) return;
  asked = Date.now();
  const same = sameAccount();
  const { invoke } = await import('@tauri-apps/api/core');
  const read = async <T>(command: string, list: (from: T[]) => ModelOption[], runner: LocalRunner) => {
    const from = await invoke<T[]>(command).catch(() => []);
    if (!same()) return;
    if (from.length) useModels.setState({ [runner]: list(from) });
    // Nothing came: asked again sooner.
    else asked = Math.min(asked, Date.now() - 4 * 60_000);
  };
  await Promise.all([read<FromClaude>('claude_models', claudeList, 'claude'), read<FromCodex>('codex_models', codexList, 'codex')]);
  if (!same()) return;
  try {
    localStorage.setItem(key(), JSON.stringify(Object.fromEntries(Object.entries(useModels.getState()).filter(([, l]) => told(l)))));
  } catch {
    /* best-effort */
  }
}

onAccountChange(() => {
  useModels.setState(kept());
  asked = 0;
});

/** "claude-opus-5-6" → "Opus 5.6"; any other id as it is. */
export function modelName(id: string): string {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(\[1m\])?$/.exec(id);
  if (!m) return id;
  return `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ''}${m[4] ? ' (1M)' : ''}`;
}

/** The listed model an id stands for; a full id is also found under its alias. */
export const findModel = (list: ModelOption[], id: string | null) =>
  list.find((m) => m.id === id) ?? (id === null ? undefined : list.find((m) => m.id !== null && m.resolved === id));

/** Its row in a menu: what the default stands for now has none beside the default's. */
export const rowOf = (list: ModelOption[], m: ModelOption) => (list[0].resolved && m.resolved === list[0].resolved ? list[0] : m);

/** The level stays with another model that has it too. */
export const keepEffort = (runner: LocalRunner, model: string | null, effort: string | null) =>
  effort && findModel(useModels.getState()[runner], model)?.efforts.includes(effort) ? effort : null;

/** Whether a model has this level, as far as is known. One without it runs with its default. */
export function hasLevel(runner: LocalRunner, model: string | null, effort: string): boolean {
  const list = useModels.getState()[runner];
  const m = told(list) ? findModel(list, model) : undefined;
  return !m || m.efforts.includes(effort);
}

/** Codex goes on with a thread's last model and level unless a model is named, so there its default is named. */
export const backToDefault = (s: Pick<Session, 'runner' | 'resumeId'>) => (s.runner === 'codex' && s.resumeId ? (useModels.getState().codex[0].resolved ?? null) : null);

/** What a thread runs with, to read: what the CLI said it ran, until the alias stands for something else. */
export function modelOf(list: ModelOption[], { model, ran }: Pick<Session, 'model' | 'ran'>): string | null {
  const now = findModel(list, model)?.resolved;
  if (ran && ran.as === model && (!now || now === (ran.of ?? ran.model))) return list.find((m) => m.id !== null && m.resolved === ran.model)?.name ?? modelName(ran.model);
  const listed = findModel(list, model);
  // "Default" alone would say nothing.
  return listed ? (listed.id === null && !listed.resolved ? null : listed.name) : model && modelName(model);
}
