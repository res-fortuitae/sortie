/** Where a requester may make sortie send requests: listed public hosts, over https. */
import type { UrlRefusal } from "@sortie/client";
import * as Result from "effect/Result";

const PRIVATE_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home.arpa", ".intranet", ".corp", ".private"];

/** `URL` has already turned every IPv4 spelling (hex, octal, dword) into dotted decimal. */
const isIpLiteral = (host: string): boolean => host.startsWith("[") || /^\d{1,3}(\.\d{1,3}){3}$/.test(host);

const isPrivateName = (host: string): boolean =>
  !host.includes(".") || PRIVATE_SUFFIXES.some((suffix) => host.endsWith(suffix));

const withoutTrailingDot = (host: string): string => (host.endsWith(".") ? host.slice(0, -1) : host);

/**
 * `allowed` holds exact hosts, as `host` (port 443) or `host:port`. An IP
 * literal or private name is refused even when listed.
 */
export const checkOutboundUrl = (
  text: string,
  allowed: ReadonlyArray<string>,
): Result.Result<URL, UrlRefusal> => {
  const url = URL.parse(text);
  if (url === null) return Result.fail("malformed");
  if (url.protocol !== "https:") return Result.fail("not_https");
  if (url.username !== "" || url.password !== "") return Result.fail("credentials");
  const host = withoutTrailingDot(url.hostname);
  if (isIpLiteral(host) || isPrivateName(host)) return Result.fail("private_host");
  const wanted = url.port === "" ? host : `${host}:${url.port}`;
  const listed = allowed.some((entry) => withoutTrailingDot(entry.toLowerCase().replace(/:443$/, "")) === wanted);
  return listed ? Result.succeed(url) : Result.fail("not_listed");
};
