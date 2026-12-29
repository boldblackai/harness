import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  CLI,
  ENV_FILE,
  REPO_ROOT,
  SAMPLE_FILE,
  SHIM_DIR,
  WORK_DIR,
  containerArgs,
  hasScript,
  makeContainerShim,
  makeDockerShim,
  runCli,
  runtimeArgsAny,
  setupIfNecessary,
} from "./helpers.mjs";

setupIfNecessary();

// ---- project identity marker (issue #116) -----------------------------------

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Reads the project identity UUID from <workspace>/.harness/project-id. */
function readProjectId(workspace) {
  return fs
    .readFileSync(path.join(workspace, ".harness", "project-id"), "utf8")
    .trim();
}

// ---- persistence behaviour --------------------------------------------------

test("one-shot run (-p) is implicitly ephemeral: no .harness/ dir created", () => {
  const localWork = fs.mkdtempSync(path.join(os.tmpdir(), "harness-e2e-cwd-"));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-e2e-home-"));
  const xdgData = path.join(homeDir, ".local", "share");
  fs.mkdirSync(xdgData, { recursive: true });
  const r = spawnSync("node", [CLI, "-p", "noop"], {
    cwd: localWork,
    env: {
      ...process.env,
      PATH: `${SHIM_DIR}:${process.env.PATH}`,
      HARNESS_IMAGE_TAG: "test-tag",
      HOME: homeDir,
      XDG_DATA_HOME: xdgData,
    },
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(
    fs.existsSync(path.join(localWork, ".harness")),
    false,
    ".harness/ should NOT be created for one-shot runs",
  );
  assert.equal(
    fs.existsSync(path.join(xdgData, "harness")),
    false,
    "XDG persist dir should NOT be created for one-shot runs",
  );
});

test("piped stdin is implicitly ephemeral and forwards prompt", () => {
  const localWork = fs.mkdtempSync(path.join(os.tmpdir(), "harness-e2e-cwd-"));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-e2e-home-"));
  const xdgData = path.join(homeDir, ".local", "share");
  fs.mkdirSync(xdgData, { recursive: true });
  const r = spawnSync("node", [CLI], {
    cwd: localWork,
    env: {
      ...process.env,
      PATH: `${SHIM_DIR}:${process.env.PATH}`,
      HARNESS_IMAGE_TAG: "test-tag",
      HOME: homeDir,
      XDG_DATA_HOME: xdgData,
    },
    input: "piped prompt\n",
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(path.join(localWork, ".harness")), false);
  assert.equal(
    fs.existsSync(path.join(xdgData, "harness")),
    false,
    "XDG persist dir should NOT be created for piped stdin",
  );
  const a = runtimeArgsAny(r.stdout);
  // pi adapter receives the piped prompt via -p
  const idx = a.indexOf("pi");
  assert.notEqual(idx, -1);
  assert.equal(a[idx + 1], "-p");
  assert.match(a[idx + 2], /piped/);
});

test("interactive (PTY) creates persistence dir at XDG_DATA_HOME/harness/<project-uuid>/<agent>/", () => {
  // Inverse of the two implicit-ephemeral cases above: when the user is
  // truly interactive (TTY, no -p, no piped stdin) and does NOT pass
  // --ephemeral, the run() path must materialize the persistence dirs the
  // adapter advertises via persistMounts(). For the pi adapter the persist
  // root is `$XDG_DATA_HOME/harness/<project-uuid>/pi/`, keyed by the UUID
  // stored in <workspace>/.harness/project-id (issue #116).
  //
  // This locks the boundary so a future refactor can't accidentally drop
  // the fs.mkdirSync() call or invert the `effectiveEphemeral` flag.
  //
  // Requires a PTY (process.stdin.isTTY === true is the gate). We allocate
  // one via util-linux `script`, same as the pi no-prompt test above.
  const which = spawnSync("sh", ["-c", "command -v script"], {
    encoding: "utf8",
  });
  if (which.status !== 0) {
    // Skip on platforms without `script` (rare; ubuntu-latest has it).
    return;
  }
  const localWork = fs.mkdtempSync(path.join(os.tmpdir(), "harness-e2e-cwd-"));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-e2e-home-"));
  const xdgData = path.join(homeDir, ".local", "share");
  fs.mkdirSync(xdgData, { recursive: true });
  const r = spawnSync("script", ["-qfec", `node ${CLI}`, "/dev/null"], {
    cwd: localWork,
    env: {
      ...process.env,
      PATH: `${SHIM_DIR}:${process.env.PATH}`,
      HARNESS_IMAGE_TAG: "test-tag",
      HOME: homeDir,
      XDG_DATA_HOME: xdgData,
    },
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  const projectId = readProjectId(localWork);
  assert.match(
    projectId,
    UUID_RE,
    ".harness/project-id must hold the project identity UUID",
  );
  assert.equal(
    fs.existsSync(path.join(xdgData, "harness", projectId, "pi")),
    true,
    `XDG_DATA_HOME/harness/${projectId}/pi/ should be created in interactive mode without --ephemeral`,
  );
  // .harness/ in the CWD holds only the project-id marker (no legacy data)
  assert.deepEqual(fs.readdirSync(path.join(localWork, ".harness")), [
    "project-id",
  ]);
  // And the docker args must include a -v mount targeting /home/harness/.pi/agent.
  const cleaned = r.stdout.replace(/\r/g, "");
  const a = runtimeArgsAny(cleaned);
  assert.ok(a, `expected DOCKER_INVOKED line in: ${cleaned}`);
  const mountTarget = "/home/harness/.pi/agent";
  const hasMount = a.some((arg) => arg.endsWith(`:${mountTarget}`));
  assert.ok(
    hasMount,
    `expected a -v mount ending in :${mountTarget} in: ${a.join(" ")}`,
  );
});

test("--ephemeral overrides interactive PTY: no .harness/ dir, no persist mount", () => {
  // Inverse of the interactive-PTY persistence test: when the user is in a
  // real PTY (TTY, no -p, no piped stdin) but EXPLICITLY passes --ephemeral,
  // the run() path must NOT create persistence dirs and must NOT include
  // the adapter's persistMounts() in the docker args.
  //
  // This locks the precedence of the --ephemeral flag in
  // `effectiveEphemeral = argv.ephemeral || promptArg !== null || !process.stdin.isTTY`
  // so a future refactor can't accidentally drop the OR-with-argv.ephemeral
  // and re-introduce host-side directories for opt-out users.
  const which = spawnSync("sh", ["-c", "command -v script"], {
    encoding: "utf8",
  });
  if (which.status !== 0) {
    return; // platforms without `script` (rare; ubuntu-latest has it).
  }
  const localWork = fs.mkdtempSync(path.join(os.tmpdir(), "harness-e2e-cwd-"));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-e2e-home-"));
  const xdgData = path.join(homeDir, ".local", "share");
  fs.mkdirSync(xdgData, { recursive: true });
  const r = spawnSync(
    "script",
    ["-qfec", `node ${CLI} --ephemeral`, "/dev/null"],
    {
      cwd: localWork,
      env: {
        ...process.env,
        PATH: `${SHIM_DIR}:${process.env.PATH}`,
        HARNESS_IMAGE_TAG: "test-tag",
        HOME: homeDir,
        XDG_DATA_HOME: xdgData,
      },
      encoding: "utf8",
    },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.equal(
    fs.existsSync(path.join(localWork, ".harness")),
    false,
    ".harness/ must NOT be created when --ephemeral is passed in interactive mode",
  );
  assert.equal(
    fs.existsSync(path.join(xdgData, "harness")),
    false,
    "XDG persist dir must NOT be created when --ephemeral is passed",
  );
  const cleaned = r.stdout.replace(/\r/g, "");
  const a = runtimeArgsAny(cleaned);
  assert.ok(a, `expected DOCKER_INVOKED line in: ${cleaned}`);
  const mountTarget = "/home/harness/.pi/agent";
  const hasMount = a.some((arg) => arg.endsWith(`:${mountTarget}`));
  assert.equal(
    hasMount,
    false,
    `--ephemeral must suppress persistMounts(); got mount in: ${a.join(" ")}`,
  );
});
test("piped whitespace-only stdin takes no-prompt branch (pi has no -p)", () => {
  // The stdin handler at the bottom of run() is:
  //   run(input.trim() ? input : null)
  //
  // i.e. if the piped payload is whitespace-only (spaces, tabs, newlines),
  // the trim() is empty and we pass `null` -> the no-prompt branch.
  //
  // Behaviour to lock:
  //   - exit code 0
  //   - implicitly ephemeral (piped, !isTTY) so NO .harness/ dir
  //   - pi adapter's docker cmd has NO `-p` arg (interactive pi, just `pi`)
  //
  // This guards against a regression where `input` (raw, untrimmed) gets
  // passed through and the adapter receives `-p "   \n"` instead.
  const localWork = fs.mkdtempSync(path.join(os.tmpdir(), "harness-e2e-cwd-"));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-e2e-home-"));
  const xdgData = path.join(homeDir, ".local", "share");
  fs.mkdirSync(xdgData, { recursive: true });
  const r = spawnSync("node", [CLI], {
    cwd: localWork,
    env: {
      ...process.env,
      PATH: `${SHIM_DIR}:${process.env.PATH}`,
      HARNESS_IMAGE_TAG: "test-tag",
      HOME: homeDir,
      XDG_DATA_HOME: xdgData,
    },
    input: "   \n\t  \n",
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(
    fs.existsSync(path.join(localWork, ".harness")),
    false,
    "piped stdin is implicitly ephemeral; .harness/ must NOT be created",
  );
  assert.equal(
    fs.existsSync(path.join(xdgData, "harness")),
    false,
    "XDG persist dir must NOT be created for piped whitespace stdin",
  );
  const a = runtimeArgsAny(r.stdout);
  assert.ok(a, `expected DOCKER_INVOKED line in: ${r.stdout}`);
  const piIdx = a.indexOf("pi");
  assert.notEqual(piIdx, -1, `expected 'pi' in docker args: ${a.join(" ")}`);
  const tail = a.slice(piIdx);
  assert.equal(
    tail.includes("-p"),
    false,
    `whitespace stdin must NOT inject -p; got cmd: ${tail.join(" ")}`,
  );
});

test("opencode interactive (no --ephemeral) creates all three persistence dirs and mounts", () => {
  // OpenCodeAdapter.persistMounts() returns three distinct mounts:
  //   - config -> /home/harness/.config/opencode
  //   - share  -> /home/harness/.local/share/opencode
  //   - state  -> /home/harness/.local/state/opencode
  //
  // The pi adapter test only locks a single empty-hostSubpath mount. This
  // test locks the multi-mount shape so a future refactor can't silently
  // drop one of the three OpenCode persistence buckets (which would lose
  // user history / config across container runs).
  const which = spawnSync("sh", ["-c", "command -v script"], {
    encoding: "utf8",
  });
  if (which.status !== 0) {
    return; // skip on platforms without `script`.
  }
  const localWork = fs.mkdtempSync(path.join(os.tmpdir(), "harness-e2e-cwd-"));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-e2e-home-"));
  const xdgData = path.join(homeDir, ".local", "share");
  fs.mkdirSync(xdgData, { recursive: true });
  const r = spawnSync(
    "script",
    ["-qfec", `node ${CLI} -a opencode`, "/dev/null"],
    {
      cwd: localWork,
      env: {
        ...process.env,
        PATH: `${SHIM_DIR}:${process.env.PATH}`,
        HARNESS_IMAGE_TAG: "test-tag",
        HOME: homeDir,
        XDG_DATA_HOME: xdgData,
      },
      encoding: "utf8",
    },
  );
  assert.equal(r.status, 0, r.stderr);

  // All three host-side persistence buckets must be created under XDG,
  // keyed by the project identity UUID (issue #116).
  const projectId = readProjectId(localWork);
  assert.match(projectId, UUID_RE);
  for (const sub of ["config", "share", "state"]) {
    assert.equal(
      fs.existsSync(path.join(xdgData, "harness", projectId, "opencode", sub)),
      true,
      `XDG_DATA_HOME/harness/${projectId}/opencode/${sub}/ should be created in interactive mode`,
    );
  }

  // All three docker -v mounts must target the documented container paths.
  const cleaned = r.stdout.replace(/\r/g, "");
  const a = runtimeArgsAny(cleaned);
  assert.ok(a, `expected DOCKER_INVOKED line in: ${cleaned}`);
  const targets = [
    "/home/harness/.config/opencode",
    "/home/harness/.local/share/opencode",
    "/home/harness/.local/state/opencode",
  ];
  for (const t of targets) {
    assert.ok(
      a.some((arg) => arg.endsWith(`:${t}`)),
      `expected -v mount ending in :${t} in: ${a.join(" ")}`,
    );
  }
});

// ---- CWD normalization (XDG persistence) ----------------------------------

test("project identity: CWD under home persists under its uuid key", () => {
  const which = spawnSync("sh", ["-c", "command -v script"], {
    encoding: "utf8",
  });
  if (which.status !== 0) return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "harness-norm-"));
  const homeDir = path.join(tmp, "home");
  const projectDir = path.join(homeDir, "projects", "foo");
  fs.mkdirSync(projectDir, { recursive: true });
  const xdgData = path.join(tmp, "xdg-data");
  fs.mkdirSync(xdgData, { recursive: true });
  try {
    const r = spawnSync("script", ["-qfec", `node ${CLI}`, "/dev/null"], {
      cwd: projectDir,
      env: {
        ...process.env,
        PATH: `${SHIM_DIR}:${process.env.PATH}`,
        HARNESS_IMAGE_TAG: "test-tag",
        HOME: homeDir,
        XDG_DATA_HOME: xdgData,
      },
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    const projectId = readProjectId(projectDir);
    assert.match(projectId, UUID_RE, "marker must hold the project uuid");
    assert.equal(
      fs.existsSync(path.join(xdgData, "harness", projectId, "pi")),
      true,
      "persist dir should be at XDG_DATA_HOME/harness/<project-uuid>/pi/",
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("project identity: CWD is exactly home dir → persists under uuid", () => {
  const which = spawnSync("sh", ["-c", "command -v script"], {
    encoding: "utf8",
  });
  if (which.status !== 0) return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "harness-norm-home-"));
  const homeDir = path.join(tmp, "myhome");
  fs.mkdirSync(homeDir, { recursive: true });
  const xdgData = path.join(tmp, "xdg-data");
  fs.mkdirSync(xdgData, { recursive: true });
  try {
    // Running from $HOME is gated by the home-directory guard (issue #113);
    // pass --mount-entire-home to opt in and reach the persistence path that
    // exercises the _home normalization branch.
    const r = spawnSync(
      "script",
      ["-qfec", `node ${CLI} --mount-entire-home`, "/dev/null"],
      {
        cwd: homeDir,
        env: {
          ...process.env,
          PATH: `${SHIM_DIR}:${process.env.PATH}`,
          HARNESS_IMAGE_TAG: "test-tag",
          HOME: homeDir,
          XDG_DATA_HOME: xdgData,
        },
        encoding: "utf8",
      },
    );
    assert.equal(r.status, 0, r.stderr);
    const projectId = readProjectId(homeDir);
    assert.match(projectId, UUID_RE, "marker must hold the project uuid");
    assert.equal(
      fs.existsSync(path.join(xdgData, "harness", projectId, "pi")),
      true,
      "persist dir should be at XDG_DATA_HOME/harness/<project-uuid>/pi/",
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("project identity: CWD not under home persists under its uuid key", () => {
  const which = spawnSync("sh", ["-c", "command -v script"], {
    encoding: "utf8",
  });
  if (which.status !== 0) return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "harness-norm-abs-"));
  const sandboxDir = path.join(tmp, "tmp", "sandbox");
  fs.mkdirSync(sandboxDir, { recursive: true });
  const xdgData = path.join(tmp, "xdg-data");
  fs.mkdirSync(xdgData, { recursive: true });
  const fakeHome = path.join(tmp, "home");
  fs.mkdirSync(fakeHome, { recursive: true });
  try {
    const r = spawnSync("script", ["-qfec", `node ${CLI}`, "/dev/null"], {
      cwd: sandboxDir,
      env: {
        ...process.env,
        PATH: `${SHIM_DIR}:${process.env.PATH}`,
        HARNESS_IMAGE_TAG: "test-tag",
        HOME: fakeHome,
        XDG_DATA_HOME: xdgData,
      },
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(
      fs.existsSync(path.join(xdgData, "harness")),
      true,
      "harness root should exist in XDG_DATA_HOME",
    );
    // The CWD only gets the project identity marker — no legacy data dirs.
    assert.deepEqual(fs.readdirSync(path.join(sandboxDir, ".harness")), [
      "project-id",
    ]);
    assert.match(readProjectId(sandboxDir), UUID_RE);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---- Project identity semantics (issue #116) --------------------------------

// Shared PTY runner for the project-identity tests: same container-shim
// style as the interactive persistence tests above.
function ptyRun(cwd, homeDir, xdgData) {
  return spawnSync("script", ["-qfec", `node ${CLI}`, "/dev/null"], {
    cwd,
    env: {
      ...process.env,
      PATH: `${SHIM_DIR}:${process.env.PATH}`,
      HARNESS_IMAGE_TAG: "test-tag",
      HOME: homeDir,
      XDG_DATA_HOME: xdgData,
    },
    encoding: "utf8",
  });
}

function needsScript() {
  return (
    spawnSync("sh", ["-c", "command -v script"], { encoding: "utf8" })
      .status === 0
  );
}

test("project identity: renaming the workspace keeps the identity (same uuid key)", () => {
  if (!needsScript()) return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "harness-rename-"));
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(homeDir, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const xdgData = path.join(tmp, "xdg-data");
  fs.mkdirSync(xdgData, { recursive: true });
  try {
    const r1 = ptyRun(workDir, homeDir, xdgData);
    assert.equal(r1.status, 0, r1.stderr);
    const id1 = readProjectId(workDir);
    assert.match(id1, UUID_RE);
    assert.equal(
      fs.existsSync(path.join(xdgData, "harness", id1, "pi")),
      true,
      "first run should create the uuid-keyed persist dir",
    );

    // Rename the workspace: the marker moves with it, so the identity —
    // and therefore the persist dir — is unchanged.
    const renamed = path.join(homeDir, "renamed");
    fs.renameSync(workDir, renamed);
    const r2 = ptyRun(renamed, homeDir, xdgData);
    assert.equal(r2.status, 0, r2.stderr);
    assert.equal(
      readProjectId(renamed),
      id1,
      "renamed workspace must keep the same project uuid",
    );
    assert.equal(
      fs.existsSync(path.join(xdgData, "harness", id1, "pi")),
      true,
      "the same uuid-keyed persist dir must be reused after a rename",
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("project identity: recreating the workspace starts a fresh identity", () => {
  if (!needsScript()) return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "harness-recreate-"));
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(homeDir, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const xdgData = path.join(tmp, "xdg-data");
  fs.mkdirSync(xdgData, { recursive: true });
  try {
    const r1 = ptyRun(workDir, homeDir, xdgData);
    assert.equal(r1.status, 0, r1.stderr);
    const id1 = readProjectId(workDir);
    assert.match(id1, UUID_RE);

    // Delete and recreate the workspace: no marker → a new uuid is minted.
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.mkdirSync(workDir, { recursive: true });
    const r2 = ptyRun(workDir, homeDir, xdgData);
    assert.equal(r2.status, 0, r2.stderr);
    const id2 = readProjectId(workDir);
    assert.match(id2, UUID_RE);
    assert.notEqual(id2, id1, "recreated workspace must get a fresh uuid");
    assert.equal(
      fs.existsSync(path.join(xdgData, "harness", id2, "pi")),
      true,
      "the fresh uuid-keyed persist dir must be created",
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("project identity: legacy path-keyed persist dir migrates to the uuid key on first use", () => {
  if (!needsScript()) return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "harness-legacy-"));
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(homeDir, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const xdgData = path.join(tmp, "xdg-data");
  fs.mkdirSync(xdgData, { recursive: true });
  // Legacy layout (pre-#116): the path-derived key. With HOME=homeDir,
  // normalizeCwd(workDir) is "_work".
  const legacyDir = path.join(xdgData, "harness", "_work");
  fs.mkdirSync(path.join(legacyDir, "pi"), { recursive: true });
  fs.writeFileSync(path.join(legacyDir, "pi", "sentinel"), "keepme\n");
  try {
    const r = ptyRun(workDir, homeDir, xdgData);
    assert.equal(r.status, 0, r.stderr);
    const id = readProjectId(workDir);
    assert.match(id, UUID_RE);
    assert.equal(
      fs.existsSync(path.join(xdgData, "harness", id, "pi", "sentinel")),
      true,
      "legacy persistence data must move under the uuid key",
    );
    assert.equal(
      fs.existsSync(legacyDir),
      false,
      "the legacy path-keyed dir must be renamed away",
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("project identity: unwritable workspace falls back to the path key with a warning", () => {
  if (!needsScript()) return;
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    return; // chmod 0o500 cannot block root — skip rather than mislead
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "harness-unwrit-"));
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const xdgData = path.join(tmp, "xdg-data");
  fs.mkdirSync(xdgData, { recursive: true });
  fs.chmodSync(workDir, 0o500); // read/execute only — writes fail
  try {
    const r = ptyRun(workDir, tmp, xdgData);
    assert.equal(r.status, 0, r.stderr);
    const combined = r.stdout + r.stderr;
    assert.match(
      combined,
      /not writable[\s\S]*falling back to the path-based persistence key/,
      "should warn that the path-based key is used as a fallback",
    );
    assert.equal(
      fs.existsSync(path.join(workDir, ".harness")),
      false,
      "no project-id marker can be written in an unwritable workspace",
    );
    // With HOME=tmp, normalizeCwd(workDir) is "_work".
    assert.equal(
      fs.existsSync(path.join(xdgData, "harness", "_work", "pi")),
      true,
      "persist dir should use the legacy path-derived key",
    );
  } finally {
    fs.chmodSync(workDir, 0o700);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---- Mise mount tests ------------------------------------------------------

test("interactive mode creates mise dir and mounts it at /home/harness/.local/share/mise", () => {
  const which = spawnSync("sh", ["-c", "command -v script"], {
    encoding: "utf8",
  });
  if (which.status !== 0) return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "harness-mise-"));
  const xdgData = path.join(tmp, "xdg-data");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(xdgData, { recursive: true });
  try {
    const r = spawnSync("script", ["-qfec", `node ${CLI}`, "/dev/null"], {
      cwd: workDir,
      env: {
        ...process.env,
        PATH: `${SHIM_DIR}:${process.env.PATH}`,
        HARNESS_IMAGE_TAG: "test-tag",
        HOME: tmp,
        XDG_DATA_HOME: xdgData,
      },
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    // Verify mise data dir on host (keyed by the project identity uuid)
    const projectId = readProjectId(workDir);
    assert.match(projectId, UUID_RE);
    const miseDir = path.join(xdgData, "harness", projectId, "pi", "mise");
    assert.equal(
      fs.existsSync(miseDir),
      true,
      `mise dir should exist at ${miseDir}`,
    );
    // Verify mise state dir on host
    const miseStateDir = path.join(
      xdgData,
      "harness",
      projectId,
      "pi",
      "mise-state",
    );
    assert.equal(
      fs.existsSync(miseStateDir),
      true,
      `mise-state dir should exist at ${miseStateDir}`,
    );
    // Verify docker mounts
    const cleaned = r.stdout.replace(/\r/g, "");
    const a = runtimeArgsAny(cleaned);
    assert.ok(a, "expected DOCKER_INVOKED line");
    assert.ok(
      a.some((arg) => arg.endsWith(":/home/harness/.local/share/mise")),
      `expected mise data volume mount in: ${a.join(" ")}`,
    );
    assert.ok(
      a.some((arg) => arg.endsWith(":/home/harness/.local/state/mise")),
      `expected mise state volume mount in: ${a.join(" ")}`,
    );
    // Verify npm dir on host
    const npmDir = path.join(xdgData, "harness", projectId, "pi", "npm");
    assert.equal(
      fs.existsSync(npmDir),
      true,
      `npm dir should exist at ${npmDir}`,
    );
    assert.ok(
      a.some((arg) => arg.endsWith(":/home/harness/.local/share/npm")),
      `expected npm volume mount in: ${a.join(" ")}`,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ephemeral mode (-p) does NOT create mise dir or mount", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "harness-mise-eph-"));
  const xdgData = path.join(tmp, "xdg-data");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(xdgData, { recursive: true });
  try {
    const r = spawnSync("node", [CLI, "-p", "noop"], {
      cwd: workDir,
      env: {
        ...process.env,
        PATH: `${SHIM_DIR}:${process.env.PATH}`,
        HARNESS_IMAGE_TAG: "test-tag",
        HOME: tmp,
        XDG_DATA_HOME: xdgData,
      },
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(
      fs.existsSync(path.join(xdgData, "harness")),
      false,
      "no persist dirs should exist in ephemeral mode",
    );
    const a = runtimeArgsAny(r.stdout);
    assert.ok(a, "expected DOCKER_INVOKED line");
    assert.equal(
      a.some((arg) => arg.endsWith(":/home/harness/.local/share/mise")),
      false,
      "ephemeral mode must not mount mise data",
    );
    assert.equal(
      a.some((arg) => arg.endsWith(":/home/harness/.local/state/mise")),
      false,
      "ephemeral mode must not mount mise state",
    );
    assert.equal(
      a.some((arg) => arg.endsWith(":/home/harness/.local/share/npm")),
      false,
      "ephemeral mode must not mount npm",
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---- XDG_DATA_HOME override test -------------------------------------------

test("XDG_DATA_HOME override: persist dirs created at custom location", () => {
  const which = spawnSync("sh", ["-c", "command -v script"], {
    encoding: "utf8",
  });
  if (which.status !== 0) return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "harness-xdg-"));
  const customXdg = path.join(tmp, "custom-xdg");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(customXdg, { recursive: true });
  try {
    const r = spawnSync("script", ["-qfec", `node ${CLI}`, "/dev/null"], {
      cwd: workDir,
      env: {
        ...process.env,
        PATH: `${SHIM_DIR}:${process.env.PATH}`,
        HARNESS_IMAGE_TAG: "test-tag",
        HOME: tmp,
        XDG_DATA_HOME: customXdg,
      },
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(
      fs.existsSync(path.join(customXdg, "harness")),
      true,
      "harness root should exist under custom XDG_DATA_HOME",
    );
    const defaultXdg = path.join(tmp, ".local", "share");
    assert.equal(
      fs.existsSync(path.join(defaultXdg, "harness")),
      false,
      "no persist dir should exist under default ~/.local/share",
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---- No-.harness/ and deprecation tests ------------------------------------

test(".harness/ in the CWD holds only the project-id marker; persistence lives under XDG", () => {
  const which = spawnSync("sh", ["-c", "command -v script"], {
    encoding: "utf8",
  });
  if (which.status !== 0) return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "harness-no-dot-"));
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const xdgData = path.join(tmp, "xdg-data");
  fs.mkdirSync(xdgData, { recursive: true });
  try {
    const r = spawnSync("script", ["-qfec", `node ${CLI}`, "/dev/null"], {
      cwd: workDir,
      env: {
        ...process.env,
        PATH: `${SHIM_DIR}:${process.env.PATH}`,
        HARNESS_IMAGE_TAG: "test-tag",
        HOME: tmp,
        XDG_DATA_HOME: xdgData,
      },
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    // The CWD gets exactly one entry in .harness/: the project identity
    // marker. No legacy persistence data (agent/session dirs) is written.
    assert.deepEqual(fs.readdirSync(path.join(workDir, ".harness")), [
      "project-id",
    ]);
    assert.match(
      readProjectId(workDir),
      UUID_RE,
      "marker must hold the project uuid",
    );
    assert.equal(
      fs.existsSync(path.join(xdgData, "harness")),
      true,
      "persist data should exist under XDG_DATA_HOME",
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("deprecation warning fires when old .harness/ directory exists in CWD", () => {
  const which = spawnSync("sh", ["-c", "command -v script"], {
    encoding: "utf8",
  });
  if (which.status !== 0) return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "harness-deprecat-"));
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(path.join(workDir, ".harness", "pi"), { recursive: true });
  const xdgData = path.join(tmp, "xdg-data");
  fs.mkdirSync(xdgData, { recursive: true });
  try {
    const r = spawnSync("script", ["-qfec", `node ${CLI}`, "/dev/null"], {
      cwd: workDir,
      env: {
        ...process.env,
        PATH: `${SHIM_DIR}:${process.env.PATH}`,
        HARNESS_IMAGE_TAG: "test-tag",
        HOME: tmp,
        XDG_DATA_HOME: xdgData,
      },
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    // When using script (PTY), stderr is merged into stdout
    const combined = r.stdout + r.stderr;
    assert.match(
      combined,
      /found.*\.harness.*persistence data now lives at/,
      "should emit deprecation warning about old .harness/ directory",
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---- --help XDG documentation test -----------------------------------------

test("--help documents XDG_DATA_HOME and XDG_CACHE_HOME environment variables", () => {
  const r = runCli(["--help"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /XDG_DATA_HOME/);
  assert.match(r.stdout, /XDG_CACHE_HOME/);
  assert.match(r.stdout, /Environment variables:[\s\S]*XDG_DATA_HOME/);
  assert.match(r.stdout, /\$XDG_DATA_HOME\/harness/);
});
