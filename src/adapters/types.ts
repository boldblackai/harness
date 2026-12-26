/**
 * Shared adapter contracts, split out of src/harness.ts (issue #243).
 * Each adapter turns harness's semantic run options into the agent's own
 * container command plus optional docker flags, persistence mounts, and
 * global context-file directory.
 */

export interface AgentOptions {
  prompt: string | null;
  model: string | null;
  envFilePaths: string[];
}

export interface PersistMount {
  hostSubpath: string;
  containerPath: string;
}

export interface AgentAdapter {
  buildCommand(options: AgentOptions): string[];
  extraDockerArgs?(options: AgentOptions): string[];
  persistMounts?(): PersistMount[];
  // Container directory where this agent loads global context files. The
  // host's ~/.agents/AGENTS.md and ~/.claude/CLAUDE.md are bind-mounted into
  // this directory (as AGENTS.md / CLAUDE.md) when present.
  contextDir?(): string;
}
