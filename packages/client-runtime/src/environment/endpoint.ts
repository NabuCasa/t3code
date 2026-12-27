export * from "@t3tools/shared/advertisedEndpoint";

export function desktopGatewayPrefix(url: URL) {
  return /^\/desktop\/[\w-]{1,128}\/$/.test(url.pathname) ? url.pathname.slice(0, -1) : "";
}

export const environmentEndpointUrl = (httpBaseUrl: string, pathname: string): string => {
  const url = new URL(httpBaseUrl);
  url.pathname = desktopGatewayPrefix(url) + pathname;
  url.search = "";
  url.hash = "";
  return url.toString();
};
