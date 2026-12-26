// Unit tests for the project persistence key (issue #116).
//
// The persistence key used to be derived purely from the CWD string, so
// renaming a project directory and recreating it at the same path leaked the
// old project's persistence into the new one. The key now comes from a UUID
// marker file (<workspace>/.harness/project-id), with a path-based fallback
// when the directory is not writable and a rename-migration for existing
// installs persisted under the old path-derived key.
//
// These tests run the real CLI (`harness desktop` keeps persistence on even
// without a TTY) against docker/container shims — like the e2e suite, but
// self-contained and scoped to the persistence key behaviour.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);
const CLI = path.join(REPO_ROOT, "bin", "harness.js");
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// The gate runs `tsc --noEmit` (no emit) and never `pnpm build`, so make sure
// the CLI on disk matches src/harness.ts before spawning it.
function ensureBuilt() {
  let stale = true;
  try {
    stale =
      fs.statSync(CLI).mtimeMs <
      fs.statSync(path.join(REPO_ROOT, "src", "harness.ts")).mtimeMs;
  } catch {
    stale = true;
  }
  if (!stale) return;
  const tscBin = path.join(
    REPO_ROOT,
    "node_modules",
    "typescript",
    "bin",
    "tsc",
  );
  const build = fs.existsSync(tscBin)
    ? spawnSync(process.execPath, [tscBin], {
        cwd: REPO_ROOT,
        encoding: "utf8",
      })
    : spawnSync("pnpm", ["exec", "tsc"], { cwd: REPO_ROOT, encoding: "utf8" });
  if (build.status !== 0) {
    throw new Error(`tsc build failed: ${build.stderr}`);
  }
  // Mirror the rest of `pnpm build`; shim-based runs never read the profiles,
  // but keep bin/ identical to a real build anyway.
  try {
    fs.cpSync(
      path.join(REPO_ROOT, "src", "seccomp-profiles"),
      path.join(REPO_ROOT, "bin", "seccomp-profiles"),
      { recursive: true },
    );
  } catch {
    // best effort
  }
}
ensureBuilt();

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "harness-unit-pk-"));
const SHIM_DIR = path.join(TMP, "shim");
fs.mkdirSync(SHIM_DIR, { recursive: true });
for (const [name, marker] of [
  ["docker", "DOCKER_INVOKED"],
  ["container", "CONTAINER_INVOKED"],
]) {
  fs.writeFileSync(
    path.join(SHIM_DIR, name),
    `#!/usr/bin/env bash\necho "${marker} $*"\nexit 0\n`,
    { mode: 0o755 },
  );
}
after(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

function runDesktop(workDir, homeDir, xdgData) {
  return spawnSync("node", [CLI, "desktop"], {
    cwd: workDir,
    env: {
      ...process.env,
      PATH: `${SHIM_DIR}:${process.env.PATH}`,
      // Skip cosign verification; no real network call must happen here.
      HARNESS_IMAGE_TAG: "test-tag",
      HOME: homeDir,
      XDG_DATA_HOME: xdgData,
    },
    encoding: "utf8",
  });
}

function newProject() {
  const homeDir = fs.mkdtempSync(path.join(TMP, "home-"));
  const xdgData = path.join(homeDir, ".local", "share");
  fs.mkdirSync(xdgData, { recursive: true });
  const workDir = fs.mkdtempSync(path.join(TMP, "work-"));
  return { homeDir, xdgData, workDir };
}

// Mirror of normalizeCwd() for computing the legacy path-derived key.
function legacyKey(cwd, home) {
  let normalized = cwd.startsWith(home) ? cwd.slice(home.length) : cwd;
  normalized = normalized.replace(/\//g, "_");
  return normalized === "" ? "_home" : normalized;
}

function markerPath(workDir) {
  return path.join(workDir, ".harness", "project-id");
}

function readMarker(workDir) {
  return fs.readFileSync(markerPath(workDir), "utf8").trim();
}

test("same directory: stable uuid key, 0600 marker without the path", () => {
  const { homeDir, xdgData, workDir } = newProject();

  const r1 = runDesktop(workDir, homeDir, xdgData);
  assert.equal(r1.status, 0, r1.stderr);
  const id1 = readMarker(workDir);
  assert.match(id1, UUID_RE);
  assert.equal(
    id1.includes(workDir),
    false,
    "marker file must never contain the path",
  );
  assert.equal(id1.includes("/"), false);
  assert.equal(
    fs.statSync(markerPath(workDir)).mode & 0o777,
    0o600,
    "marker file must be read-write for the owner only",
  );
  assert.equal(
    fs.existsSync(path.join(xdgData, "harness", id1, "hermes")),
    true,
    "persistence dir must use the marker uuid as key",
  );

  const r2 = runDesktop(workDir, homeDir, xdgData);
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(readMarker(workDir), id1, "key must be stable across runs");
  assert.deepEqual(fs.readdirSync(path.join(xdgData, "harness")), [id1]);
});

test("renamed directory keeps its identity (marker moves with it)", () => {
  const { homeDir, xdgData, workDir } = newProject();

  const r1 = runDesktop(workDir, homeDir, xdgData);
  assert.equal(r1.status, 0, r1.stderr);
  const id1 = readMarker(workDir);

  const renamed = `${workDir}-renamed`;
  fs.renameSync(workDir, renamed);
  const r2 = runDesktop(renamed, homeDir, xdgData);
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(
    readMarker(renamed),
    id1,
    "renamed project must reuse the same uuid",
  );
  assert.deepEqual(
    fs.readdirSync(path.join(xdgData, "harness")),
    [id1],
    "renamed project must keep persisting into the same persistence dir",
  );
});

test("recreated directory gets a fresh identity", () => {
  const { homeDir, xdgData, workDir } = newProject();

  const r1 = runDesktop(workDir, homeDir, xdgData);
  assert.equal(r1.status, 0, r1.stderr);
  const id1 = readMarker(workDir);

  // The issue repro: rename the project away and recreate it at the same path.
  fs.renameSync(workDir, `${workDir}-old`);
  fs.mkdirSync(workDir);
  const r2 = runDesktop(workDir, homeDir, xdgData);
  assert.equal(r2.status, 0, r2.stderr);
  const id2 = readMarker(workDir);
  assert.notEqual(id2, id1, "recreated project must get a fresh uuid");
  assert.deepEqual(
    fs.readdirSync(path.join(xdgData, "harness")).sort(),
    [id1, id2].sort(),
  );
});

test("migration: existing path-keyed persistence data is preserved", () => {
  const { homeDir, xdgData, workDir } = newProject();

  // Simulate an install that persisted under the old path-derived key.
  const legacyDir = path.join(xdgData, "harness", legacyKey(workDir, homeDir));
  fs.mkdirSync(path.join(legacyDir, "hermes"), { recursive: true });
  fs.writeFileSync(path.join(legacyDir, "hermes", "session.json"), "keepme");
  fs.mkdirSync(path.join(legacyDir, "xdg_config"));
  fs.writeFileSync(
    path.join(legacyDir, "xdg_config", "gitconfig"),
    "keepme-too",
  );

  const r = runDesktop(workDir, homeDir, xdgData);
  assert.equal(r.status, 0, r.stderr);

  const id = readMarker(workDir);
  assert.match(id, UUID_RE);
  assert.equal(
    fs.readFileSync(
      path.join(xdgData, "harness", id, "hermes", "session.json"),
      "utf8",
    ),
    "keepme",
    "per-agent persistence data must survive the migration",
  );
  assert.equal(
    fs.readFileSync(
      path.join(xdgData, "harness", id, "xdg_config", "gitconfig"),
      "utf8",
    ),
    "keepme-too",
    "project-level xdg_config must survive the migration",
  );
  assert.equal(
    fs.existsSync(legacyDir),
    false,
    "legacy path-keyed dir must be renamed to the uuid key",
  );
  assert.deepEqual(fs.readdirSync(path.join(xdgData, "harness")), [id]);
});

test("unwritable directory falls back to the path-based key with a warning", () => {
  const { homeDir, xdgData, workDir } = newProject();
  fs.chmodSync(workDir, 0o500);
  try {
    const r = runDesktop(workDir, homeDir, xdgData);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /WARNING/, "fallback must warn");
    assert.match(r.stderr, /not writable/);
    assert.equal(
      fs.existsSync(markerPath(workDir)),
      false,
      "no marker can be written in an unwritable directory",
    );
    assert.equal(
      fs.existsSync(
        path.join(xdgData, "harness", legacyKey(workDir, homeDir), "hermes"),
      ),
      true,
      "persistence must fall back to the legacy path-derived key",
    );
  } finally {
    fs.chmodSync(workDir, 0o700);
  }
});
