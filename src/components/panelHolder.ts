import { createContext, useContext } from 'react';
import type { Session } from '@/data';

/** Set inside a split, which has one panel for all its threads. */
export const PanelHolder = createContext<string | null>(null);

/** Where it is kept whether the panel of this thread is out. */
export const usePanelHolder = (session: Session) => useContext(PanelHolder) ?? session.id;
