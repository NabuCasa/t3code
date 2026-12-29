// oxlint-disable-next-line effecttsgo/node-builtin-import -- Exercise real file permissions, atomic updates and restart behavior.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Use a private temporary test directory.
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";
import { makeGatewayManager } from "./GatewayManager.ts";

it("manages LAN devices without leaking keys through status or losing them on restart", async () => {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-gateway-"));
  const path = NodePath.join(dir, "gateway.json");
  const host = "192.168.2.12";
  const ip = "192.168.2.121";
  const open = () =>
    makeGatewayManager(
      path,
      () => [{ id: "one", origin: new URL("http://localhost:5000"), pair: async () => null }],
      {
        addresses: () => [host],
        listen: (_server, _host, report) => {
          report(null);
          return () => {};
        },
      },
    );
  let manager = await open();
  try {
    expect(manager.status().ready).toBe(false);
    expect((await manager.run({ action: "enable", host })).environments).toEqual(["one"]);
    const add = { action: "add", ip, name: "iPhone" } as const;
    await expect(manager.run({ ...add, ip: host })).rejects.toThrow();
    await expect(manager.run({ ...add, ip: "1.1.1.1" })).rejects.toThrow();
    const [phone, desktop] = await Promise.all([
      manager.run(add),
      manager.run({ ...add, ip: "192.168.2.168", name: "Desktop" }),
    ]);
    expect(phone.link).toMatch(
      /^https:\/\/192\.168\.2\.12:47338\/#token=gateway-[a-f0-9]{64}-[a-f0-9]{64}$/,
    );
    expect(desktop.link).not.toBe(phone.link);
    await expect(manager.run(add)).rejects.toThrow();
    const status = await manager.run({ action: "status" });
    expect(status.link).toBeUndefined();
    expect(status.devices).toEqual([
      { ip, name: "iPhone", connected: false },
      { ip: "192.168.2.168", name: "Desktop", connected: false },
    ]);
    const rotated = await manager.run({ action: "rotate", ip });
    expect(rotated.link).not.toBe(phone.link);
    expect((await manager.run({ action: "disable" })).ready).toBe(false);
    manager.close();
    manager = await open();
    expect(manager.status().ready).toBe(false);
    await manager.run({ action: "enable", host });
    expect((await manager.run({ action: "show", ip })).link).toBe(rotated.link);
    expect((await manager.run({ action: "revoke", ip })).devices).toHaveLength(1);
    await expect(manager.run({ action: "show", ip })).rejects.toThrow();
    expect((await manager.run({ action: "show", ip: "192.168.2.168" })).link).toBe(desktop.link);
    await NodeFSP.appendFile(path, " ");
    await expect(manager.run({ action: "revoke", ip: "192.168.2.168" })).rejects.toThrow();
    expect((await manager.run({ action: "status" })).devices).toHaveLength(1);
  } finally {
    manager.close();
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
});
