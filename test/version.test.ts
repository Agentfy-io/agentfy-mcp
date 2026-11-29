import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PACKAGE_NAME, VERSION } from "../src/version.js";

const pkg = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as {
  name: string;
  version: string;
  engines: { node: string };
  dependencies: Record<string, string>;
  scripts: Record<string, string>;
};

test("src/version.ts matches package.json (run scripts/gen-version.mjs after a bump)", () => {
  assert.equal(VERSION, pkg.version);
  assert.equal(PACKAGE_NAME, pkg.name);
});

test("package metadata for 6.0.0", () => {
  assert.equal(pkg.version, "6.0.0");
  assert.equal(pkg.engines.node, ">=20.3.0");
  assert.equal(pkg.dependencies["@modelcontextprotocol/sdk"], "^1.32.2");
  assert.deepEqual(Object.keys(pkg.dependencies), [
    "@modelcontextprotocol/sdk",
  ]);
  assert.equal(pkg.scripts.prebuild, "node scripts/gen-version.mjs");
  assert.equal(
    pkg.scripts.test,
    "node --import tsx --test test/*.test.ts && node scripts/check-generic.mjs",
  );
  assert.equal(
    pkg.scripts.prepublishOnly,
    "npm run clean && npm run build && npm test",
  );
});
