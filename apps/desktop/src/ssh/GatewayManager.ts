/* oxlint-disable effecttsgo/node-builtin-import -- Node TLS server lifecycle uses OpenSSL, X509 certificates and exclusive local file creation. */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Schema from "effect/Schema";
import type { GatewayCommand, GatewayState } from "@t3tools/contracts/ipc";
import { isGatewayLanHost, isSharedAddressSpaceHost } from "@t3tools/shared/hostClassification";
import {
  createDesktopGateway,
  listenForGateway,
  validGateway,
  type Forward,
} from "./DesktopGateway.ts";

const settings = Schema.fromJsonString(
  Schema.Struct({
    host: Schema.String,
    cert: Schema.String,
    key: Schema.String,
    enabled: Schema.optionalKey(Schema.Boolean),
    clients: Schema.Array(
      Schema.Struct({
        ip: Schema.optionalKey(Schema.String),
        id: Schema.optionalKey(Schema.String),
        secret: Schema.String,
        name: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
);
type Settings = typeof settings.Type;

function localAddresses() {
  return Object.values(NodeOS.networkInterfaces()).flatMap(
    (rows) =>
      rows
        ?.filter((row) => !row.internal && row.family === "IPv4" && isGatewayLanHost(row.address))
        .map((row) => row.address) ?? [],
  );
}
async function provision(path: string, host: string): Promise<Settings> {
  await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true, mode: 0o700 });
  const dir = await NodeFSP.mkdtemp(path + ".tls-");
  const cert = NodePath.join(dir, "cert.pem"),
    key = NodePath.join(dir, "key.pem");
  try {
    await NodeUtil.promisify(NodeChildProcess.execFile)(
      "openssl",
      [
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
        "/CN=" + host,
        "-addext",
        "subjectAltName=IP:" + host,
        "-keyout",
        key,
        "-out",
        cert,
      ],
      { timeout: 15000 },
    );
    return { host, cert, key, clients: [], enabled: true };
  } catch (error) {
    await NodeFSP.rm(dir, { recursive: true, force: true });
    throw error;
  }
}

export async function makeGatewayManager(
  path: string,
  active: () => readonly Forward[],
  network = { addresses: localAddresses, listen: listenForGateway },
) {
  const clients = new Map<string, string>();
  const legacy = new Map<string, string>();
  const deviceId = (device: Settings["clients"][number]) => device.id ?? device.ip ?? "";
  let queue = Promise.resolve();
  function serialize<A>(job: () => Promise<A>) {
    const next = queue.then(job);
    queue = next.then(
      () => {},
      () => {},
    );
    return next;
  }
  // Retire an older LAN client's IP rule on the first authenticated TLS connection.
  function upgradeDevice(id: string) {
    if (!config?.clients.some((c) => deviceId(c) === id && c.ip)) return Promise.resolve();
    return serialize(async () => {
      if (closed || !config || !config.clients.some((c) => deviceId(c) === id && c.ip)) return;
      const value = {
        ...config,
        clients: config.clients.map((c) =>
          deviceId(c) === id ? { id, secret: c.secret, name: c.name ?? c.ip ?? id } : c,
        ),
      };
      await save(value);
      gateway?.disconnect(id);
      apply(value);
    });
  }
  let config: Settings | undefined;
  let original: string | undefined;
  let gateway: ReturnType<typeof createDesktopGateway> | undefined;
  let stop: (() => void) | undefined;
  let ready = false;
  let error: string | null = null;
  let closed = false;
  let origin = "";
  let suffix = "";
  function shutdown() {
    stop?.();
    stop = undefined;
    gateway?.close();
    gateway = undefined;
    ready = false;
    clients.clear();
  }
  async function prepare(value: Settings) {
    if (
      !NodeNet.isIPv4(value.host) ||
      (!isGatewayLanHost(value.host) && !isSharedAddressSpaceHost(value.host)) ||
      new Set(value.clients.map(deviceId)).size !== value.clients.length ||
      new Set(value.clients.map((c) => c.secret.slice(0, 32))).size !== value.clients.length ||
      !value.clients.every((c) =>
        c.ip
          ? validGateway(value.host, c.ip, c.secret)
          : isGatewayLanHost(value.host) && !!c.id && /^[a-f0-9]{64}$/.test(c.secret),
      )
    )
      throw new Error("Invalid gateway");
    const tls = {
      cert: await NodeFSP.readFile(value.cert),
      key: await NodeFSP.readFile(value.key),
    };
    const leaf = new NodeCrypto.X509Certificate(tls.cert);
    const lan = isGatewayLanHost(value.host);
    const dns = leaf.subjectAltName
      ?.split(", ")
      .find((s) => /^DNS:[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/i.test(s))
      ?.slice(4);
    const localName = leaf.subjectAltName
      ?.split(", ")
      .find((s) => s.startsWith("DNS:") && isGatewayLanHost(s.slice(4)))
      ?.slice(4);
    origin = lan
      ? "https://" + (localName ?? value.host) + ":47338"
      : dns
        ? "https://" + dns + ":47338"
        : "";
    suffix = lan ? "-" + leaf.fingerprint256.replaceAll(":", "").toLowerCase() : "";
    return createDesktopGateway({
      tls,
      clients,
      active,
      legacy,
      ...(lan ? { upgradeDevice } : {}),
    });
  }
  function apply(value: Settings, server?: ReturnType<typeof createDesktopGateway>) {
    config = value;
    if (closed || value.enabled === false) {
      shutdown();
      error = null;
      return;
    }
    for (const [id, secret] of clients) {
      if (!value.clients.some((c) => deviceId(c) === id && c.secret === secret)) {
        clients.delete(id);
        gateway?.disconnect(id);
      }
    }
    legacy.clear();
    for (const c of value.clients) {
      clients.set(deviceId(c), c.secret);
      if (c.ip) legacy.set(c.ip, deviceId(c));
    }
    if (server) {
      gateway = server;
      stop = network.listen(server.server, value.host, (code) => {
        if (gateway === server) {
          ready = code === null;
          error = code;
        }
      });
    }
  }
  try {
    original = await NodeFSP.readFile(path, "utf8");
    const value = Schema.decodeSync(settings)(original);
    apply(value, value.enabled === false ? undefined : await prepare(value));
  } catch (cause) {
    if (original !== undefined || (cause as NodeJS.ErrnoException).code !== "ENOENT")
      error = "CONFIG";
  }
  function status() {
    return { configured: !!config, ready, bindError: error };
  }
  function snapshot(link?: string): GatewayState {
    return {
      host: config?.host ?? "",
      addresses: config ? [] : network.addresses(),
      enabled: !!config && config.enabled !== false,
      ready,
      error,
      environments: ready ? active().map((r) => r.id) : [],
      devices:
        config?.clients.map((c) => ({
          id: deviceId(c),
          ip: gateway?.address(deviceId(c)) ?? c.ip ?? "",
          legacy: !!c.ip,
          name: c.name ?? "",
          connected: gateway?.connected(deviceId(c)) ?? false,
        })) ?? [],
      ...(link ? { link } : {}),
    };
  }
  async function save(value: Settings) {
    const raw = JSON.stringify(value);
    if (original === undefined) {
      await NodeFSP.writeFile(path, raw, { mode: 0o600, flag: "wx" });
    } else {
      const tmp = path + "." + NodeCrypto.randomUUID();
      try {
        await NodeFSP.writeFile(tmp, raw, { mode: 0o600, flag: "wx" });
        if ((await NodeFSP.readFile(path, "utf8")) !== original)
          throw new Error("Configuration changed");
        await NodeFSP.rename(tmp, path);
      } finally {
        await NodeFSP.rm(tmp, { force: true });
      }
    }
    original = raw;
  }
  async function execute(command: GatewayCommand): Promise<GatewayState> {
    if (closed) throw new Error("Gateway closed");
    if (command.action === "status") return snapshot();
    if (command.action === "enable" || command.action === "disable") {
      const enabled = command.action === "enable";
      if (enabled === !!gateway) return snapshot();
      if (
        !config &&
        (error || command.action !== "enable" || !network.addresses().includes(command.host))
      )
        throw new Error("Invalid configuration");
      const value = config
        ? { ...config, enabled }
        : await provision(path, command.action === "enable" ? command.host : "");
      const server = enabled ? await prepare(value) : undefined;
      await save(value);
      apply(value, server);
      return snapshot();
    }
    if (!config) throw new Error("No gateway");
    const lan = isGatewayLanHost(config.host);
    const id = command.action === "add" ? (lan ? NodeCrypto.randomUUID() : command.ip) : command.id;
    const device = config.clients.find((c) => deviceId(c) === id);
    if (command.action === "revoke") {
      if (!device) throw new Error("Unknown device");
      const value = { ...config, clients: config.clients.filter((c) => deviceId(c) !== id) };
      await save(value);
      apply(value);
      return snapshot();
    }
    if (!ready || !origin) throw new Error("Gateway unavailable");
    if (command.action === "show") {
      if (!device) throw new Error("Unknown device");
      return snapshot(origin + "/#token=gateway-" + device.secret + suffix);
    }
    if (command.action === "add" ? !!device : !device) throw new Error("Invalid device");
    const name = command.action === "add" ? command.name.trim() : (device?.name ?? "");
    const secret = NodeCrypto.randomBytes(32).toString("hex");
    if (
      name.length > 64 ||
      (lan
        ? command.action === "add" && (!name || config.clients.some((c) => c.name === name))
        : !validGateway(config.host, id, secret))
    )
      throw new Error("Invalid device");
    const value = {
      ...config,
      clients: [
        ...config.clients.filter((c) => deviceId(c) !== id),
        { ...(lan ? { id } : { ip: id }), secret, name },
      ],
    };
    await save(value);
    apply(value);
    return snapshot(origin + "/#token=gateway-" + secret + suffix);
  }
  return {
    status,
    reconcile: () => gateway?.reconcile(),
    close: () => {
      closed = true;
      shutdown();
    },
    run: (command: GatewayCommand) => serialize(() => execute(command)),
  };
}
