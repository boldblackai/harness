import type { AgentAdapter, AgentOptions, PersistMount } from "./types";

export class HermesAdapter implements AgentAdapter {
  buildCommand({ prompt, model }: AgentOptions): string[] {
    const args = ["hermes", "chat"];
    if (model) args.push("-m", model);
    if (prompt !== null) args.push("-q", prompt);
    return args;
  }

  persistMounts(): PersistMount[] {
    return [{ hostSubpath: "", containerPath: "/home/harness/.hermes" }];
  }

  contextDir(): string {
    return "/home/harness/.hermes";
  }
}
