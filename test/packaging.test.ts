// Distribution artefacts that users copy or run: the Docker image recipe,
// the example client configs and the npm file list.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

describe("Dockerfile (stdio only)", () => {
  const docker = read("Dockerfile");
  const instructions = docker
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"));

  test("node:22-alpine base images", () => {
    const froms = instructions.filter((l) => l.startsWith("FROM "));
    assert.ok(froms.length > 0);
    for (const f of froms) assert.match(f, /^FROM node:22-alpine\b/);
  });

  test('CMD ["node","dist/index.js"], no EXPOSE, no transport flags', () => {
    const cmds = instructions.filter((l) => l.startsWith("CMD "));
    assert.deepEqual(cmds, ['CMD ["node", "dist/index.js"]']);
    assert.ok(!instructions.some((l) => l.startsWith("EXPOSE")));
    assert.ok(!/--transport|--port|\bsse\b/i.test(instructions.join("\n")));
  });

  test("the build stage has what `npm run build` needs (prebuild script)", () => {
    assert.ok(instructions.includes("COPY scripts ./scripts"));
    assert.ok(instructions.includes("COPY src ./src"));
  });

  test("the production stage turns downloads off (they would stay in the container)", () => {
    const start = instructions.findIndex((l) =>
      /^FROM \S+ AS production$/i.test(l),
    );
    assert.ok(start >= 0, "a production stage");
    const end = instructions.findIndex(
      (l, i) => i > start && l.startsWith("FROM "),
    );
    const production = instructions.slice(
      start,
      end < 0 ? instructions.length : end,
    );
    assert.ok(production.includes("ENV AGENTFY_NO_DOWNLOAD=1"));
  });
});

describe("example client configs", () => {
  const dir = path.join(ROOT, "examples");
  const examples = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));

  test("there is a basic config and a local-files config", () => {
    assert.ok(examples.includes("claude-desktop-config.json"));
    const all = examples.map((f) => read(path.join("examples", f))).join("\n");
    assert.match(all, /AGENTFY_ALLOW_DIRS/);
  });

  for (const file of examples) {
    test(`${file}: npx without flags, settings in env`, () => {
      const cfg = JSON.parse(read(path.join("examples", file))) as {
        mcpServers: Record<
          string,
          { command: string; args: string[]; env: Record<string, string> }
        >;
      };
      const servers = Object.values(cfg.mcpServers);
      assert.ok(servers.length > 0);
      for (const s of servers) {
        assert.equal(s.command, "npx");
        assert.deepEqual(s.args, ["-y", "agentfy-mcp-server"]);
        assert.ok(s.env.DASHBOARD_URL?.startsWith("https://"));
        assert.ok(s.env.DASHBOARD_API_KEY);
      }
    });
  }
});

test("npm package files include the docs users need", () => {
  const pkg = JSON.parse(read("package.json")) as { files: string[] };
  for (const f of ["dist", "README.md", "CHANGELOG.md", "LICENSE", "examples"])
    assert.ok(pkg.files.includes(f), f);
  assert.ok(
    !pkg.files.some((f) => f.startsWith("src") || f.startsWith("test")),
  );
});
