/**
 * The runner's process entry inside a Boat sandbox: serves
 * `makeRunnerProgram()` (`GET /health`, `POST /start`, `GET /status`) on
 * `PORT` (default {@link RUNNER_PORT}), on every interface so Boat's hosted
 * port reaches it.
 *
 * Bundled at plan time into the environment snapshots (see
 * `@sortie/environments/runner-bundle`) and started by the SessionDO with
 * `runnerStartCommand()`.
 */
import { NodeHttpServer, NodeRuntime } from "@effect/platform-node";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpServer from "effect/http/HttpServer";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import { createServer } from "node:http";
import { makeRunnerProgram } from "./Runner.ts";
import { RUNNER_PORT } from "./Sandbox.ts";

const port = Number(process.env["PORT"] ?? RUNNER_PORT);

const Serve = Layer.unwrap(Effect.map(makeRunnerProgram(), ({ fetch }) => HttpServer.serve(fetch)));

Serve.pipe(
  Layer.provide(NodeHttpServer.layer(createServer, { port, host: "0.0.0.0" })),
  Layer.provide(Layer.mergeAll(FetchHttpClient.layer, SecureRandom.layerWebCrypto, Logger.layer([Logger.consolePretty()]))),
  Layer.launch,
  NodeRuntime.runMain,
);
