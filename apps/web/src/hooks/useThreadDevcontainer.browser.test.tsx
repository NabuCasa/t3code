import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";
import { render, stubGlobal } from "../../test/render";
import { environmentCatalog } from "../connection/catalog";

import { useThreadDevcontainer } from "./useThreadDevcontainer";

it("requests startup once per offline thread visit and skips disabled environments", async () => {
  const wake = vi.fn(async () => false);
  using _bridge = stubGlobal("desktopBridge", { wakeDevcontainer: wake });
  const id = EnvironmentId.make("guest");
  const disabled = EnvironmentId.make("disabled");
  const entries = new Map(
    [id, disabled].map((key) => [
      key,
      {
        enabled: key === id,
        target: {
          _tag: "PrimaryConnectionTarget",
          label: "Guest",
          httpBaseUrl: "http://127.0.0.1:4111/",
        },
      },
    ]),
  );
  const registry = AtomRegistry.make({
    initialValues: [
      Atom.initialValue(environmentCatalog.catalogValueAtom, { isReady: true, entries } as never),
    ],
  });
  using _cleanup = { [Symbol.dispose]: () => registry.dispose() };
  registry.mount(environmentCatalog.catalogValueAtom);
  function Thread({ thread }: { thread: string }) {
    useThreadDevcontainer(thread === "disabled" ? disabled : id, thread);
    return null;
  }
  const view = (thread: string) => (
    <RegistryContext.Provider value={registry}>
      <Thread thread={thread} />
    </RegistryContext.Provider>
  );
  await using screen = await render(view("open"));
  await screen.rerender(view("open"));
  expect(wake).toHaveBeenCalledExactlyOnceWith(["http://127.0.0.1:4111"]);
  await screen.rerender(view("next"));
  expect(wake).toHaveBeenCalledTimes(2);
  await screen.rerender(view("disabled"));
  expect(wake).toHaveBeenCalledTimes(2);
  // A popout mounts its own thread without navigating the main window.
  await using _popout = await render(view("popout"));
  expect(wake).toHaveBeenCalledTimes(3);
});
