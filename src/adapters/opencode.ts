import type { AgentAdapter, AgentOptions, PersistMount } from "./types";

export class OpenCodeAdapter implements AgentAdapter {
  buildCommand({ prompt }: AgentOptions): string[] {
    if (prompt !== null) {
      return ["opencode", "run", prompt];
    }
    return ["opencode"];
  }

  extraDockerArgs({ model }: AgentOptions): string[] {
    return model ? ["-e", `OPENCODE_MODEL=${model}`] : [];
  }

  persistMounts(): PersistMount[] {
    return [
      {
        hostSubpath: "config",
        containerPath: "/home/harness/.config/opencode",
      },
      {
        hostSubpath: "share",
        containerPath: "/home/harness/.local/share/opencode",
      },
      {
        hostSubpath: "state",
        containerPath: "/home/harness/.local/state/opencode",
      },
    ];
  }

  contextDir(): string {
    return "/home/harness/.config/opencode";
  }
}
