/** The apps that are installed through OAuth. They need nothing a tenant stores. */
import type { InstallFlow } from "@sortie/core";
import { makeLinearInstall, type LinearSettings } from "@sortie/integration-linear";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

export class InstallFlows extends Context.Service<
  InstallFlows,
  { readonly get: (source: string) => InstallFlow | undefined }
>()("@sortie/control-plane/InstallFlows") {}

export const layerInstallFlows = (settings: {
  readonly linear: Option.Option<LinearSettings>;
}): Layer.Layer<InstallFlows, never, HttpClient.HttpClient> =>
  Layer.effect(
    InstallFlows,
    Option.match(settings.linear, {
      onNone: () => Effect.succeed({ get: () => undefined }),
      onSome: (linear) =>
        makeLinearInstall(linear).pipe(Effect.map((flow) => ({ get: (source: string) => (source === "linear" ? flow : undefined) }))),
    }),
  );
