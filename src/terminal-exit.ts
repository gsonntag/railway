// What a terminal tab does when its process ends (C1). A shell that ends with 0 (exit, Ctrl-D)
// or without a code (it was killed, or closed on its host) closes its tab. A non-zero code keeps
// the tab, showing the code with a Close button: the shell may have died of an error worth
// reading. Railyard can't tell `exit` from a failure: bash's exit and Ctrl-D return the last
// command's status, so "false" then exit also keeps the tab. An assisted host fix's tab (H5)
// always stays, with "The command finished…".

export type ExitOutcome = 'close' | 'keep';

export function exitOutcome({ exitCode }: { exitCode: number | null; signal?: number | string | null }, fix = false): ExitOutcome {
  if (fix) return 'keep';
  return typeof exitCode === 'number' && Number.isInteger(exitCode) && exitCode !== 0 ? 'keep' : 'close';
}
