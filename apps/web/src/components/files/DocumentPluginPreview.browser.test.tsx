import { EnvironmentId } from "@cobyte/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { DocumentPluginPreview } from "./DocumentPluginPreview";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { computeSha256HexWeb } from "@cobyte/plugin-ui-renderer/moduleProtocol";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => invoke }));
vi.mock("~/state/primaryEnvironment", () => ({
  primaryEnvironmentIdAtom: Atom.make(EnvironmentId.make("docs-test")),
}));

it("offers installation and mounts the verified module in the open file after installation", async () => {
  const script =
    "export function mount(target){target.textContent='Installed document viewer';return ()=>target.replaceChildren();}";
  const sha256 = await computeSha256HexWeb(new TextEncoder().encode(script));
  let installed = false;
  invoke.mockImplementation(async ({ input }) => {
    if (input.method === "installCatalogPlugin") {
      expect(input.payload.pluginId).toBe("official.doc-office");
      installed = true;
      return AsyncResult.success({ result: {} });
    }
    expect(input.method).toBe("getState");
    return AsyncResult.success({
      result: {
        plugins: installed
          ? [
              {
                id: "official.doc-office",
                status: "active",
                version: "1.0.0",
                trust: "official",
                clientAssets: [{ path: "index.mjs", sha256 }],
              },
            ]
          : [],
      },
    });
  });
  const realFetch = globalThis.fetch;
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation((url, init) =>
      url === "/api/plugins/official.doc-office/1.0.0/client/index.mjs"
        ? Promise.resolve(
            new Response(script, { headers: { "content-type": "application/javascript" } }),
          )
        : realFetch(url, init),
    );
  try {
    await using view = await render(
      <AppAtomRegistryProvider>
        <DocumentPluginPreview file={{ kind: "docx", src: "/sample.docx", name: "Sample" }} />
      </AppAtomRegistryProvider>,
    );
    await expect
      .poll(() => view.container.textContent, { timeout: 4000 })
      .toContain("Install the Office document viewer");
    await view.getByRole("button", { name: "Install the Office document viewer" }).click();
    await expect
      .poll(() => view.container.textContent, { timeout: 4000 })
      .toContain("Installed document viewer");
    expect(fetch).toHaveBeenCalledWith("/api/plugins/official.doc-office/1.0.0/client/index.mjs");
  } finally {
    fetch.mockRestore();
  }
});
