import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import { QrCode } from "../packages/shared/src/qrCode.ts";
import { isSharedAddressSpaceHost } from "../packages/shared/src/hostClassification.ts";

const [file, host, phone] = process.argv.slice(2);
if (
  !file ||
  !host ||
  !phone ||
  host === phone ||
  ![host, phone].every((ip) => NodeNet.isIPv4(ip) && isSharedAddressSpaceHost(ip))
) {
  throw new Error("Usage: desktop-gateway.mjs CONFIG_PATH DESKTOP_TAILSCALE_IP PHONE_TAILSCALE_IP");
}
const secret = NodeCrypto.randomBytes(32).toString("hex");
NodeFS.writeFileSync(file, JSON.stringify({ host, phone, secret }), { mode: 0o600, flag: "wx" });
const qr = QrCode.encodeText(
  "http://" + host + ":47338/#token=gateway-" + secret,
  QrCode.Ecc.MEDIUM,
);
process.stdout.write("Scan in T3 Code on your phone. Keep this QR code private.\n");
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
