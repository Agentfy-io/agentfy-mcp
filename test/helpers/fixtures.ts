// Loads the canonical wire fixtures (spec Appendix E) and expands their
// placeholders:
//   {{hash}}             C2 catalog_hash of E1's `data`
//   {{chunk:<o>:<len>}}  base64 of bytes [o, o+len) of the synthetic file
//                        whose byte i is i % 251
//   {{sha:<len>}}        sha256 hex of the synthetic file's first len bytes

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { catalogHash } from "./catalogues.js";

const FIXTURE_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "fixtures",
  "wire-v2",
);

export function syntheticBytes(len: number, offset = 0): Buffer {
  const buf = Buffer.alloc(len);
  for (let i = 0; i < len; i++) buf[i] = (offset + i) % 251;
  return buf;
}

function readRaw(name: string): unknown {
  return JSON.parse(readFileSync(join(FIXTURE_DIR, name), "utf8"));
}

/** E1's catalog_hash (the value `{{hash}}` expands to everywhere). */
export function fixtureCatalogHash(): string {
  const e1 = readRaw("catalogue-v2.json") as {
    response: {
      body: {
        data: {
          wire: { caps: unknown; invoke_path: unknown };
          instructions: unknown;
          tools: unknown;
        };
      };
    };
  };
  return catalogHash(e1.response.body.data);
}

function expand(value: unknown, hash: string): unknown {
  if (typeof value === "string") {
    if (value === "{{hash}}") return hash;
    const chunk = /^\{\{chunk:(\d+):(\d+)\}\}$/.exec(value);
    if (chunk)
      return syntheticBytes(Number(chunk[2]), Number(chunk[1])).toString(
        "base64",
      );
    const sha = /^\{\{sha:(\d+)\}\}$/.exec(value);
    if (sha)
      return createHash("sha256")
        .update(syntheticBytes(Number(sha[1])))
        .digest("hex");
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => expand(v, hash));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, expand(v, hash)]),
    );
  }
  return value;
}

/** A fixture file with every placeholder expanded. */
export function loadFixture<T = Record<string, unknown>>(name: string): T {
  return expand(readRaw(name), fixtureCatalogHash()) as T;
}
