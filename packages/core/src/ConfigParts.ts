/** How settings are read: a variable set to blanks counts as unset. */
import * as Config from "effect/Config";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const NotBlank = Schema.String.check(Schema.isPattern(/\S/));

/** Optional. */
export const text = (name: string): Config.Config<Option.Option<string>> =>
  Config.String(name).pipe(
    Config.option,
    Config.map(Option.filter((value) => value.trim().length > 0)),
  );

/** Required. */
export const required = (name: string) => Config.schema(NotBlank, name);

/** Required, never printed. */
export const secret = (name: string) => Config.schema(Schema.RedactedFromValue(NotBlank), name);

export const url = (name: string, fallback: string): Config.Config<string> =>
  text(name).pipe(Config.map(Option.getOrElse(() => fallback)));

/** Comma-separated ids; unset is empty. */
export const list = (name: string): Config.Config<ReadonlyArray<string>> =>
  text(name).pipe(
    Config.map(
      Option.match({
        onNone: () => [],
        onSome: (value) =>
          value
            .split(",")
            .map((item) => item.trim())
            .filter((item) => item.length > 0),
      }),
    ),
  );

/** A secret variable holding a JSON document. */
export const secretJson = <T>(name: string, codec: Schema.ConstraintCodec<T, unknown>): Config.Config<Option.Option<T>> =>
  text(name).pipe(
    Config.flatMap(
      Option.match({
        onNone: () => Config.succeed(Option.none<T>()),
        onSome: () => Config.schema(Schema.fromJsonString(codec), name).pipe(Config.map(Option.some)),
      }),
    ),
  );

/**
 * An integration's settings: `None` when none of `names` is set (the
 * integration is disabled), otherwise all of `config` must resolve, so a
 * half-configured integration fails the deploy instead of vanishing.
 */
export const whenConfigured = <A>(
  names: ReadonlyArray<string>,
  config: Config.Config<A>,
): Config.Config<Option.Option<A>> =>
  Config.all(names.map(text)).pipe(
    Config.flatMap((values) =>
      values.some(Option.isSome) ? config.pipe(Config.map(Option.some)) : Config.succeed(Option.none<A>()),
    ),
  );
