/**
 * Test-only helpers: a minimal OpenAPI 3.0 schema validator for the keyword
 * subset present in `test/fixtures/github-openapi.subset.json`, plus operation
 * lookup. Not imported by the runtime package (`src/index.ts`); it lives under
 * `src/` only so `apps/fakes` tests can import it as `@sortie/github/testing/OpenApi`.
 *
 * Supported: `$ref` (local), `type` (incl. `integer`), `nullable`, `enum`,
 * `properties`, `required`, `additionalProperties` (boolean | schema), `items`,
 * `oneOf` (exactly one; `discriminator.mapping` honoured), `anyOf`, `allOf`,
 * `maxLength`, `maxItems`, `format` (`date-time`, `uri`, `email`, `int64`). Everything else (`title`,
 * `default`, …) is annotation-only and ignored.
 */

export type JsonSchema = { readonly [k: string]: unknown };

export interface OpenApiDocument {
  readonly openapi: string;
  readonly info: { readonly [k: string]: unknown };
  readonly paths: { readonly [path: string]: { readonly [method: string]: OpenApiOperation } };
  readonly components: { readonly schemas: { readonly [name: string]: JsonSchema } };
}

export interface OpenApiParameter {
  readonly name: string;
  readonly in: "path" | "query" | "header" | "cookie";
  readonly required?: boolean;
  readonly schema?: JsonSchema;
}

export interface OpenApiMedia {
  readonly schema?: JsonSchema;
  readonly examples?: { readonly [name: string]: { readonly value: unknown } };
}

export interface OpenApiOperation {
  readonly operationId: string;
  readonly parameters: ReadonlyArray<OpenApiParameter>;
  readonly requestBody?: { readonly required?: boolean; readonly content: { readonly [type: string]: OpenApiMedia } };
  readonly responses: {
    readonly [status: string]: { readonly content?: { readonly [type: string]: OpenApiMedia } };
  };
}

const KNOWN_KEYWORDS = new Set([
  "$ref",
  "type",
  "nullable",
  "enum",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "oneOf",
  "anyOf",
  "allOf",
  "discriminator",
  "format",
  "maxLength",
  "maxItems",
  // annotations
  "title",
  "default",
  "readOnly",
  "writeOnly",
  "deprecated",
]);

const isRecord = (v: unknown): v is { readonly [k: string]: unknown } =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const typeOf = (v: unknown): string =>
  v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v;

const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

const checkFormat = (format: unknown, value: unknown): string | undefined => {
  if (typeof value === "string") {
    if (format === "date-time" && !DATE_TIME.test(value)) return `not an RFC 3339 date-time: ${JSON.stringify(value)}`;
    if (format === "uri" && !URL.canParse(value)) return `not a URI: ${JSON.stringify(value)}`;
    if (format === "email" && !/^[^@\s]+@[^@\s]+$/.test(value)) return `not an email: ${JSON.stringify(value)}`;
  }
  if (format === "int64" && typeof value === "number" && !Number.isSafeInteger(value)) return "not an int64";
  return undefined;
};

export const resolveRef = (doc: OpenApiDocument, ref: string): JsonSchema => {
  const prefix = "#/components/schemas/";
  if (!ref.startsWith(prefix)) throw new Error(`unsupported $ref ${ref}`);
  const schema = doc.components.schemas[ref.slice(prefix.length)];
  if (!schema) throw new Error(`unresolved $ref ${ref}`);
  return schema;
};

/** Returns human-readable errors (empty ⇒ valid). */
export const validate = (doc: OpenApiDocument, schema: JsonSchema, value: unknown, at = "$"): string[] => {
  for (const k of Object.keys(schema)) {
    if (!KNOWN_KEYWORDS.has(k)) throw new Error(`validator does not support keyword "${k}" (at ${at})`);
  }
  if (typeof schema["$ref"] === "string") return validate(doc, resolveRef(doc, schema["$ref"]), value, at);
  // OpenAPI 3.0: null is valid only with `nullable: true` (a typeless
  // `allOf`/`oneOf` wrapper defers to its branches).
  if (value === null && schema["nullable"] === true) return [];
  if (value === null && "type" in schema) return [`${at}: null is not allowed`];

  const errors: string[] = [];
  const type = schema["type"];
  if (typeof type === "string") {
    const actual = typeOf(value);
    const ok = type === actual || (type === "number" && actual === "integer");
    if (!ok) return [`${at}: expected ${type}, got ${actual}`];
  }
  if (Array.isArray(schema["enum"]) && !schema["enum"].includes(value)) {
    errors.push(`${at}: ${JSON.stringify(value)} not in enum ${JSON.stringify(schema["enum"])}`);
  }
  const formatError = checkFormat(schema["format"], value);
  if (formatError) errors.push(`${at}: ${formatError}`);
  for (const [keyword, over] of [
    ["maxLength", typeof value === "string"],
    ["maxItems", Array.isArray(value)],
  ] as const) {
    const max = schema[keyword];
    if (over && typeof max === "number" && (value as string | unknown[]).length > max) errors.push(`${at}: over ${keyword} ${max}`);
  }

  if (isRecord(value)) {
    const properties = isRecord(schema["properties"]) ? (schema["properties"] as { readonly [k: string]: JsonSchema }) : undefined;
    if (Array.isArray(schema["required"])) {
      for (const key of schema["required"] as string[]) {
        if (!(key in value)) errors.push(`${at}: missing required property "${key}"`);
      }
    }
    for (const [key, v] of Object.entries(value)) {
      const propSchema = properties?.[key];
      if (propSchema) errors.push(...validate(doc, propSchema, v, `${at}.${key}`));
      else if (schema["additionalProperties"] === false) errors.push(`${at}: unexpected property "${key}"`);
      else if (isRecord(schema["additionalProperties"])) {
        errors.push(...validate(doc, schema["additionalProperties"] as JsonSchema, v, `${at}.${key}`));
      }
    }
  }
  if (Array.isArray(value) && isRecord(schema["items"])) {
    value.forEach((item, i) => errors.push(...validate(doc, schema["items"] as JsonSchema, item, `${at}[${i}]`)));
  }

  if (Array.isArray(schema["allOf"])) {
    for (const sub of schema["allOf"] as JsonSchema[]) errors.push(...validate(doc, sub, value, at));
  }
  if (Array.isArray(schema["anyOf"])) {
    const branches = (schema["anyOf"] as JsonSchema[]).map((sub) => validate(doc, sub, value, at));
    if (!branches.some((b) => b.length === 0)) {
      errors.push(`${at}: matches no anyOf branch (${branches.map((b) => b[0]).join(" | ")})`);
    }
  }
  if (Array.isArray(schema["oneOf"])) {
    const discriminator = schema["discriminator"];
    const mapping = isRecord(discriminator) && isRecord(discriminator["mapping"]) ? discriminator["mapping"] : undefined;
    const tag = isRecord(discriminator) && isRecord(value) ? value[String(discriminator["propertyName"])] : undefined;
    if (mapping && typeof tag === "string" && typeof mapping[tag] === "string") {
      errors.push(...validate(doc, { $ref: mapping[tag] }, value, at));
    } else {
      const branches = (schema["oneOf"] as JsonSchema[]).map((sub) => validate(doc, sub, value, at));
      const matching = branches.filter((b) => b.length === 0).length;
      if (matching !== 1) {
        errors.push(
          `${at}: must match exactly one oneOf branch, matched ${matching}` +
            (matching === 0 ? ` (${branches.map((b) => b.slice(0, 3).join("; ")).join(" | ")})` : ""),
        );
      }
    }
  }
  return errors;
};

// ---------------------------------------------------------------------------
// Operation lookup
// ---------------------------------------------------------------------------

export interface MatchedOperation {
  readonly template: string;
  readonly method: string;
  readonly operation: OpenApiOperation;
  readonly pathParams: { readonly [name: string]: string };
}

const templateRegex = (template: string) =>
  new RegExp(`^${template.replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace(/\{([^}]+)\}/g, "(?<$1>[^/]+)")}$`);

export const findOperation = (doc: OpenApiDocument, method: string, pathname: string): MatchedOperation | undefined => {
  const m = method.toLowerCase();
  // Prefer literal templates (`/user`) over parameterised ones.
  const templates = Object.keys(doc.paths).sort((a, b) => (a.match(/\{/g)?.length ?? 0) - (b.match(/\{/g)?.length ?? 0));
  for (const template of templates) {
    const operation = doc.paths[template]?.[m];
    if (!operation) continue;
    const match = templateRegex(template).exec(pathname);
    if (!match) continue;
    const pathParams: Record<string, string> = {};
    for (const [k, v] of Object.entries(match.groups ?? {})) pathParams[k] = decodeURIComponent(v);
    return { template, method: m, operation, pathParams };
  }
  return undefined;
};

/** JSON schema of the `application/json` response for `status`. */
export const responseSchema = (operation: OpenApiOperation, status: number): JsonSchema | undefined =>
  operation.responses[String(status)]?.content?.["application/json"]?.schema;

/** Validates a parsed response body against the operation's documented response. */
export const validateResponse = (
  doc: OpenApiDocument,
  method: string,
  pathname: string,
  status: number,
  body: unknown,
): string[] => {
  const op = findOperation(doc, method, pathname);
  if (!op) return [`${method} ${pathname}: no such operation in the spec subset`];
  if (!(String(status) in op.operation.responses)) {
    return [`${method} ${op.template}: status ${status} is not a documented response (${Object.keys(op.operation.responses).join(", ")})`];
  }
  const schema = responseSchema(op.operation, status);
  return schema ? validate(doc, schema, body, `${op.operation.operationId}[${status}]`) : [];
};

/** Loads the vendored subset (`test/fixtures/github-openapi.subset.json`). */
export const loadGitHubOpenApiSubset = async (): Promise<OpenApiDocument> => {
  const { readFile } = await import("node:fs/promises");
  const text = await readFile(new URL("../../test/fixtures/github-openapi.subset.json", import.meta.url), "utf8");
  return JSON.parse(text) as OpenApiDocument;
};
