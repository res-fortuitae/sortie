import { describe, expect, test } from "bun:test";
import { layerCredentialVaultMemory, makeMemoryStore, testSessionKey } from "../src/index.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { CredentialVault, DurableStore, makeCredentialVault, sessionKey } from "@sortie/core";

const token = (expiresAt: number | null = null) => ({
  token: Redacted.make("sk-ant-oat-1"),
  label: "owner",
  createdAt: 0,
  expiresAt,
});

const run = <A, E>(
  effect: Effect.Effect<A, E, CredentialVault>,
  options?: Parameters<typeof layerCredentialVaultMemory>[0],
) =>
  Effect.runPromise(
    effect.pipe(Effect.provide(layerCredentialVaultMemory(options)), Effect.provide(TestClock.layer())),
  );

const options = (key: string) => ({
  encryptionKey: Redacted.make(key),
  bootstrapClaudeToken: Option.none(),
  bootstrapMcpSecrets: {},
});

describe("CredentialVault", () => {
  test("Claude token: missing, bootstrap, stored, expired, cleared", () =>
    run(
      Effect.gen(function* () {
        const vault = yield* CredentialVault;
        expect((yield* vault.claudeToken).label).toBe("bootstrap");
        yield* vault.setClaudeToken(token(1_000));
        expect(Redacted.value((yield* vault.claudeToken).token)).toBe("sk-ant-oat-1");
        yield* TestClock.adjust(1_000);
        // An expired stored token is an error, not a silent fall back to the bootstrap one.
        expect((yield* Effect.flip(vault.claudeToken))._tag).toBe("CredentialExpired");
        yield* vault.clearClaudeToken;
        expect((yield* vault.claudeToken).label).toBe("bootstrap");
      }),
      { bootstrapClaudeToken: Option.some(Redacted.make("boot")) },
    ));

  test("nothing configured is a typed error", () =>
    run(
      Effect.gen(function* () {
        const vault = yield* CredentialVault;
        expect((yield* Effect.flip(vault.claudeToken))._tag).toBe("MissingCredential");
        for (const name of ["linear", "toString", "__proto__"]) {
          expect((yield* Effect.flip(vault.mcpSecret(name)))._tag).toBe("MissingCredential");
        }
      }),
    ));

  test("a stored MCP secret wins over the bootstrap one", () =>
    run(
      Effect.gen(function* () {
        const vault = yield* CredentialVault;
        expect(Redacted.value(yield* vault.mcpSecret("linear"))).toBe("boot");
        yield* vault.setMcpSecret("linear", Redacted.make("stored"));
        expect(Redacted.value(yield* vault.mcpSecret("linear"))).toBe("stored");
      }),
      { bootstrapMcpSecrets: { linear: Redacted.make("boot") } },
    ));

  test("session credentials end with their session only", () =>
    run(
      Effect.gen(function* () {
        const vault = yield* CredentialVault;
        const other = sessionKey({ source: "http", tenantId: "board", externalSessionId: "ses-12" });
        const credential = { bearer: Redacted.make("b"), url: "https://board.example/mcp" };
        yield* vault.setSessionMcp(testSessionKey, "board", credential);
        yield* vault.setSessionMcp(other, "board", credential);
        yield* vault.removeSession(testSessionKey);
        expect((yield* Effect.flip(vault.sessionMcp(testSessionKey, "board")))._tag).toBe("MissingCredential");
        expect(yield* vault.sessionMcp(other, "board")).toEqual(credential);
      }),
    ));

  test("is sealed at rest, and unreadable under another key", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* makeMemoryStore;
        yield* makeCredentialVault(store, options("k1")).setClaudeToken(token());
        const raw = yield* store.list(DurableStore.storeFamily("vault:", Schema.String));
        expect(raw).toHaveLength(1);
        expect(JSON.stringify(raw)).not.toContain("sk-ant-oat");
        const error = yield* Effect.flip(makeCredentialVault(store, options("k2")).claudeToken);
        expect(error._tag).toBe("CredentialUnreadable");
      }),
    ));
});
