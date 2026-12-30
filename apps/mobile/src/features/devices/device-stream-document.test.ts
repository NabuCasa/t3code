import * as NodeVM from "node:vm";
import { describe, expect, it } from "vite-plus/test";

import { deviceStreamBaseUrl, deviceStreamDocument } from "./device-stream-document";

describe("native device stream document", () => {
  it("uses the pinned listener origin for the iPhone gateway viewer only", () => {
    const origin = "http://127.0.0.1:43123/";
    expect(deviceStreamBaseUrl("ios", "ios", origin + "desktop/two/")).toBe(origin);
    expect(deviceStreamBaseUrl("ios", "ios", origin)).toBe("file:///");
  });
  it("keeps ticket and device values from terminating the embedded script", () => {
    const deviceId = '</script><script>alert("device")</script>';
    const configuration = JSON.stringify({ deviceId, ticket: "<ticket>" });
    const html = deviceStreamDocument(
      configuration,
      "var T3DeviceStream={start(input){return input}};",
    );
    const script = html.match(/<script>([\s\S]*)<\/script>/)?.[1];
    expect(html.match(/<script>/g)).toHaveLength(1);
    const input: unknown = NodeVM.runInNewContext(script!, { window: { addEventListener() {} } });
    expect(input).toEqual({ deviceId, ticket: "<ticket>" });
  });
});
