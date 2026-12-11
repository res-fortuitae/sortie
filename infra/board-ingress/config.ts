export const webhookProviders = ["slack", "linear", "github"] as const;
export type WebhookProvider = (typeof webhookProviders)[number];

export interface BoardIngressConfig {
  readonly accountId: string;
  readonly zoneId: string;
  readonly hostname: string;
  readonly webhooks: ReadonlyArray<WebhookProvider>;
}

/** Read explicit process configuration only; never open an environment file. */
export const readBoardIngressConfig = (env: Readonly<Record<string, string | undefined>>): BoardIngressConfig => {
  const required = (name: string): string => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`${name} is required`);
    return value;
  };
  const accountId = required("BOARD_CLOUDFLARE_ACCOUNT_ID");
  const zoneId = required("BOARD_CLOUDFLARE_ZONE_ID");
  for (const [name, value] of [["BOARD_CLOUDFLARE_ACCOUNT_ID", accountId], ["BOARD_CLOUDFLARE_ZONE_ID", zoneId]]) {
    if (!/^[a-f0-9]{32}$/i.test(value!)) throw new Error(`${name} must be a Cloudflare ID`);
  }
  const hostname = required("BOARD_INGRESS_HOSTNAME").toLowerCase();
  if (!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(hostname)) {
    throw new Error("BOARD_INGRESS_HOSTNAME must be a public DNS hostname without scheme, port, or path");
  }
  const requested = (env["BOARD_WEBHOOK_PROVIDERS"] ?? "").split(",").map((item) => item.trim()).filter(Boolean);
  if (requested.some((item) => !webhookProviders.includes(item as WebhookProvider))) {
    throw new Error("BOARD_WEBHOOK_PROVIDERS accepts only slack,linear,github");
  }
  return { accountId, zoneId, hostname, webhooks: [...new Set(requested)] as WebhookProvider[] };
};

/** cloudflared path rules are regexes; unknown paths hit Configuration's 404 catch-all. */
export const ingressRules = ({ hostname, webhooks }: BoardIngressConfig) => [
  { hostname, path: "^/sortie$", service: "http://127.0.0.1:4200" },
  { hostname, path: "^/mcp$", service: "http://127.0.0.1:4200" },
  ...webhooks.map((provider) => ({
    hostname,
    path: `^/api/board/webhooks/${provider}$`,
    service: "http://127.0.0.1:4200",
  })),
];
