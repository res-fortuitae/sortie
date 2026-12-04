/**
 * The runner's process entry inside a Boat sandbox. Listens on `PORT`
 * (default {@link RUNNER_PORT}) on every interface so Boat's hosted port
 * reaches it. Bundled at plan time into the environment snapshots (see
 * `@sortie/environments/runner-bundle`).
 */
import { NodeHttpServer, NodeRuntime, NodeServices } from "@effect/platform-node";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpServer from "effect/http/HttpServer";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import { createServer } from "node:http";
import { layerAgentPlugin } from "./AgentPlugin.ts";
import { layerClaudeRunner } from "./ClaudeRunner.ts";
import { layerClaudeSdk } from "./ClaudeSdk.ts";
import { layerControlConnector } from "./ControlConnector.ts";
import { layerHost } from "./Host.ts";
import { layerIsolation } from "./Isolation.ts";
import { layerProcesses } from "./Processes.ts";
import { RUNNER_PORT } from "./Sandbox.ts";
import { handleRequest } from "./Server.ts";
import { layerSessionHost, layerSessionLauncher } from "./SessionHost.ts";

const Server = Layer.unwrap(
  Config.Port("PORT").pipe(
    Config.withDefault(RUNNER_PORT),
    Effect.map((port) => NodeHttpServer.layer(createServer, { port, host: "0.0.0.0" })),
  ),
);

const Runner = layerSessionHost.pipe(
  Layer.provide(layerSessionLauncher),
  Layer.provide(Layer.mergeAll(layerClaudeRunner, layerIsolation)),
  Layer.provide(Layer.mergeAll(layerAgentPlugin, layerClaudeSdk, layerProcesses, layerControlConnector)),
  Layer.provide(layerHost),
  Layer.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)),
);

HttpServer.serve(handleRequest).pipe(
  Layer.provide(Runner),
  Layer.provide(Server),
  Layer.provide(Logger.layer([Logger.consolePretty()])),
  Layer.launch,
  NodeRuntime.runMain,
);
