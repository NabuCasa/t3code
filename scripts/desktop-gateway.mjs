import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import { QrCode } from "../packages/shared/src/qrCode.ts";
import { isSharedAddressSpaceHost } from "../packages/shared/src/hostClassification.ts";

const [file, host, dns, cert, key, ...devices] = process.argv.slice(2);
if (
  !file ||
  !host ||
  !dns ||
  !/^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/.test(dns) ||
  !cert ||
  !key ||
  !cert.startsWith("/") ||
  !key.startsWith("/") ||
  !devices.length ||
  new Set([host, ...devices]).size !== devices.length + 1 ||
  ![host, ...devices].every((ip) => NodeNet.isIPv4(ip) && isSharedAddressSpaceHost(ip))
) {
  throw new Error(
    "Usage: desktop-gateway.mjs CONFIG_PATH HOST_TAILSCALE_IP MAGIC_DNS_NAME CERT_PATH KEY_PATH CLIENT_TAILSCALE_IP [CLIENT_TAILSCALE_IP ...]",
  );
}
const clients = devices.map((ip) => ({ ip, secret: NodeCrypto.randomBytes(32).toString("hex") }));
NodeFS.writeFileSync(file, JSON.stringify({ host, cert, key, clients }), {
  mode: 0o600,
  flag: "wx",
});
for (const { ip, secret } of clients) {
  const link = "https://" + dns + ":47338/#token=gateway-" + secret;
  process.stdout.write(
    "\nPrivate pairing link for " +
      ip +
      " only. Paste in Remote link or scan on mobile.\n" +
      link +
      "\n",
  );
  const qr = QrCode.encodeText(link, QrCode.Ecc.MEDIUM);
  for (let y = -4; y < qr.size + 4; y += 2) {
    let row = "";
    for (let x = -4; x < qr.size + 4; x++) {
      row += qr.getModule(x, y)
        ? qr.getModule(x, y + 1)
          ? "█"
          : "▀"
        : qr.getModule(x, y + 1)
          ? "▄"
          : " ";
    }
    process.stdout.write("\x1b[30;107m" + row + "\x1b[0m\n");
  }
}
