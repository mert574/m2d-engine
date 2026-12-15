/**
 * A rendering feature that can be switched off to see what it costs. Off
 * skips the feature's work: its passes, its draws, what it uploads. It is
 * for measuring, never a player's setting, so nothing saves it.
 */
export interface RenderSwitch {
  /** What it turns off, in words: `'light shadows'`. */
  readonly name: string;
  readonly description: string;
  /** The features that go off with it, by name. */
  readonly takes: readonly string[];
  on: boolean;
}

export function renderSwitch(name: string, description: string, takes: readonly string[] = []): RenderSwitch {
  return { name, description, takes, on: true };
}

/** The cvar of a switch: `r_dbg_` and its name in lower snake case. */
export function switchCvar(name: string): string {
  return `r_dbg_${name.toLowerCase().replaceAll(' ', '_')}`;
}
