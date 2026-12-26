import { create } from 'zustand';
import type { SavedTask, Trigger } from './tasks';

export type TaskDialog =
  | { kind: 'save'; of: string; taskId: string; title: string }
  /** exactly one of the two is what starts */
  | { kind: 'run'; of: string; saved: SavedTask | null; trigger: Trigger | null; usual: string }
  /** `triggers`: null while they aren't known, and then the schedule can't be changed */
  | { kind: 'edit'; of: string; saved: SavedTask | null; triggers: Trigger[] | null };

/** Which dialog of a task is open; it lives at the app's root. */
export const useTaskDialog = create<{ open: TaskDialog | null }>(() => ({ open: null }));
export const closeTaskDialog = () => useTaskDialog.setState({ open: null });
