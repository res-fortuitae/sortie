/**
 * Extracts the slice of GitHub's official REST OpenAPI description
 * (github/rest-api-description, `descriptions/api.github.com/api.github.com.json`)
 * that `@sortie/github` and the fake GitHub use, into a small vendored fixture:
 *
 *   bun packages/github/scripts/extract-openapi.ts <path/to/api.github.com.json>
 *
 * Output: packages/github/test/fixtures/github-openapi.subset.json
 *
 * - Only the operations in `OPERATIONS` are kept (parameters, requestBody,
 *   responses; `$ref`'d parameters/responses/examples are inlined).
 * - Component schemas reachable from them are copied (transitively) and kept as
 *   `#/components/schemas/*` refs (several are shared and large; inlining them
 *   would multiply the size).
 * - The description is versionless; per-version breaking changes ship as
 *   `x-github-breaking-changes` patches. We send `X-GitHub-Api-Version:
 *   GITHUB_API_VERSION`, so those patches (JSON merge-patch objects, or RFC 6902
 *   arrays) for that version are applied to the kept operations, schemas and
 *   examples before writing.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { GITHUB_API_VERSION } from "../src/GitHubLive.ts";

export const OPERATIONS: ReadonlyArray<readonly [path: string, method: string]> = [
  ["/repos/{owner}/{repo}/installation", "get"],
  ["/app/installations/{installation_id}/access_tokens", "post"],
  ["/user", "get"],
  ["/users/{username}", "get"],
  ["/repos/{owner}/{repo}/pulls", "get"],
  ["/repos/{owner}/{repo}/pulls", "post"],
  ["/repos/{owner}/{repo}/pulls/{pull_number}", "get"],
  ["/repos/{owner}/{repo}/issues/{issue_number}/comments", "get"],
  ["/repos/{owner}/{repo}/issues/{issue_number}/comments", "post"],
  ["/repos/{owner}/{repo}/issues/comments/{comment_id}", "patch"],
  ["/repos/{owner}/{repo}/issues/{issue_number}/reactions", "post"],
  ["/repos/{owner}/{repo}/issues/comments/{comment_id}/reactions", "post"],
  ["/repos/{owner}/{repo}/pulls/comments/{comment_id}/reactions", "post"],
  ["/repos/{owner}/{repo}/commits/{ref}/check-runs", "get"],
  ["/repos/{owner}/{repo}/check-runs", "post"],
  ["/repos/{owner}/{repo}/check-runs/{check_run_id}", "patch"],
];

/** Payloads of the webhooks the GitHub trigger reads. */
export const WEBHOOK_SCHEMAS: ReadonlyArray<string> = [
  "webhook-issue-comment-created",
  "webhook-issues-labeled",
  "webhook-pull-request-labeled",
  "webhook-pull-request-review-comment-created",
  "webhook-ping",
];

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Obj = { [k: string]: Json };

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const clone = <T>(v: T): T => structuredClone(v);

const mergePatch = (target: Json, patch: Json): Json => {
  if (!isObj(patch)) return clone(patch);
  const out: Obj = isObj(target) ? { ...target } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k];
    else out[k] = mergePatch(out[k] ?? null, v);
  }
  return out;
};

const jsonPatch = (target: Json, ops: Json[]): Json => {
  const doc = clone(target);
  for (const op of ops) {
    if (!isObj(op) || typeof op["path"] !== "string") throw new Error(`bad patch op ${JSON.stringify(op)}`);
    const parts = op["path"].split("/").slice(1).map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"));
    const last = parts.pop()!;
    let parent: Json = doc;
    for (const p of parts) parent = Array.isArray(parent) ? parent[Number(p)]! : (parent as Obj)[p]!;
    if (op["op"] === "remove") {
      if (Array.isArray(parent)) parent.splice(Number(last), 1);
      else delete (parent as Obj)[last];
    } else if (op["op"] === "add" || op["op"] === "replace") {
      if (Array.isArray(parent)) parent.splice(Number(last), op["op"] === "add" ? 0 : 1, op["value"]!);
      else (parent as Obj)[last] = op["value"]!;
    } else throw new Error(`unsupported patch op ${String(op["op"])}`);
  }
  return doc;
};

/** Applies (and strips) `x-github-breaking-changes` for `version`. */
const applyBreakingChanges = (node: Json, version: string): Json => {
  if (!isObj(node)) return node;
  const changes = node["x-github-breaking-changes"];
  let out: Json = { ...node };
  delete (out as Obj)["x-github-breaking-changes"];
  if (Array.isArray(changes)) {
    for (const change of changes) {
      if (!isObj(change) || change["version"] !== version) continue;
      const patch = change["patch"]!;
      out = Array.isArray(patch) ? jsonPatch(out, patch) : mergePatch(out, patch);
    }
  }
  return out;
};

/** Drops prose and per-field `example`s (response `examples` are kept). */
const DOC_KEYS = new Set(["description", "summary", "example", "x-github", "externalDocs"]);
const stripDocs = (node: Json, inNameMap = false): Json => {
  if (Array.isArray(node)) return node.map((n) => stripDocs(n));
  if (!isObj(node)) return node;
  const out: Obj = {};
  for (const [k, v] of Object.entries(node)) {
    // Under `properties` / `schemas` / `examples` keys are names, not keywords.
    if (!inNameMap && DOC_KEYS.has(k)) continue;
    const childIsNameMap = !inNameMap && (k === "properties" || k === "schemas" || k === "examples" || k === "paths");
    // Example payloads are data: keep them verbatim.
    out[k] = inNameMap && isObj(v) && "value" in v ? v : k === "value" && !inNameMap ? v : stripDocs(v, childIsNameMap);
  }
  return out;
};

export const extract = (spec: Obj, version: string = GITHUB_API_VERSION): Obj => {
  const components = spec["components"] as Obj;
  const resolveRef = (ref: string): Json => {
    const parts = ref.replace(/^#\//, "").split("/");
    let cur: Json = spec;
    for (const p of parts) cur = (cur as Obj)[p]!;
    if (cur === undefined) throw new Error(`unresolved ${ref}`);
    return cur;
  };

  const neededSchemas = new Set<string>();
  /** Inline non-schema refs; collect schema refs. */
  const walk = (node: Json): Json => {
    if (Array.isArray(node)) return node.map(walk);
    if (!isObj(node)) return node;
    const ref = node["$ref"];
    if (typeof ref === "string") {
      if (ref.startsWith("#/components/schemas/")) {
        neededSchemas.add(ref.slice("#/components/schemas/".length));
        return node;
      }
      return walk(applyBreakingChanges(clone(resolveRef(ref)), version));
    }
    const out: Obj = {};
    for (const [k, v] of Object.entries(node)) out[k] = walk(v);
    return out;
  };

  const paths: Obj = {};
  for (const [path, method] of OPERATIONS) {
    const op = (spec["paths"] as Obj)[path] as Obj | undefined;
    const operation = op?.[method];
    if (!operation) throw new Error(`operation ${method.toUpperCase()} ${path} not in description`);
    const patched = applyBreakingChanges(clone(operation), version) as Obj;
    const kept: Obj = {
      operationId: patched["operationId"]!,
      parameters: walk(patched["parameters"] ?? []),
      responses: walk(patched["responses"]!),
    };
    if (patched["requestBody"]) kept["requestBody"] = walk(patched["requestBody"]);
    paths[path] = { ...((paths[path] as Obj | undefined) ?? {}), [method]: kept };
  }

  for (const name of WEBHOOK_SCHEMAS) neededSchemas.add(name);
  const schemas: Obj = {};
  const queue = [...neededSchemas];
  while (queue.length > 0) {
    const name = queue.pop()!;
    if (name in schemas) continue;
    const raw = (components["schemas"] as Obj)[name];
    if (raw === undefined) throw new Error(`schema ${name} missing`);
    const before = new Set(neededSchemas);
    schemas[name] = walk(applyBreakingChanges(clone(raw), version));
    for (const n of neededSchemas) if (!before.has(n)) queue.push(n);
  }
  // Every dated version the description carries breaking-change patches for
  // (the baseline 2022-11-28 has none; it is the unpatched description).
  const versions = new Set<string>();
  const collect = (node: Json): void => {
    if (Array.isArray(node)) return node.forEach(collect);
    if (!isObj(node)) return;
    const changes = node["x-github-breaking-changes"];
    if (Array.isArray(changes)) for (const c of changes) if (isObj(c) && typeof c["version"] === "string") versions.add(c["version"]);
    Object.values(node).forEach(collect);
  };
  collect(spec);
  if (!versions.has(version)) throw new Error(`description has no breaking-change set for ${version}`);

  const sortedSchemas: Obj = {};
  for (const k of Object.keys(schemas).sort()) sortedSchemas[k] = schemas[k]!;

  return stripDocs({
    openapi: spec["openapi"]!,
    info: {
      title: (spec["info"] as Obj)["title"]!,
      version: (spec["info"] as Obj)["version"]!,
      "x-source": "https://github.com/github/rest-api-description/blob/main/descriptions/api.github.com/api.github.com.json",
      "x-github-api-version": version,
      "x-github-breaking-change-versions": [...versions].sort(),
      "x-extracted-by": "packages/github/scripts/extract-openapi.ts",
    },
    paths,
    components: { schemas: sortedSchemas },
  }) as Obj;
};

if (import.meta.main) {
  const input = process.argv[2];
  if (!input) {
    console.error("usage: bun packages/github/scripts/extract-openapi.ts <api.github.com.json>");
    process.exit(2);
  }
  const spec = JSON.parse(readFileSync(input, "utf8")) as Obj;
  const subset = extract(spec);
  const out = join(import.meta.dir, "..", "test", "fixtures", "github-openapi.subset.json");
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(subset, null, 1)}\n`);
  const schemaCount = Object.keys((subset["components"] as Obj)["schemas"] as Obj).length;
  console.log(`wrote ${out} (${schemaCount} schemas, ${Buffer.byteLength(JSON.stringify(subset))} bytes)`);
}
