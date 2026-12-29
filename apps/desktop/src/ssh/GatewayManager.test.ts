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
  const ip = "";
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
    await expect(manager.run({ ...add, name: "" })).rejects.toThrow();
    await expect(manager.run({ ...add, name: "a".repeat(65) })).rejects.toThrow();
    const [phone, desktop] = await Promise.all([
      manager.run(add),
      manager.run({ ...add, name: "Desktop" }),
    ]);
    expect(phone.link).toMatch(
      /^https:\/\/192\.168\.2\.12:47338\/#token=gateway-[a-f0-9]{64}-[a-f0-9]{64}$/,
    );
    expect(desktop.link).not.toBe(phone.link);
    await expect(manager.run(add)).rejects.toThrow();
    const status = await manager.run({ action: "status" });
    expect(status.link).toBeUndefined();
    const id = status.devices[0]!.id;
    const other = status.devices[1]!.id;
    expect(status.devices).toEqual([
      { id, legacy: false, ip, name: "iPhone", connected: false },
      { id: other, legacy: false, ip: "", name: "Desktop", connected: false },
    ]);
    const rotated = await manager.run({ action: "rotate", id });
    expect(rotated.link).not.toBe(phone.link);
    expect((await manager.run({ action: "disable" })).ready).toBe(false);
    manager.close();
    manager = await open();
    expect(manager.status().ready).toBe(false);
    await manager.run({ action: "enable", host });
    expect((await manager.run({ action: "show", id })).link).toBe(rotated.link);
    expect((await manager.run({ action: "revoke", id })).devices).toHaveLength(1);
    await expect(manager.run({ action: "show", id })).rejects.toThrow();
    expect((await manager.run({ action: "show", id: other })).link).toBe(desktop.link);
    await NodeFSP.appendFile(path, " ");
    await expect(manager.run({ action: "revoke", id: other })).rejects.toThrow();
    expect((await manager.run({ action: "status" })).devices).toHaveLength(1);
  } finally {
    manager.close();
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
});
