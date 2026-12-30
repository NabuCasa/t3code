import { describe, expect, it } from "vite-plus/test";
import {
  deviceStreamBaseUrl,
  deviceStreamDocument,
  deviceStreamMessage,
} from "./deviceStreamDocument.ts";

describe("deviceStreamDocument", () => {
  it("uses the pinned bridge origin only for loopback gateway media", () => {
    for (const host of ["127.0.0.1", "192.168.1.5"]) {
      const origin = "http://" + host + ":50001/";
      expect(deviceStreamBaseUrl("ios", "ios", origin + "desktop/env/api/device-hub")).toBe(
        host === "127.0.0.1" ? origin : "file:///",
      );
    }
  });

  it("picks baseUrl by viewer and device platform", () => {
    expect(deviceStreamBaseUrl("ios", "ios", "http://10.0.0.2:3773/api/device-hub")).toBe(
      "file:///",
    );
    expect(deviceStreamBaseUrl("android", "android", "http://10.0.0.2:3773/api/device-hub")).toBe(
      "https://localhost/",
    );
    expect(deviceStreamBaseUrl("android", "ios", "http://10.0.0.2:3773/api/device-hub")).toBe(
      "http://10.0.0.2:3773/",
    );
  });

  it("escapes script closings and parses valid bridge messages", () => {
    const html = deviceStreamDocument('{"a":"<script>"}', "console.log('</script>')");
    expect(html).not.toContain('<script>"');
    expect(html).not.toContain("'</script>'");

    expect(deviceStreamMessage(JSON.stringify({ type: "unauthorized" }))).toEqual({
      type: "unauthorized",
    });
    expect(deviceStreamMessage(JSON.stringify({ type: "input", connected: true }))).toEqual({
      type: "input",
      connected: true,
    });
    expect(deviceStreamMessage(JSON.stringify({ type: "status", status: "streaming" }))).toEqual({
      type: "status",
      status: "streaming",
      detail: undefined,
    });
    expect(deviceStreamMessage("not-json")).toBeNull();
  });
});

it("uses the gateway origin for ticketed device media", () => {
  const base = "https://bluefin.example.ts.net:47338/";
  expect(deviceStreamBaseUrl("ios", "ios", base + "desktop/two/api/device-hub")).toBe(base);
});
