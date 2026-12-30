import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";
import { isGatewayLanHost } from "@t3tools/shared/hostClassification";

const ports = new Set<number>();
export function isGatewayBridge(url: URL) {
  return (
    (url.protocol === "http:" || url.protocol === "ws:") &&
    url.hostname === "127.0.0.1" &&
    ports.has(Number(url.port))
  );
}

// Terminate pinned TLS outside Chromium so asset, HTTP and WebSocket requests
// share the same verifier without changing trust for any other request.
export function makeGatewayBridges(
  isOwnConnection: (socket: NodeNet.Socket) => Promise<boolean>,
  dial: (options: NodeTls.ConnectionOptions) => NodeTls.TLSSocket = NodeTls.connect,
) {
  const listeners = new Map<string, Promise<number>>();
  const servers = new Set<NodeNet.Server>();
  const sockets = new Set<NodeNet.Socket>();
  function open(host: string, pin: string, deviceKey: string) {
    if (!isGatewayLanHost(host) || !/^[a-f0-9]{32}$/.test(deviceKey) || !/^[a-f0-9]{64}$/.test(pin))
      return Promise.reject(new Error("Invalid gateway"));
    const id = host + ":" + pin + ":" + deviceKey;
    const cached = listeners.get(id);
    if (cached) return cached;
    const pending = new Promise<number>((resolve, reject) => {
      const server = NodeNet.createServer({ pauseOnConnect: true }, (client) => {
        sockets.add(client);
        client.once("close", () => sockets.delete(client));
        client.on("error", () => client.destroy());
        // Keep the client paused until its OS account is verified. Never use the
        // saved device credential on behalf of an unknown loopback caller.
        void isOwnConnection(client)
          .then((allowed) => {
            if (!allowed || client.destroyed) return client.destroy();
            const peer = dial({
              host,
              port: 47338,
              rejectUnauthorized: false,
              minVersion: "TLSv1.2",
            });
            const close = () => {
              client.destroy();
              peer.destroy();
            };
            client.once("close", close);
            peer.on("close", close).on("error", close);
            peer.setTimeout(15000, close);
            peer.once("secureConnect", () => {
              // Trust only the exact leaf certificate delivered out-of-band in the QR.
              if (
                peer.getPeerCertificate().fingerprint256?.replaceAll(":", "").toLowerCase() !== pin
              )
                return close();
              // Authenticate this TLS connection before passing through any HTTP or WebSocket bytes.
              let reply = "";
              const accept = (data: Buffer) => {
                reply += data.toString("latin1");
                if (reply.length > 4096) return close();
                if (!reply.includes("\r\n\r\n")) return;
                if (!reply.startsWith("HTTP/1.1 204 ") || !reply.endsWith("\r\n\r\n"))
                  return close();
                peer.off("data", accept);
                peer.setTimeout(0);
                peer.pipe(client);
                client.pipe(peer);
              };
              peer.on("data", accept);
              peer.write(
                "HEAD /desktop/device HTTP/1.1\r\nHost: gateway\r\nAuthorization: Bearer " +
                  deviceKey +
                  "\r\n\r\n",
              );
            });
          })
          .catch(() => client.destroy());
      });
      servers.add(server);
      server.on("error", (error) => {
        listeners.delete(id);
        servers.delete(server);
        reject(error);
      });
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (!address || typeof address === "string")
          return reject(new Error("No gateway listener"));
        ports.add(address.port);
        server.once("close", () => ports.delete(address.port));
        resolve(address.port);
      });
    });
    listeners.set(id, pending);
    return pending;
  }
  return {
    open,
    close: () => {
      for (const server of servers) server.close();
      for (const socket of sockets) socket.destroy();
      listeners.clear();
    },
  };
}
