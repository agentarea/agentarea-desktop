/**
 * Live pages: an HTML file of the workspace that reads connections through
 * read-only tools it declares (docs: "Build a live page"). Ported from the web
 * app's lib/pages, so a page behaves the same in both: the declaration, the
 * `tools` it finds and the messages it sends are that contract.
 */

/** Connection name to the read-only tools of it the page calls. */
export type PageReads = Record<string, string[]>;

/** A connection a page declared, as the viewer reaches it. */
export interface PageConnection {
  /** the name in the page's declaration */
  declared: string;
  id: string;
  name: string;
  /** the read-only tools of it that the page declared */
  tools: string[];
}

export type PageAnswer = { ok: true; data: unknown } | { ok: false; error: string };

export interface PageRead {
  session: string;
  id: number;
  connector: string;
  tool: string;
  args: Record<string, unknown>;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isName = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 255;

// Each scan below goes over the page once: it runs in the app's own tab, and a
// page may be made to be slow to read.
function declaration(html: string): string | null {
  const script = /<script(?=[\s>])/gi;
  while (script.exec(html)) {
    const end = html.indexOf(">", script.lastIndex);
    if (end < 0) return null;
    const attributes = html.slice(script.lastIndex, end);
    script.lastIndex = end + 1;
    if (
      attributes.length > 200 ||
      !/\sid\s*=\s*(?:"agentarea"|'agentarea'|agentarea(?=\s|$))/i.test(
        attributes
      )
    ) {
      continue;
    }
    const close = /<\/script/gi;
    close.lastIndex = end + 1;
    const closed = close.exec(html);
    return closed ? html.slice(end + 1, closed.index) : null;
  }
  return null;
}

/**
 * What the page declares in `<script type="application/json" id="agentarea">`,
 * or null for a page without it: it is shown as it is. Throws on a declaration
 * that cannot be read.
 */
export function pageReads(html: string): PageReads | null {
  const found = declaration(html);
  if (found === null) return null;
  const needs: unknown = JSON.parse(found);
  if (!isRecord(needs) || !isRecord(needs.reads) || Object.keys(needs).length !== 1) throw new Error('expected {"reads": {…}}');
  const reads = Object.entries(needs.reads);
  if (reads.length > 10) throw new Error('at most 10 connections');
  for (const [name, tools] of reads)
    if (!isName(name) || !Array.isArray(tools) || !tools.length || tools.length > 20 || !tools.every(isName))
      throw new Error(`reads.${name}: a list of 1 to 20 tool names`);
  return needs.reads as PageReads;
}

/** What the page sent: another opening, one read, or null for any other message. */
export function pageMessage(m: unknown): 'open' | PageRead | null {
  if (!isRecord(m) || !isName(m.session) || m.session.length > 64) return null;
  if (m.method === 'agentarea/open') return 'open';
  if (m.method !== 'agentarea/read' || !Number.isInteger(m.id) || !isName(m.connector) || !isName(m.tool) || !isRecord(m.args)) return null;
  return { session: m.session, id: m.id as number, connector: m.connector, tool: m.tool, args: m.args };
}

// A connection's answer is cut to 64 KB with this at its end; half a list must
// not pass for a list.
const CUT = /\.\.\.\[truncated, original (\d+) bytes\]$/;

/** What tools_call_read answered, as the page reads it. */
export function pageAnswer(text: string, isError: boolean): PageAnswer {
  if (isError) return { ok: false, error: text };
  let called: unknown;
  try {
    called = JSON.parse(text);
  } catch {
    called = null;
  }
  if (!isRecord(called)) return { ok: false, error: 'Unexpected answer' };
  if (called.action_required) return { ok: false, error: `Sign in to ${called.connector ?? 'the app'} first` };
  const blocks = Array.isArray(called.content) ? called.content : [];
  const said = blocks.map((b) => (isRecord(b) && typeof b.text === 'string' ? b.text : '')).join('\n');
  if (called.is_error) return { ok: false, error: said };
  if (called.structuredContent != null) return { ok: true, data: called.structuredContent };
  const cut = CUT.exec(said);
  if (cut)
    return {
      ok: false,
      error: `The answer is ${Math.ceil(Number(cut[1]) / 1024)} KB, over the 64 KB a page can read at once: ask for fewer rows`,
    };
  try {
    return { ok: true, data: JSON.parse(said) };
  } catch {
    return { ok: true, data: said };
  }
}

/**
 * Runs at most `running` jobs at once and keeps at most `waiting` more; a job
 * past that is refused, so a page that asks without end holds up only itself.
 */
export function limiter(running: number, waiting: number) {
  let active = 0;
  const queue: (() => void)[] = [];
  const next = () => {
    active--;
    queue.shift()?.();
  };
  return async function run<T>(job: () => Promise<T>): Promise<T> {
    if (active >= running) {
      if (queue.length >= waiting) {
        throw new Error("The page asks for too much at once");
      }
      await new Promise<void>((resolve) => queue.push(resolve));
    }
    active++;
    try {
      return await job();
    } finally {
      next();
    }
  };
}

/**
 * What a live page finds as `tools`: `await tools["my-crm"].list_deals({...})`.
 * The page has no network and no key: every call is a message to the viewer.
 */
const PAGE_API = `(() => {
  // Whoever put markup into this page's text gets no script to run from a
  // link or a form either.
  const isScript = (url) => /^[\\u0000-\\u0020]*j\\s*a\\s*v\\s*a\\s*s\\s*c\\s*r\\s*i\\s*p\\s*t\\s*:/i.test(url ?? "");
  const urls = ["href", "xlink:href", "action", "formaction"];
  // Taken now and called on the element: a form's own field can be named
  // "getAttribute" and stand in for the method.
  const { getAttribute } = Element.prototype;
  const runsScript = (element) => element instanceof Element && urls.some((name) => isScript(getAttribute.call(element, name)));
  const guard = (elements) => (event) => {
    let blocked = true;
    try {
      blocked = elements(event).some(runsScript);
    } finally {
      if (blocked) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    }
  };
  for (const kind of ["click", "auxclick"]) addEventListener(kind, guard((event) => event.composedPath()), true);
  addEventListener("submit", guard((event) => [event.target, event.submitter]), true);

  const session = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16)).join("");
  const waiting = new Map();
  let last = 0;
  const call = async (connector, tool, given) => {
    const args = JSON.parse(JSON.stringify(given));
    if (args === null || typeof args !== "object" || Array.isArray(args)) {
      throw new Error("The arguments of " + connector + ": " + tool + " must be an object");
    }
    return new Promise((resolve, reject) => {
      const id = ++last;
      waiting.set(id, { resolve, reject });
      parent.postMessage({ method: "agentarea/read", session, id, connector, tool, args }, "*");
    });
  };
  addEventListener("message", (event) => {
    const message = event.data;
    if (event.source !== parent || message?.method !== "agentarea/answer" || message.session !== session) return;
    const asked = waiting.get(message.id);
    waiting.delete(message.id);
    if (message.ok) asked?.resolve(message.data);
    else asked?.reject(new Error(message.error));
  });

  // Any name is a connection and any name of it a tool. "then" is neither:
  // await looks it up on whatever it is given.
  const named = (make) => new Proxy(Object.freeze({}), {
    get: (_, name) => typeof name === "string" && name !== "then" ? make(name) : undefined,
  });
  const tools = named((connector) => named((tool) => (args = {}) => call(connector, tool, args)));
  Object.defineProperty(window, "tools", { value: tools });
  parent.postMessage({ method: "agentarea/open", session }, "*");
})()`;

// The page's own network: none. Its scripts, styles and images are inlined.
const CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval'",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'media-src data: blob:',
  'font-src data:',
  'worker-src blob:',
  "frame-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');

/** Flags of both frames: without allow-same-origin each has an origin of its own. */
export const PAGE_SANDBOX = 'allow-scripts allow-forms';

/** JSON inside a script element: `<` can't close it. */
const inScript = (v: unknown) => JSON.stringify(v).replace(/</g, '\\u003c');

/**
 * Back and Forward typed or clicked in the page: its frame has the keys then,
 * and the app doesn't hear them (src/components/HistoryButtons.tsx, the same
 * keys). The app is told the step, not the key: a page can send this by itself.
 */
const KEYS = `<script>(() => {
  const mac = /Mac/.test(navigator.platform);
  const tell = (event, step) => {
    event.preventDefault();
    parent.postMessage({ method: "agentarea/history", step }, "*");
  };
  addEventListener("keydown", (e) => {
    const { key, code } = e;
    if (e.shiftKey || e.ctrlKey || e.isComposing) return;
    if (mac ? !e.metaKey || e.altKey : !e.altKey || e.metaKey) return;
    const latin = /^[\\x21-\\x7e]$/.test(key);
    if (mac ? (latin ? key === "[" : code === "BracketLeft") : key === "ArrowLeft") tell(e, "back");
    else if (mac ? (latin ? key === "]" : code === "BracketRight") : key === "ArrowRight") tell(e, "forward");
  });
  addEventListener("mouseup", (e) => { if (e.button === 3 || e.button === 4) tell(e, e.button === 3 ? "back" : "forward"); });
})()</script>`;

/** After the page's own doctype: before it, the page would lay out differently. */
const withKeys = (html: string) => {
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html)?.[0] ?? '';
  return doctype + KEYS + html.slice(doctype.length);
};

/** Back or Forward pressed in the page. Nothing else of what it says about keys counts. */
export function pageStep(m: unknown): 'back' | 'forward' | null {
  return isRecord(m) && m.method === 'agentarea/history' && (m.step === 'back' || m.step === 'forward') ? m.step : null;
}

/**
 * The document for the viewer's frame. It holds the page in a frame inside it
 * and passes messages between the two. The outer one carries the CSP: the page
 * inherits it and can't drop it, and `frame-src` also stops the page from
 * taking itself to another address with what it read.
 */
export function frameDocument(html: string, live: boolean): string {
  // First of all, whatever the page's own markup looks like. Text put into the
  // page (a task's title) must not run, so inline handlers are off.
  const page = live
    ? `<!doctype html><meta http-equiv="Content-Security-Policy" content="script-src-attr 'none'"><script>${PAGE_API}</script>${KEYS}${html}`
    : withKeys(html);
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CSP}">
<meta name="color-scheme" content="light dark"><style>html,body{height:100%;margin:0;overflow:hidden}iframe{display:block;width:100%;height:100%;border:0}</style></head><body><script>
(() => {
  const inner = document.createElement("iframe");
  inner.setAttribute("sandbox", ${inScript(PAGE_SANDBOX)});
  addEventListener("message", (event) => {
    if (event.source === parent) inner.contentWindow.postMessage(event.data, "*");
    else if (event.source === inner.contentWindow) parent.postMessage(event.data, "*");
  });
  inner.srcdoc = ${inScript(page)};
  document.body.append(inner);
})();
</script></body></html>`;
}
