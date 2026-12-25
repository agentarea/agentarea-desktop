/**
 * Someone else's text on its way into a prompt. The CLIs act on some of it before
 * the model sees the prompt and without asking, whatever fence is around it:
 * Claude Code reads files and folders named with @ (`@~/.ssh/config`), Codex loads
 * the skill named with $ (`$deploy`). An invisible character after the sign stops
 * both. Never for the user's own words. A prompt must not begin with such text
 * either: Claude Code runs a `/command` there.
 */
export const quoted = (text: string): string => text.replace(/@(?!\u200b)|\$(?=[\w-])/g, '$&\u200b');

/** Said to the agent where addresses may matter. Without the signs themselves: this isn't quoted. */
export const QUOTED_NOTE =
  'In them an invisible character follows every at sign, and every dollar sign before a word: leave it out when you use an address, a path or a name.';
