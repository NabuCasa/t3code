import type { GatewayCommand, GatewayState } from "@t3tools/contracts/ipc";
import { page, userEvent } from "vite-plus/test/browser";
import { expect, it, vi } from "vite-plus/test";
import { act, fakeTimers, render } from "../../../test/render";
import { GatewaySettings } from "./GatewaySettings";

it("shows a private QR only on request and adds another device without restarting", async () => {
  const host = "192.168.1.5";
  const state: GatewayState = {
    host,
    addresses: [],
    enabled: true,
    ready: true,
    error: null,
    environments: [],
    devices: [{ id: "phone", legacy: false, ip: "192.168.1.6", name: "Phone", connected: true }],
  };
  let current = state;
  const manage = vi.fn(async (command: GatewayCommand) => {
    if (command.action === "add")
      current = {
        ...current,
        devices: [
          ...current.devices,
          { id: "laptop", legacy: false, name: command.name, ip: command.ip, connected: false },
        ],
      };
    return command.action === "status"
      ? current
      : {
          ...current,
          link:
            "https://" + host + ":47338/#token=gateway-" + "a".repeat(64) + "-" + "b".repeat(64),
        };
  });
  await using _screen = await render(<GatewaySettings manage={manage} />);
  const qr = page.getByRole("img", { name: "Pairing QR code" });
  await expect.element(page.getByText("Phone")).toBeVisible();
  await expect.element(qr).not.toBeInTheDocument();
  await userEvent.click(page.getByRole("button", { name: "Show link" }));
  await expect.element(qr).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Hide" }));
  await expect.element(qr).not.toBeInTheDocument();
  await userEvent.click(page.getByRole("button", { name: "Add device" }));
  await userEvent.fill(page.getByPlaceholder("Device name"), "Laptop");
  await expect.element(page.getByPlaceholder("Device IPv4 address")).not.toBeInTheDocument();
  await userEvent.click(page.getByRole("button", { name: "Create link" }));
  expect(manage).toHaveBeenCalledWith({ action: "add", ip: "", name: "Laptop" });
  await expect.element(qr).toBeVisible();
  await expect.element(page.getByText("Laptop")).toBeVisible();
});

it("clears a transient polling failure when the gateway answers again", async () => {
  using _timers = fakeTimers();
  const manage = vi
    .fn(async (): Promise<GatewayState> => ({
      host: "192.168.1.5",
      addresses: [],
      enabled: true,
      ready: true,
      error: null,
      environments: [],
      devices: [],
    }))
    .mockRejectedValueOnce(new Error("offline"));
  await using _screen = await render(<GatewaySettings manage={manage} />);
  await expect.element(page.getByRole("alert")).toBeVisible();
  await act(() => vi.advanceTimersByTime(4000));
  await expect.element(page.getByText("Listening")).toBeVisible();
  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
});
