import { parseUrl } from "@t3tools/shared/url";
import { desktopGatewayPrefix } from "@t3tools/shared/advertisedEndpoint";
export * from "@t3tools/shared/advertisedEndpoint";

export const environmentEndpointUrl = (httpBaseUrl: string, pathname: string): string => {
  const url = new URL(httpBaseUrl);
  url.pathname = desktopGatewayPrefix(url) + pathname;
  url.search = "";
  url.hash = "";
  return url.toString();
};

// DPoP binds the proof to the exact URI seen by the verifying host. SSH forwards can
// move between connections, so refresh this mapping with each descriptor response.
const localGateways = new Set<string>();
export function registerLocalGateway(port: number) {
  const origin = "http://127.0.0.1:" + port;
  localGateways.add(origin);
  return origin;
}
const proofOrigins = new Map<string, string>();
export function recordGatewayOrigin(base: string, origin: string | undefined) {
  const url = new URL(base);
  const prefix = desktopGatewayPrefix(url);
  if (
    !prefix ||
    (!localGateways.has(url.origin) &&
      (url.protocol !== "https:" || !url.hostname.endsWith(".ts.net") || url.port !== "47338"))
  )
    return;
  const key = url.origin + prefix;
  const upstream = origin ? parseUrl(origin) : null;
  if (
    upstream &&
    (upstream.protocol === "https:" || upstream.protocol === "http:") &&
    upstream.origin === origin
  )
    proofOrigins.set(key, origin);
  else proofOrigins.delete(key);
}
export function gatewayProofUrl(input: string) {
  const url = parseUrl(input);
  if (!url) return input;
  const prefix = /^\/desktop\/[\w-]{1,128}(?=\/)/.exec(url.pathname)?.[0];
  const upstream = prefix && proofOrigins.get(url.origin + prefix);
  return upstream && prefix ? upstream + url.pathname.slice(prefix.length) : input;
}
