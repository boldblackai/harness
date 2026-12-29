// Parity pin for the adapter file split (issue #243).
//
// The four adapter classes (Pi/OpenCode/Hermes/Freehand) moved out of
// src/harness.ts into src/adapters/{types,pi,opencode,hermes,freehand}.ts.
// These tests pin, per adapter, the CLI surface the refactor must preserve
// byte-identically:
//   - the exact container command argv (bare one-shot, local + --model,
//     env-file + --model)
//   - -p / --model / --env-file forwarding, including pi's local-mode
//     `--provider ollama` injection (and its absence under --env-file) and
//     opencode's `-e OPENCODE_MODEL=` env indirection
//   - the image tag naming: bare `<tag>` for pi, `<agent>-<tag>` for the rest
// The --help lines are pinned in adapters.test.mjs; persistence mount shapes
// are pinned in mounts.test.mjs. Everything here runs on the docker shim.

import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import {
  ENV_FILE,
  runCli,
  runtimeArgsAny,
  setupIfNecessary,
} from "./helpers.mjs";

setupIfNecessary();

const MODEL = "anthropic/claude-sonnet-4-5";
const REGISTRY = "ghcr.io/boldblackai/harness";

/**
 * Per-adapter parity table. `bare`/`localModel`/`envModel` are the EXACT
 * container command argv lists (everything after the image positional).
 * `modelEnvArg` is set only for adapters that forward --model through a
 * docker env var instead of a native CLI flag.
 */
const PARITY = [
  {
    agent: "pi",
    // pi is the default agent and gets the bare image tag (no prefix).
    image: `${REGISTRY}:test-tag`,
    bare: ["pi", "-p", "smoke"],
    // Local mode (no env file): --provider ollama rides along with --model.
    localModel: ["pi", "-p", "smoke", "--provider", "ollama", "--model", MODEL],
    // Env-file mode: provider comes from the env, no --provider injection.
    envModel: ["pi", "-p", "smoke", "--model", MODEL],
    modelEnvArg: null,
  },
  {
    agent: "opencode",
    image: `${REGISTRY}:opencode-test-tag`,
    bare: ["opencode", "run", "smoke"],
    localModel: ["opencode", "run", "smoke"],
    envModel: ["opencode", "run", "smoke"],
    modelEnvArg: `OPENCODE_MODEL=${MODEL}`,
  },
  {
    agent: "hermes",
    image: `${REGISTRY}:hermes-test-tag`,
    bare: ["hermes", "chat", "-q", "smoke"],
    localModel: ["hermes", "chat", "-m", MODEL, "-q", "smoke"],
    envModel: ["hermes", "chat", "-m", MODEL, "-q", "smoke"],
    modelEnvArg: null,
  },
  {
    agent: "freehand",
    image: `${REGISTRY}:freehand-test-tag`,
    bare: ["freehand", "-p", "smoke"],
    // --model comes before -p (native CLI flags, like pi).
    localModel: ["freehand", "--model", MODEL, "-p", "smoke"],
    envModel: ["freehand", "--model", MODEL, "-p", "smoke"],
    modelEnvArg: null,
  },
];

/**
 * Shared parity assertion: run the CLI with `args`, then pin the image tag
 * and the exact container command argv. When the invocation carries -m,
 * also pin the --model forwarding form (env var vs native flag) and make
 * sure no cross-adapter model indirection leaks.
 */
function assertParity(args, { image, cmd, modelEnvArg }) {
  const r = runCli(args);
  assert.equal(r.status, 0, r.stderr);
  const a = runtimeArgsAny(r.stdout);
  assert.ok(a, `expected DOCKER_INVOKED line for: ${args.join(" ")}`);

  // Image tag naming: exactly one registry image arg, with the exact tag.
  const images = a.filter((x) => x.startsWith(`${REGISTRY}:`));
  assert.deepEqual(
    images,
    [image],
    `image tag mismatch for: ${args.join(" ")}`,
  );

  // Exact container command argv: everything after the image positional.
  const imgIdx = a.indexOf(image);
  assert.deepEqual(
    a.slice(imgIdx + 1),
    cmd,
    `container argv mismatch for: ${args.join(" ")}`,
  );

  // --model forwarding form, pinned per adapter (only when -m is passed).
  if (args.includes("-m")) {
    if (modelEnvArg !== null) {
      assert.ok(
        a.includes(modelEnvArg),
        `expected ${modelEnvArg} in: ${a.join(" ")}`,
      );
    } else {
      assert.ok(
        !a.some((x) => x.startsWith("OPENCODE_MODEL=")),
        `no OPENCODE_MODEL env expected for: ${args.join(" ")}`,
      );
    }
  }
  return a;
}

for (const spec of PARITY) {
  test(`parity[${spec.agent}]: image tag + exact container argv (bare one-shot)`, () => {
    assertParity(["-a", spec.agent, "-p", "smoke"], {
      ...spec,
      cmd: spec.bare,
    });
  });

  test(`parity[${spec.agent}]: -p + --model forwarded in local mode (exact argv)`, () => {
    assertParity(["-a", spec.agent, "-p", "smoke", "-m", MODEL], {
      ...spec,
      cmd: spec.localModel,
    });
  });

  test(`parity[${spec.agent}]: --env-file forwarding + exact argv (env mode)`, () => {
    const a = assertParity(
      ["-a", spec.agent, "-e", ENV_FILE, "-p", "smoke", "-m", MODEL],
      { ...spec, cmd: spec.envModel },
    );
    // --env-file is adapter-agnostic: forwarded as the resolved absolute path.
    const eIdx = a.indexOf("--env-file");
    assert.notEqual(eIdx, -1, `--env-file missing in: ${a.join(" ")}`);
    assert.equal(a[eIdx + 1], path.resolve(ENV_FILE));
    // Cloud-mode signal is injected for every adapter.
    assert.ok(
      a.includes("HARNESS_CLOUD_MODE=1"),
      `expected HARNESS_CLOUD_MODE=1 in: ${a.join(" ")}`,
    );
  });
}

test("parity: every adapter name is listed by --help (surface completeness)", () => {
  // Guards against an adapter file being dropped from the ADAPTERS map
  // during the split: the image-tag rows above would catch a dead adapter,
  // but only the usage text proves the registry stays complete.
  const r = runCli(["--help"]);
  assert.equal(r.status, 0, r.stderr);
  for (const spec of PARITY) {
    assert.ok(
      r.stdout.includes(spec.agent),
      `--help must mention ${spec.agent}`,
    );
  }
});
