import { create } from 'zustand';

/** What the last answer for the inbox covers (api.ts, listInbox). */
export const useInboxScope = create<{
  /** all workspaces; false: a server that answers for the open one only */
  every: boolean;
  /** workspaces of which only a part could be loaded */
  partly: string[];
  /** the failed runs are known */
  failed: boolean;
}>(() => ({ every: true, partly: [], failed: false }));
