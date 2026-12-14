// K: slash commands in the composer. Typing "/" at the start of the message lists the commands
// that can run in this session: the app's own (one table, below) and, once a session's Pi has
// started, Pi's prompt templates, skills and extension commands. This file holds the table and
// the matching; src/local.tsx draws the list and runs the choice.
import { PRODUCT_NAME } from './product';

export type CommandSource = 'railyard' | 'prompt' | 'skill' | 'extension';

export interface SlashEntry {
  /** Without the slash: "compact", "skill:pdf-tools". */
  name: string;
  description: string;
  source: CommandSource;
  /** "<provider/id>", "[instructions]": what may follow the name. */
  argumentHint?: string;
  /** K3: a project-local template or skill Pi has not been allowed to load. Shown, never offered. */
  needsApproval?: boolean;
  /** K2: an argument's entry (a model, a level) shows this instead of "/name"… */
  label?: string;
  /** …and puts this in the composer when chosen. */
  insert?: string;
}

/** The app's own commands, run through Pi's RPC (never sent to the model as text). */
export const BUILTIN_COMMANDS: readonly SlashEntry[] = [
  { name: 'compact', argumentHint: '[instructions]', description: 'Summarize the conversation so far to free up context', source: 'railyard' },
  { name: 'model', argumentHint: '<provider/id>', description: 'Switch the model for this session', source: 'railyard' },
  { name: 'thinking', argumentHint: '<level>', description: 'Set how much the model thinks (Effort)', source: 'railyard' },
  { name: 'name', argumentHint: '<title>', description: 'Rename this session', source: 'railyard' },
  { name: 'new', description: 'Start a new session on the same host and folder', source: 'railyard' },
  { name: 'stats', description: 'Show token use and cost for this session', source: 'railyard' },
  { name: 'export', description: 'Save this session as an HTML page', source: 'railyard' },
  { name: 'copy', description: 'Copy Pi’s last reply to the clipboard', source: 'railyard' },
];

export const sourceLabel = (source: CommandSource) => source === 'railyard' ? PRODUCT_NAME : source;

/** The part after "/" while only the command's name is being typed ("/com" → "com"), else null. */
export function commandQuery(draft: string): string | null {
  const match = /^\/(\S*)$/u.exec(draft);
  return match ? match[1] : null;
}

/** The app's commands first, then Pi's. A Pi command named like one of the app's is left out:
 *  "/name" always runs the app's. Repeated names keep their first entry. */
export function mergeCommands(builtins: readonly SlashEntry[], pi: readonly SlashEntry[]): SlashEntry[] {
  const seen = new Set<string>();
  const merged: SlashEntry[] = [];
  for (const entry of [...builtins, ...pi]) {
    const key = entry.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(entry);
  }
  return merged;
}

/** Entries whose name starts with the query, then those that contain it elsewhere
 *  ("pdf" finds "skill:pdf-tools"). Case-insensitive; the list's order is kept within each group. */
export function matchCommands(entries: readonly SlashEntry[], query: string): SlashEntry[] {
  const needle = query.toLowerCase();
  const starts = entries.filter(({ name }) => name.toLowerCase().startsWith(needle));
  const contains = entries.filter(({ name }) => !name.toLowerCase().startsWith(needle) && name.toLowerCase().includes(needle));
  return [...starts, ...contains];
}

/** The composer text once an entry is chosen: its name and a space, ready for arguments, or
 *  for an argument's entry the whole command. */
export const completeCommand = (entry: SlashEntry) => entry.insert ?? `/${entry.name} `;

export const BUILTIN_NAMES: ReadonlySet<string> = new Set(BUILTIN_COMMANDS.map(({ name }) => name));

/** K2: "/model <id>" and "/thinking <level>" complete their argument: the command and what is
 *  typed after its space, while that is one word. */
export function argumentQuery(draft: string): { command: 'model' | 'thinking'; query: string } | null {
  const match = /^\/(model|thinking) (\S*)$/u.exec(draft);
  return match ? { command: match[1] as 'model' | 'thinking', query: match[2] } : null;
}

/** K2: the entries for an argument: the catalog's models, or the model's thinking levels. */
export function argumentEntries(command: 'model' | 'thinking', models: readonly PiModel[], levels: readonly string[], current: string): SlashEntry[] {
  if (command === 'model') {
    return models.map((model) => ({ name: model.id, label: model.id, insert: `/model ${model.id}`, source: 'railyard' as const,
      description: `${model.name} · ${model.provider}${model.id === current ? ' (current)' : ''}` }));
  }
  return levels.map((level) => ({ name: level, label: level, insert: `/thinking ${level}`, source: 'railyard' as const, description: level === current ? 'current' : '' }));
}

/** K2: a message that is a slash command: its name and the rest, trimmed. */
export function parseCommand(text: string): { name: string; args: string } | null {
  const match = /^\/([^\s/][^\s]*)(?:\s+([\s\S]*))?$/u.exec(text.trim());
  return match ? { name: match[1], args: (match[2] ?? '').trim() } : null;
}

/** The next entry that can be chosen from `from`, moving by `step` and wrapping; -1 when none can. */
export function nextEnabled(entries: readonly SlashEntry[], from: number, step: 1 | -1): number {
  const count = entries.length;
  for (let offset = 1; offset <= count; offset++) {
    const index = (((from + step * offset) % count) + count) % count;
    if (!entries[index].needsApproval) return index;
  }
  return -1;
}
