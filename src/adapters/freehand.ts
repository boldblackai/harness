import type { AgentAdapter, AgentOptions, PersistMount } from "./types";

export class FreehandAdapter implements AgentAdapter {
  buildCommand({ prompt, model }: AgentOptions): string[] {
    // freehand -p runs headless (activity on stderr, final summary on
    // stdout) and bare `freehand` is the interactive TUI — a 1:1 mapping
    // onto harness's one-shot vs interactive modes, no subcommand
    // indirection (unlike hermes' `chat -q` or opencode's `run`).
    const args: string[] = [];
    if (model) args.push("--model", model);
    if (prompt !== null) args.push("-p", prompt);
    return ["freehand", ...args];
  }

  persistMounts(): PersistMount[] {
    // freehand keeps everything under one root: auth.json, config.json,
    // sessions/, personal skills, and the per-folder trust answers.
    return [{ hostSubpath: "", containerPath: "/home/harness/.freehand" }];
  }

  contextDir(): string {
    // The person's own instructions are read from ~/.freehand/AGENTS.md.
    return "/home/harness/.freehand";
  }
}
