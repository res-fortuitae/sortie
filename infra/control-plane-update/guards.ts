/**
 * Pure decisions of the control-plane update: what is live, what a new version must preserve, and when it
 * may take traffic. Nothing here reads a file or the network, and nothing returns a binding's value.
 */

export interface Deployment {
  readonly versions: ReadonlyArray<{ readonly versionId: string; readonly percentage: number }>;
}

/** The only version taking traffic. Anything else (a split rollout, nothing deployed) refuses. */
export const soleLiveVersion = (deployments: ReadonlyArray<Deployment>): string => {
  const live = deployments[0]?.versions ?? [];
  const [only] = live;
  if (live.length !== 1 || only === undefined || only.percentage !== 100) {
    throw new Error("the newest deployment is not a single version at 100%: finish or roll back that rollout first");
  }
  return only.versionId;
};

/** `inherit` resolves against the latest uploaded version, so that must be the one serving traffic. */
export const assertLatestIsLive = (latest: string | undefined, live: string): void => {
  if (latest !== live) throw new Error("the latest uploaded version is not the live one: inherited bindings would come from the wrong version");
};

/** A normal rollout targets the latest upload; a rollback starts from the latest upload already being live. */
export const assertLatestForDeploy = (latest: string | undefined, live: string, target: string, rollback: boolean): void => {
  if (latest !== (rollback ? live : target)) {
    throw new Error("another upload happened since this rollout was prepared; inspect the versions before deploying");
  }
};

export interface BindingShape {
  readonly name: string;
  readonly type: string;
}

/** Names and types only: a binding's value may be a secret. */
export const bindingShapes = (bindings: unknown): ReadonlyArray<BindingShape> => {
  if (!Array.isArray(bindings)) throw new Error("the version lists no bindings");
  return bindings.map((binding): BindingShape => {
    const { name, type } = (binding ?? {}) as { name?: unknown; type?: unknown };
    if (typeof name !== "string" || typeof type !== "string") throw new Error("a binding has no name or type");
    return { name, type };
  });
};

/** The one plain-text value this tool reads, e.g. `ALCHEMY_STAGE`. Never call it with another name. */
export const plainTextValue = (bindings: unknown, name: "ALCHEMY_STACK_NAME" | "ALCHEMY_STAGE"): string => {
  const found = (Array.isArray(bindings) ? bindings : []).find(
    (binding: { name?: unknown; type?: unknown }) => binding?.name === name && binding.type === "plain_text",
  ) as { text?: unknown } | undefined;
  if (typeof found?.text !== "string" || found.text === "") throw new Error(`the live version has no plain_text ${name}`);
  return found.text;
};

/** Every live binding, kept by name. Cloudflare rejects the upload (strict) if one cannot be resolved. */
export const inheritAll = (shapes: ReadonlyArray<BindingShape>) =>
  shapes.map(({ name }) => ({ type: "inherit" as const, name }));

const key = (shape: BindingShape) => `${shape.name}:${shape.type}`;

/** Binding names/types that differ between two versions: `-` only in `before`, `+` only in `after`. */
export const bindingDifference = (before: ReadonlyArray<BindingShape>, after: ReadonlyArray<BindingShape>): ReadonlyArray<string> => {
  const was = new Set(before.map(key));
  const now = new Set(after.map(key));
  return [...[...was].filter((k) => !now.has(k)).map((k) => `-${k}`), ...[...now].filter((k) => !was.has(k)).map((k) => `+${k}`)].sort();
};

export interface ExportEntry {
  readonly type?: string | null;
  readonly storage?: string | null;
  readonly state?: string | null;
}

/** The live Durable Object classes and their storage: what a new version must re-declare, unchanged. */
export const liveDurableObjects = (exports: Readonly<Record<string, ExportEntry | undefined>> | null | undefined) => {
  const classes: Record<string, { readonly type: "durable-object"; readonly storage: "sqlite" | "legacy-kv" }> = {};
  for (const [name, entry] of Object.entries(exports ?? {})) {
    if (entry?.type !== "durable-object") continue;
    if (entry.storage !== "sqlite" && entry.storage !== "legacy-kv") throw new Error(`Durable Object ${name} has no observed storage`);
    classes[name] = { type: "durable-object", storage: entry.storage };
  }
  if (Object.keys(classes).length === 0) {
    throw new Error("the live version declares no Durable Object exports (legacy migrations?): this tool cannot carry that");
  }
  return classes;
};

export const sameDurableObjects = (a: ReturnType<typeof liveDurableObjects>, b: ReturnType<typeof liveDurableObjects>): boolean =>
  JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

/** Compatibility settings must not move with a code update. */
export const sameCompatibility = (
  a: { date?: string | null | undefined; flags?: ReadonlyArray<string> | null | undefined },
  b: { date?: string | null | undefined; flags?: ReadonlyArray<string> | null | undefined },
): boolean => a.date === b.date && JSON.stringify([...(a.flags ?? [])].sort()) === JSON.stringify([...(b.flags ?? [])].sort());
