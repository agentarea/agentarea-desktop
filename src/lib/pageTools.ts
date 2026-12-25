/**
 * The tools behind a live page, called as the person looking at it through the
 * platform's MCP server pinned to one workspace: their access, the workspace's
 * policies and the audit log apply. `tools_call_read` refuses a tool that may
 * change something.
 */
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { sameAccount } from './account';
import { config } from './config';
import { limiter, pageAnswer, type PageAnswer, type PageConnection, type PageReads } from './livePage';
import { freshAccessToken } from './session';

const TIMEOUT_MS = 60_000;

export interface PageTools {
  connections: (reads: PageReads) => Promise<PageConnection[]>;
  read: (connector: string, tool: string, args: Record<string, unknown>) => Promise<PageAnswer>;
  close: () => void;
}

/**
 * One page's session; it connects on the first call, and again after a failure.
 * Only for the account that opened the page: another one opens it anew.
 */
export function pageTools(slug: string): PageTools {
  const url = new URL(`${config.apiBaseUrl}/mcp/w/${encodeURIComponent(slug)}?toolsets=tools`);
  const same = sameAccount();
  let session: Promise<Client> | null = null;
  let closed = false;

  const connect = async () => {
    const { fetch } = await import('@tauri-apps/plugin-http');
    const client = new Client({ name: 'AgentArea Desktop pages', version: '0.1.0' });
    await client.connect(
      new StreamableHTTPClientTransport(url, {
        fetch: async (to: string | URL, init?: RequestInit) => {
          const token = await freshAccessToken();
          if (!same()) throw new Error('The account changed. Open the page again.');
          if (!token) throw new Error('Sign in first');
          const headers = new Headers(init?.headers);
          headers.set('Authorization', `Bearer ${token}`);
          return fetch(String(to), { ...init, headers });
        },
      }),
      { timeout: TIMEOUT_MS },
    );
    return client;
  };
  const drop = () => {
    const old = session;
    session = null;
    void old?.then((c) => c.close()).catch(() => {});
  };
  const call = async (name: string, args: Record<string, unknown>) => {
    if (closed) throw new Error('The page was closed');
    const mine = (session ??= connect());
    try {
      const result = await (await mine).callTool({ name, arguments: args }, { timeout: TIMEOUT_MS });
      const content: any[] = Array.isArray(result.content) ? result.content : [];
      return { text: content.map((b) => (b.type === 'text' ? b.text : '')).join('\n'), isError: result.isError === true };
    } catch (e) {
      if (session === mine) drop();
      throw e;
    }
  };

  /** Each tool is searched on its own: a query of several ranks whatever shares a word with any. */
  const connectionOf = async (
    declared: string,
    tools: string[],
    search: (tool: string) => ReturnType<typeof call>,
  ): Promise<PageConnection | null> => {
    const found = await Promise.all(
      tools.map(async (tool) => {
        const { text, isError } = await search(tool);
        if (isError) throw new Error(text);
        const results: any[] = JSON.parse(text).results ?? [];
        return results.filter((r) => r.tool === tool && r.call_with === 'tools_call_read');
      }),
    );
    const results = found.flat();
    // None, or several of that name.
    if (new Set(results.map((r) => r.connector_id)).size !== 1) return null;
    return {
      declared,
      id: String(results[0].connector_id),
      name: String(results[0].connector),
      tools: [...new Set(results.map((r) => String(r.tool)))].sort(),
    };
  };

  return {
    connections: async (reads) => {
      const limited = limiter(6, Infinity);
      let failure: unknown = null;
      const found = await Promise.all(
        Object.entries(reads).map(([declared, tools]) =>
          connectionOf(declared, [...new Set(tools)], (tool) =>
            limited(() => call('tools_search', { connector: declared, query: tool, limit: 50 })),
          ).catch((e) => {
            console.warn(`a page's connection ${declared} failed:`, e);
            failure = e;
            return null;
          }),
        ),
      );
      const known = found.filter((c) => c !== null);
      // The others still work; with none, say why.
      if (!known.length && failure) throw failure;
      return known;
    },
    read: async (connector, tool, args) => {
      const { text, isError } = await call('tools_call_read', { connector, tool, arguments: args });
      return pageAnswer(text, isError);
    },
    close: () => {
      closed = true;
      drop();
    },
  };
}
