import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
// Behavior-matrix tests for entrypoint-freehand.sh — the config seeding
// the freehand variant performs on every container start. Each test names
// the property it locks; the matrix is the entrypoint's contract: local
// mode copies the LM Studio seed into a fresh home and never rewrites an
// existing config; cloud mode seeds the first provider key present in a
// fixed order (OPENAI wins), FREEHAND_PROVIDER (protocol passthrough or
// one of the three seeded services) overrides the sniff, an unknown
// provider hard-errors before anything is written, a byte-identical
// untouched local seed is replaced so local->cloud switches work while
// genuine user edits are never clobbered, the GLM/GOOGLE key aliases are
// exported on every cloud run (not only when seeding), a fresh home is
// created mode 0700 (freehand's #412 posture) regardless of umask, and
// the personal-skills bridge symlinks the harness skills mount without
// clobbering a real ~/.freehand/skills or leaving a dangling link
// unreplaced. The entrypoint's input paths are overridden to a scratch
// tree via HARNESS_* env vars (production paths are the defaults), so
// the script under test is the real one, unmodified.
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "..", "..", "entrypoint-freehand.sh");
const REPO_LOCAL_SEED = path.join(
  HERE,
  "..",
  "..",
  "freehand",
  "local-config.json",
);

// mkdir -m applies mode & ~umask; fix the umask so the 0700 assertion is
// deterministic on any host. The child inherits this process's umask.
process.umask(0o022);

// Seed values the entrypoint writes — a fixture mirroring
// /etc/harness/freehand-services.json, which the image build generates
// from the installed freehand package's own SERVICES table (the values'
// only home). The fixture is test data for the entrypoint's reading and
// flattening logic; upstream drift is caught where it belongs, at image
// build (the generation RUN fails loudly), not here.
const SERVICES_FIXTURE = {
  openai: { provider: "openai-responses", api_key_env: "OPENAI_API_KEY" },
  anthropic: {
    provider: "anthropic",
    api_key_env: "ANTHROPIC_API_KEY",
    model: "fixture",
  },
  openrouter: {
    provider: "openai-chat",
    api_base: "https://openrouter.ai/api/v1",
    api_key_env: "OPENROUTER_API_KEY",
    model: "anthropic/claude-opus-5.5",
  },
  zai: {
    provider: "openai-chat",
    api_base: "https://api.z.ai/api/paas/v4",
    api_key_env: "ZAI_API_KEY",
    model: "glm-5.3",
  },
  gemini: {
    provider: "openai-chat",
    api_base: "https://generativelanguage.googleapis.com/v1beta/openai",
    api_key_env: "GEMINI_API_KEY",
    model: "gemini-4-neon",
  },
};
const OPENAI_SEED = SERVICES_FIXTURE.openai;
const ANTHROPIC_SEED = SERVICES_FIXTURE.anthropic;
const OPENROUTER_SEED = SERVICES_FIXTURE.openrouter;
const ZAI_SEED = SERVICES_FIXTURE.zai;
const GEMINI_SEED = SERVICES_FIXTURE.gemini;

// A fresh scratch tree per case: stub setup-env (the real one only routes
// git config), a copy of the repo's local seed, an empty home, and a
// skills source fixture. Returns the path overrides the entrypoint takes.
function freshRoot() {
  const root = mkdtempSync(path.join(tmpdir(), "freehand-ep-"));
  const etc = path.join(root, "etc");
  const home = path.join(root, "home");
  const skills = path.join(root, "skills");
  mkdirSync(etc);
  // home is deliberately NOT created here: a fresh home must be created by
  // the entrypoint itself (mode 0700), so only tests that pre-populate it
  // mkdir it themselves.
  mkdirSync(path.join(skills, "demo-skill"), { recursive: true });
  writeFileSync(path.join(etc, "setup-env.sh"), "# test stub\n");
  writeFileSync(
    path.join(etc, "freehand-local.json"),
    readFileSync(REPO_LOCAL_SEED, "utf8"),
  );
  writeFileSync(
    path.join(etc, "freehand-services.json"),
    JSON.stringify(SERVICES_FIXTURE, null, 2),
  );
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  writeFileSync(
    path.join(bin, "jq"),
    '#!/usr/bin/env node\nconst fs=require("fs"); const name=process.argv[process.argv.indexOf("--arg")+2]; const data=JSON.parse(fs.readFileSync(process.argv.at(-1),"utf8")); if(data[name]) process.stdout.write(JSON.stringify(data[name])); else process.exit(1);\n',
    { mode: 0o755 },
  );
  writeFileSync(path.join(skills, "demo-skill", "SKILL.md"), "# demo\n");
  return {
    root,
    etc,
    home,
    skills,
    config: path.join(home, "config.json"),
    services: path.join(etc, "freehand-services.json"),
    overrides: {
      HARNESS_SETUP_ENV: path.join(etc, "setup-env.sh"),
      HARNESS_FREEHAND_HOME: home,
      HARNESS_FREEHAND_LOCAL_SEED: path.join(etc, "freehand-local.json"),
      HARNESS_FREEHAND_SERVICES: path.join(etc, "freehand-services.json"),
      HARNESS_AGENTS_SKILLS_SRC: skills,
    },
  };
}

// Runs the real entrypoint against a scratch tree. `env` is the complete
// case environment — nothing leaks from the host (a dev machine with
// OPENAI_API_KEY exported must not change what a case exercises). The
// entrypoint execs `args` as its command; `true` for pure side effects,
// `printenv VAR` to observe exported variables.
function run(t, env = {}, args = ["true"]) {
  return execFileP("bash", [SCRIPT, ...args], {
    env: {
      PATH: `${path.join(t.root, "bin")}:${process.env.PATH}`,
      ...t.overrides,
      ...env,
    },
  });
}

function readConfig(t) {
  return JSON.parse(readFileSync(t.config, "utf8"));
}

// After the case: drop the scratch tree.
function cleanup(t) {
  rmSync(t.root, { recursive: true, force: true });
}

test("local mode: fresh home gets a byte-identical copy of the local seed", async () => {
  const t = freshRoot();
  try {
    await run(t);
    assert.equal(
      readFileSync(t.config, "utf8"),
      readFileSync(REPO_LOCAL_SEED, "utf8"),
    );
  } finally {
    cleanup(t);
  }
});

test("local mode: a fresh home is created mode 0700 (freehand #412 posture) under umask 022", async () => {
  const t = freshRoot();
  try {
    await run(t);
    assert.equal(lstatSync(t.home).mode & 0o777, 0o700);
  } finally {
    cleanup(t);
  }
});

test("local mode: an existing user config is never rewritten", async () => {
  const t = freshRoot();
  try {
    mkdirSync(t.home);
    const user = '{"provider": "openai-chat", "api_base": "http://x"}';
    writeFileSync(t.config, user);
    await run(t);
    assert.equal(readFileSync(t.config, "utf8"), user);
  } finally {
    cleanup(t);
  }
});

test("cloud mode: fresh home with no provider keys writes nothing", async () => {
  const t = freshRoot();
  try {
    await run(t, { HARNESS_CLOUD_MODE: "1" });
    assert.equal(existsSync(t.config), false);
  } finally {
    cleanup(t);
  }
});

test("cloud mode: OPENAI_API_KEY seeds the default provider", async () => {
  const t = freshRoot();
  try {
    await run(t, { HARNESS_CLOUD_MODE: "1", OPENAI_API_KEY: "k" });
    assert.deepEqual(readConfig(t), OPENAI_SEED);
  } finally {
    cleanup(t);
  }
});

test("cloud mode: ANTHROPIC_API_KEY seeds the anthropic protocol", async () => {
  const t = freshRoot();
  try {
    await run(t, { HARNESS_CLOUD_MODE: "1", ANTHROPIC_API_KEY: "k" });
    assert.deepEqual(readConfig(t), ANTHROPIC_SEED);
  } finally {
    cleanup(t);
  }
});

test("cloud mode: OPENROUTER_API_KEY seeds the openrouter preset", async () => {
  const t = freshRoot();
  try {
    await run(t, { HARNESS_CLOUD_MODE: "1", OPENROUTER_API_KEY: "k" });
    assert.deepEqual(readConfig(t), OPENROUTER_SEED);
  } finally {
    cleanup(t);
  }
});

test("cloud mode: ZAI_API_KEY seeds the zai preset", async () => {
  const t = freshRoot();
  try {
    await run(t, { HARNESS_CLOUD_MODE: "1", ZAI_API_KEY: "k" });
    assert.deepEqual(readConfig(t), ZAI_SEED);
  } finally {
    cleanup(t);
  }
});

test("cloud mode: GEMINI_API_KEY seeds the gemini preset", async () => {
  const t = freshRoot();
  try {
    await run(t, { HARNESS_CLOUD_MODE: "1", GEMINI_API_KEY: "k" });
    assert.deepEqual(readConfig(t), GEMINI_SEED);
  } finally {
    cleanup(t);
  }
});

test("cloud mode: GLM_API_KEY alias seeds the zai preset via ZAI_API_KEY", async () => {
  const t = freshRoot();
  try {
    await run(t, { HARNESS_CLOUD_MODE: "1", GLM_API_KEY: "k" });
    assert.deepEqual(readConfig(t), ZAI_SEED);
  } finally {
    cleanup(t);
  }
});

test("cloud mode: GOOGLE_API_KEY alias seeds the gemini preset via GEMINI_API_KEY", async () => {
  const t = freshRoot();
  try {
    await run(t, { HARNESS_CLOUD_MODE: "1", GOOGLE_API_KEY: "k" });
    assert.deepEqual(readConfig(t), GEMINI_SEED);
  } finally {
    cleanup(t);
  }
});

test("cloud mode: the GLM alias is exported even when no seed is written (custom config stands)", async () => {
  const t = freshRoot();
  try {
    mkdirSync(t.home);
    writeFileSync(
      t.config,
      '{"provider": "openai-chat", "api_key_env": "ZAI_API_KEY"}',
    );
    const { stdout } = await run(
      t,
      { HARNESS_CLOUD_MODE: "1", GLM_API_KEY: "glm-key" },
      ["printenv", "ZAI_API_KEY"],
    );
    assert.equal(stdout, "glm-key\n");
  } finally {
    cleanup(t);
  }
});

test("cloud mode: an explicit ZAI_API_KEY wins over the GLM alias", async () => {
  const t = freshRoot();
  try {
    const { stdout } = await run(
      t,
      {
        HARNESS_CLOUD_MODE: "1",
        GLM_API_KEY: "glm-key",
        ZAI_API_KEY: "zai-key",
      },
      ["printenv", "ZAI_API_KEY"],
    );
    assert.equal(stdout, "zai-key\n");
  } finally {
    cleanup(t);
  }
});

test("cloud mode: FREEHAND_PROVIDER=zai beats a sniffed OPENAI key", async () => {
  const t = freshRoot();
  try {
    await run(t, {
      HARNESS_CLOUD_MODE: "1",
      FREEHAND_PROVIDER: "zai",
      OPENAI_API_KEY: "k",
    });
    assert.deepEqual(readConfig(t), ZAI_SEED);
  } finally {
    cleanup(t);
  }
});

test("cloud mode: FREEHAND_PROVIDER passes a raw protocol name straight through", async () => {
  const t = freshRoot();
  try {
    await run(t, { HARNESS_CLOUD_MODE: "1", FREEHAND_PROVIDER: "openai-chat" });
    assert.deepEqual(readConfig(t), { provider: "openai-chat" });
  } finally {
    cleanup(t);
  }
});

test("cloud mode: an unknown FREEHAND_PROVIDER hard-errors and writes nothing", async () => {
  const t = freshRoot();
  try {
    await assert.rejects(
      run(t, { HARNESS_CLOUD_MODE: "1", FREEHAND_PROVIDER: "deepseek" }),
      (err) =>
        err.code === 1 &&
        /FREEHAND_PROVIDER='deepseek'/.test(err.stderr) &&
        !existsSync(t.config),
    );
  } finally {
    cleanup(t);
  }
});

test("cloud mode: a byte-identical untouched local seed is replaced (local->cloud switch)", async () => {
  const t = freshRoot();
  try {
    mkdirSync(t.home);
    writeFileSync(t.config, readFileSync(REPO_LOCAL_SEED, "utf8"));
    await run(t, { HARNESS_CLOUD_MODE: "1", OPENAI_API_KEY: "k" });
    assert.deepEqual(readConfig(t), OPENAI_SEED);
  } finally {
    cleanup(t);
  }
});

test("cloud mode: a user-edited config is never clobbered, even with keys present", async () => {
  const t = freshRoot();
  try {
    mkdirSync(t.home);
    const user =
      '{"provider": "openai-chat", "api_base": "http://x", "edited": true}';
    writeFileSync(t.config, user);
    await run(t, { HARNESS_CLOUD_MODE: "1", OPENAI_API_KEY: "k" });
    assert.equal(readFileSync(t.config, "utf8"), user);
  } finally {
    cleanup(t);
  }
});

test("cloud mode: an untouched local seed with no provider keys stays as the local seed", async () => {
  const t = freshRoot();
  try {
    mkdirSync(t.home);
    writeFileSync(t.config, readFileSync(REPO_LOCAL_SEED, "utf8"));
    await run(t, { HARNESS_CLOUD_MODE: "1" });
    assert.equal(
      readFileSync(t.config, "utf8"),
      readFileSync(REPO_LOCAL_SEED, "utf8"),
    );
  } finally {
    cleanup(t);
  }
});

test("key aliases: the GLM and GOOGLE aliases export in local mode too (a cloud-seeded config survives -e --local)", async () => {
  const t = freshRoot();
  try {
    mkdirSync(t.home);
    writeFileSync(
      t.config,
      '{"provider": "openai-chat", "api_key_env": "ZAI_API_KEY", "api_base": "https://api.z.ai/api/paas/v4"}',
    );
    const zai = await run(t, { GLM_API_KEY: "glm-key" }, [
      "printenv",
      "ZAI_API_KEY",
    ]);
    assert.equal(zai.stdout, "glm-key\n");
    // The config is a user edit: local mode must not rewrite it either.
    assert.equal(
      readFileSync(t.config, "utf8"),
      '{"provider": "openai-chat", "api_key_env": "ZAI_API_KEY", "api_base": "https://api.z.ai/api/paas/v4"}',
    );
    const gemini = await run(t, { GOOGLE_API_KEY: "google-key" }, [
      "printenv",
      "GEMINI_API_KEY",
    ]);
    assert.equal(gemini.stdout, "google-key\n");
  } finally {
    cleanup(t);
  }
});

test("skills bridge: a fresh home gets a symlink to the skills source", async () => {
  const t = freshRoot();
  try {
    await run(t);
    const link = path.join(t.home, "skills");
    assert.equal(lstatSync(link).isSymbolicLink(), true);
    assert.equal(realpathSync(link), realpathSync(t.skills));
  } finally {
    cleanup(t);
  }
});

test("skills bridge: a real user skills directory is never replaced", async () => {
  const t = freshRoot();
  try {
    mkdirSync(t.home);
    const own = path.join(t.home, "skills");
    mkdirSync(own);
    writeFileSync(path.join(own, "SKILL.md"), "# mine\n");
    await run(t);
    assert.equal(lstatSync(own).isSymbolicLink(), false);
    assert.equal(readFileSync(path.join(own, "SKILL.md"), "utf8"), "# mine\n");
  } finally {
    cleanup(t);
  }
});

test("skills bridge: a dangling symlink left by a --no-skills run is replaced", async () => {
  const t = freshRoot();
  try {
    mkdirSync(t.home);
    const link = path.join(t.home, "skills");
    symlinkSync("/nonexistent/skills", link);
    await run(t);
    assert.equal(lstatSync(link).isSymbolicLink(), true);
    assert.equal(realpathSync(link), realpathSync(t.skills));
  } finally {
    cleanup(t);
  }
});

test("skills bridge: no skills source means no bridge", async () => {
  const t = freshRoot();
  try {
    rmSync(t.skills, { recursive: true });
    await run(t);
    assert.equal(existsSync(path.join(t.home, "skills")), false);
  } finally {
    cleanup(t);
  }
});

test("services file: a missing file hard-errors when a seed would be written, and writes nothing", async () => {
  const t = freshRoot();
  try {
    rmSync(t.services);
    await assert.rejects(
      run(t, { HARNESS_CLOUD_MODE: "1", OPENAI_API_KEY: "k" }),
      (err) =>
        err.code === 1 &&
        /no 'openai' preset/.test(err.stderr) &&
        !existsSync(t.config),
    );
  } finally {
    cleanup(t);
  }
});

test("services file: a missing preset for a requested service hard-errors", async () => {
  const t = freshRoot();
  try {
    const { openai, anthropic, openrouter, gemini } = SERVICES_FIXTURE;
    writeFileSync(
      t.services,
      JSON.stringify({ openai, anthropic, openrouter, gemini }),
    );
    await assert.rejects(
      run(t, { HARNESS_CLOUD_MODE: "1", FREEHAND_PROVIDER: "zai" }),
      (err) =>
        err.code === 1 &&
        /no 'zai' preset/.test(err.stderr) &&
        !existsSync(t.config),
    );
  } finally {
    cleanup(t);
  }
});

test("services file: absent is fine when no seed would be written", async () => {
  const t = freshRoot();
  try {
    rmSync(t.services);
    await run(t, { HARNESS_CLOUD_MODE: "1" });
    assert.equal(existsSync(t.config), false);
  } finally {
    cleanup(t);
  }
});
