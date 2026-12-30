import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import { QrCode } from "../packages/shared/src/qrCode.ts";
import * as NodeChildProcess from "node:child_process";
import {
  isGatewayLanHost,
  isSharedAddressSpaceHost,
} from "../packages/shared/src/hostClassification.ts";

const args = process.argv.slice(2);
const lan = args[0] === "--lan";
if (lan) args.shift();
const [file, host, dns, ...rest] = args;
const cert = lan ? file + ".crt" : rest.shift();
const key = lan ? file + ".key" : rest.shift();
const devices = rest;
if (
  !file ||
  !host ||
  !dns ||
  !cert?.startsWith("/") ||
  !key?.startsWith("/") ||
  !devices.length ||
  new Set([host, ...devices]).size !== devices.length + 1 ||
  (lan && !devices.every((name) => name.trim() && name.length <= 64 && !/[\p{Cc}]/u.test(name))) ||
  !(lan ? [host] : [host, ...devices]).every(
    (ip) => NodeNet.isIPv4(ip) && (lan ? isGatewayLanHost(ip) : isSharedAddressSpaceHost(ip)),
  ) ||
  !(lan
    ? dns === host || (isGatewayLanHost(dns) && dns.endsWith(".local"))
    : /^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/.test(dns))
) {
  throw new Error(
    "Usage: desktop-gateway.mjs [--lan] CONFIG_PATH HOST_IP DNS_NAME_OR_IP [TAILSCALE_CERT TAILSCALE_KEY] DEVICE_NAME_OR_TAILSCALE_IP ...",
  );
}
let suffix = "";
if (lan) {
  // Generate in a private directory and never overwrite an existing key.
  const dir = NodeFS.mkdtempSync(file + ".tmp-");
  try {
    NodeChildProcess.execFileSync("openssl", [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-days",
      "3650",
      "-subj",
      "/CN=" + dns,
      "-addext",
      "subjectAltName=" + (dns === host ? "IP:" : "DNS:") + dns,
      "-keyout",
      dir + "/key",
      "-out",
      dir + "/cert",
    ]);
    const pem = NodeFS.readFileSync(dir + "/cert");
    suffix =
      "-" + new NodeCrypto.X509Certificate(pem).fingerprint256.replaceAll(":", "").toLowerCase();
    if ([file, cert, key].some((path) => NodeFS.existsSync(path)))
      throw new Error("Choose a new configuration path");
    NodeFS.writeFileSync(key, NodeFS.readFileSync(dir + "/key"), { mode: 0o600, flag: "wx" });
    NodeFS.writeFileSync(cert, pem, { mode: 0o600, flag: "wx" });
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}
const clients = devices.map((ip) => ({
  ...(lan ? { id: NodeCrypto.randomUUID(), name: ip } : { ip }),
  secret: NodeCrypto.randomBytes(32).toString("hex"),
}));
NodeFS.writeFileSync(file, JSON.stringify({ host, cert, key, clients }), {
  mode: 0o600,
  flag: "wx",
});
for (const { ip, name, secret } of clients) {
  const link = "https://" + dns + ":47338/#token=gateway-" + secret + suffix;
  process.stdout.write(
    "\nPrivate pairing link for " +
      (name ?? ip) +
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
