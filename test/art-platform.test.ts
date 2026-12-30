// The art ports against the platform's own objects: their types and the system binding.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { openArt, systemArtPorts } from "../src/art/index";

const folder = mkdtempSync(join(tmpdir(), "data-art-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());

describe("the platform's objects", () => {
  it("fit the ports as they are", () => {
    const entry = join(import.meta.dirname, "..", "src", "art", "index.ts");
    const file = join(folder, "bound.ts");
    writeFileSync(
      file,
      `import { type ArtPorts, openArt } from ${JSON.stringify(entry)};
export const ports: ArtPorts<Blob> = {
  fetch,
  urls: URL,
  boxes: caches,
  respond: (blob, headers) => new Response(blob, { headers }),
  later: (run, milliseconds) => void setTimeout(run, milliseconds),
};
export const art = openArt({ origins: ["https://images.example.com"], ports });
`,
    );
    const program = ts.createProgram([file], {
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      types: [],
      lib: ["lib.es2022.d.ts", "lib.dom.d.ts"],
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      allowImportingTsExtensions: true,
    });
    const problems = ts.getPreEmitDiagnostics(program).map((d) => d.messageText);
    expect(problems).toEqual([]);
  }, 30_000);
});

describe("the system's ports", () => {
  it("are absent without a download, object addresses or responses", () => {
    vi.stubGlobal("fetch", undefined);
    expect(systemArtPorts()).toBeUndefined();
  });

  it("send each call to the platform", async () => {
    const calls: string[] = [];
    class Response {
      readonly ok = true;
      constructor(
        readonly body: unknown,
        readonly init: { headers: Record<string, string> },
      ) {}
      headers = { get: (name: string) => this.init.headers[name] ?? null };
      blob = () => Promise.resolve(this.body as { size: number; type: string });
    }
    const blob = { size: 3, type: "image/png" };
    vi.stubGlobal("fetch", (address: string, init: unknown) => {
      calls.push(`fetch ${address} ${JSON.stringify(init)}`);
      return Promise.resolve(new Response(blob, { headers: {} }));
    });
    vi.stubGlobal("Response", Response);
    vi.stubGlobal("caches", undefined);
    vi.stubGlobal("setTimeout", (run: () => void) => {
      calls.push("later");
      run();
    });
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:one");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => void calls.push(`revoke ${url}`));
    const ports = systemArtPorts();
    expect(ports?.boxes).toBeUndefined();
    const art = openArt({ origins: ["https://a.example.com"], ports, limits: { held: 1 } });
    expect(await art.ask("https://a.example.com/1.png")).toBe("blob:one");
    await art.ask("https://a.example.com/2.png");
    const made = ports?.respond(blob, { "x-art-bytes": "3" });
    expect(made?.headers.get("x-art-bytes")).toBe("3");
    expect(calls).toEqual([
      'fetch https://a.example.com/1.png {"credentials":"omit"}',
      'fetch https://a.example.com/2.png {"credentials":"omit"}',
      "later",
      "revoke blob:one",
    ]);
    vi.restoreAllMocks();
  });

  it("take the platform's boxes when it has them", () => {
    const boxes = { open: vi.fn(), delete: vi.fn() };
    vi.stubGlobal("caches", boxes);
    vi.stubGlobal("Response", class {});
    vi.stubGlobal("setTimeout", undefined);
    const ports = systemArtPorts();
    expect(ports?.boxes).toBe(boxes);
    expect(ports?.later).toBeUndefined();
  });

  it("are another page's when given one, each function called on it", async () => {
    const calls: string[] = [];
    const called = (name: string, on: unknown) => calls.push(`${name} ${on === page}`);
    const page = {
      fetch(this: unknown) {
        called("fetch", this);
        return Promise.resolve({ ok: false });
      },
      URL: { createObjectURL: vi.fn(), revokeObjectURL: vi.fn() },
      Response: class {
        readonly from = "page";
      },
      caches: { open: vi.fn(), delete: vi.fn() },
      setTimeout(this: unknown) {
        called("setTimeout", this);
      },
    };
    const ports = systemArtPorts(page);
    await ports?.fetch("https://a.example.com/1.png", { credentials: "omit" });
    ports?.later?.(() => undefined, 5);
    expect(calls).toEqual(["fetch true", "setTimeout true"]);
    expect(ports?.urls).toBe(page.URL);
    expect(ports?.boxes).toBe(page.caches);
    expect(ports?.respond({ size: 1, type: "image/png" }, {})).toMatchObject({ from: "page" });
  });

  it("are absent for a page without them", () => {
    expect(systemArtPorts({})).toBeUndefined();
  });
});
