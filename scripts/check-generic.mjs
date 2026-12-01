#!/usr/bin/env node
// Generic-source check (ADR 23): this public bridge is protocol plumbing
// only. It must not hard-code dashboard tool names or endpoint paths.
//
//   (a) every string literal containing "/api/" in src/**/*.ts is one of
//       the endpoints the bridge is allowed to know;
//   (b) no string literal in src/**/*.ts looks like a snake_case
//       identifier (the shape of a tool or argument name) unless it is a
//       protocol key from the wire contract below.
//
// The check of actual dashboard tool names runs in the private dashboard
// repo; no list of tool names is ever committed here.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = join(root, "src");

const ALLOWED_API_LITERALS = new Set([
  "/api/auth/mcp-me",
  "/api/mcp/tools",
  "/api/mcp/invoke/",
  "/api/mcp/",
]);

/** Wire-contract field names (C1–C4) the bridge may spell out. */
const ALLOWED_PROTOCOL_KEYS = new Set([
  "content_arg",
  "offset_arg",
  "total_arg",
  "final_arg",
  "upload_id_arg",
  "name_arg",
  "sha256_arg",
  "chunk_bytes",
  "max_bytes",
  "data_b64",
  "total_bytes",
  "file_name",
  "mime_type",
  "local_offset",
  "catalog_hash",
  "refresh_after_s",
  "invoke_path",
  "timeout_ms",
  "cost_hint",
  "device_allowlist",
  "tenant_id",
  "user_id",
  "error_code",
  "resource_link",
  "list_changed",
  "tool_error",
]);

const SNAKE_RE = /^[a-z][a-z0-9]*(_[a-z0-9]+)+$/;

function listTs(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...listTs(p));
    else if (name.endsWith(".ts") && !name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

function literalText(node) {
  if (
    ts.isStringLiteral(node) ||
    ts.isNoSubstitutionTemplateLiteral(node) ||
    node.kind === ts.SyntaxKind.TemplateHead ||
    node.kind === ts.SyntaxKind.TemplateMiddle ||
    node.kind === ts.SyntaxKind.TemplateTail
  ) {
    return node.text;
  }
  return undefined;
}

const problems = [];
for (const file of listTs(srcDir)) {
  const source = ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const visit = (node) => {
    const text = literalText(node);
    if (text !== undefined) {
      const where = () => {
        const { line, character } = source.getLineAndCharacterOfPosition(
          node.getStart(source),
        );
        return `${relative(root, file)}:${line + 1}:${character + 1}`;
      };
      if (text.includes("/api/") && !ALLOWED_API_LITERALS.has(text)) {
        problems.push(
          `${where()} endpoint literal not allowed: ${JSON.stringify(text)}`,
        );
      }
      if (SNAKE_RE.test(text) && !ALLOWED_PROTOCOL_KEYS.has(text)) {
        problems.push(
          `${where()} snake_case literal ${JSON.stringify(text)} (tool-like name; add it to the protocol allowlist only if it is a wire-contract key)`,
        );
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
}

if (problems.length > 0) {
  console.error("check-generic: the bridge must stay generic (ADR 23):");
  for (const p of problems) console.error("  " + p);
  process.exit(1);
}
console.error("check-generic: ok");
