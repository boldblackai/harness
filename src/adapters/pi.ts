import type { AgentAdapter, AgentOptions, PersistMount } from "./types";

export class PiAdapter implements AgentAdapter {
  buildCommand({ prompt, model, envFilePaths }: AgentOptions): string[] {
    // In local mode (no env file), pass --provider ollama so pi routes
    // the model to the local LM Studio provider. Without this, model names
    // containing slashes (e.g. HuggingFace IDs like "qwen/qwen3.5-9b") are
    // misinterpreted as provider/model format, causing pi to silently ignore
    // --model and fall back to a default that may require cloud credentials.
    const providerArgs =
      envFilePaths.length === 0 && model ? ["--provider", "ollama"] : [];
    const modelArgs = model ? ["--model", model] : [];
    if (prompt !== null) {
      return ["pi", "-p", prompt, ...providerArgs, ...modelArgs];
    }
    return ["pi", ...providerArgs, ...modelArgs];
  }

  persistMounts(): PersistMount[] {
    return [
      { hostSubpath: "", containerPath: "/home/harness/.pi/agent" },
      { hostSubpath: "npm", containerPath: "/home/harness/.local/share/npm" },
    ];
  }

  contextDir(): string {
    return "/home/harness/.pi/agent";
  }
}
