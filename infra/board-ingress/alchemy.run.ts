import * as Cloudflare from "@alchemy.run/cloudflare";
import { CloudflareEnvironment } from "@alchemy.run/cloudflare/CloudflareEnvironment";
import * as Alchemy from "alchemy";
import { AlchemyContext } from "alchemy/AlchemyContext";
import * as Output from "alchemy/Output";
import { Stage } from "alchemy/Stage";
import * as Effect from "effect/Effect";
import { ingressRules, readBoardIngressConfig } from "./config.ts";

/** Separately deployed: never imports Sortie's Worker or Boat snapshots. */
export default Alchemy.Stack(
  "SortieBoardIngress",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const stage = yield* Stage;
    const context = yield* AlchemyContext;
    if (stage !== "prod" || context.dev) {
      return yield* Effect.die(new Error("Board ingress requires --stage prod and cannot run in alchemy dev"));
    }
    const config = yield* Effect.try(() => readBoardIngressConfig(process.env)).pipe(Effect.orDie);
    const account = yield* CloudflareEnvironment.current;
    if (account.accountId !== config.accountId) {
      return yield* Effect.die(new Error("The selected Cloudflare account does not match BOARD_CLOUDFLARE_ACCOUNT_ID"));
    }
    const tunnel = yield* Cloudflare.Tunnel.Tunnel("BoardTunnel", { configSrc: "cloudflare" });
    yield* Cloudflare.Tunnel.Configuration("BoardIngress", {
      tunnelId: tunnel.tunnelId,
      ingress: ingressRules(config),
      catchAllService: "http_status:404",
    });
    yield* Cloudflare.DNS.Record("BoardIngressDns", {
      zoneId: config.zoneId,
      name: config.hostname,
      type: "CNAME",
      content: Output.interpolate`${tunnel.tunnelId}.cfargotunnel.com`,
      proxied: true,
    });
    // Never return tunnel.token: Alchemy prints stack outputs.
    return { hostname: config.hostname, tunnelId: tunnel.tunnelId, accountId: config.accountId };
  }),
);
