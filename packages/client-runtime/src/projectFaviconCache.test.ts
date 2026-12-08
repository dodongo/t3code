import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts";

import {
  createProjectFaviconCache,
  PROJECT_FAVICON_CACHE_MAX_BYTES,
  PROJECT_FAVICON_CACHE_MAX_ENTRIES,
  PROJECT_FAVICON_MAX_DATA_URL_LENGTH,
  type ProjectFaviconEntry,
  type ProjectFaviconStorage,
} from "./projectFaviconCache.ts";

const target = { environmentId: EnvironmentId.make("remote"), cwd: "/workspace" };
const url = "https://remote.test/api/assets/token-a/vabc-icon.svg";
const image = "data:image/png;base64,aWNvbg==";
const signal = () => new AbortController().signal;

function fixture() {
  const records = new Map<string, ProjectFaviconEntry>();
  const load = vi.fn(async () => image);
  const storage: ProjectFaviconStorage = {
    list: async () => [...records.values()],
    put: async (key, entry) => {
      records.set(key, entry);
    },
    remove: async (key) => {
      records.delete(key);
    },
  };
  return {
    storage,
    load,
    records,
    cache: createProjectFaviconCache({ storage, load }),
  };
}

describe("persistent project favicon cache", () => {
  it("isolates environments, workspaces, and icon selections", async () => {
    const { cache } = fixture();
    await cache.resolve(target, url, signal());
    expect(cache.peek({ ...target, faviconPath: null })).toBe(image);
    expect(cache.peek({ ...target, faviconPath: "brand.svg" })).toBeNull();
    expect(cache.peek({ ...target, cwd: "/other" })).toBeNull();
    expect(cache.peek({ ...target, environmentId: EnvironmentId.make("other") })).toBeNull();
  });

  it("bounds individual images, total bytes, and entry count in storage", async () => {
    const { cache, load, records } = fixture();
    load.mockResolvedValueOnce(
      `data:image/png;base64,${"a".repeat(PROJECT_FAVICON_MAX_DATA_URL_LENGTH)}`,
    );
    expect(await cache.resolve(target, url, signal())).toBe(url);
    expect(cache.peek(target)).toBeNull();
    const large = `data:image/png;base64,${"a".repeat(PROJECT_FAVICON_MAX_DATA_URL_LENGTH - 32)}`;
    load.mockResolvedValue(large);
    for (let i = 0; i < 40; i++) {
      await cache.resolve({ ...target, cwd: `/large-${i}` }, url, signal());
    }
    await cache.flush();
    expect(
      [...records.values()].reduce((total, entry) => total + entry.dataUrl.length, 0),
    ).toBeLessThanOrEqual(PROJECT_FAVICON_CACHE_MAX_BYTES);
    expect(cache.peek({ ...target, cwd: "/large-0" })).toBeNull();
    expect(cache.peek({ ...target, cwd: "/large-39" })).toBe(large);
    load.mockResolvedValue(image);
    for (let i = 0; i <= PROJECT_FAVICON_CACHE_MAX_ENTRIES; i++) {
      await cache.resolve({ ...target, cwd: `/small-${i}` }, url, signal());
    }
    await cache.flush();
    expect(records.size).toBe(PROJECT_FAVICON_CACHE_MAX_ENTRIES);
    expect(cache.peek({ ...target, cwd: "/small-0" })).toBeNull();
  });
<<<<<<< HEAD

  it("evicts a stale cached icon when the replacement exceeds cache limits while keeping it on transient failures", async () => {
    const svgHeaders = { "content-type": "image/svg+xml" };
    const fetch = vi.fn(async () => new Response("<svg/>", { headers: svgHeaders }));
    const { storage, records } = fixture();
    const load = createProjectFaviconImageLoader({ fetch, downscale: async () => image });
    const cache = createProjectFaviconCache({ storage, load });
    const urlV2 = url.replace("vabc", "v2");
    const urlV3 = url.replace("vabc-icon.svg", "v3-icon.png");
    const v1DataUrl = await cache.resolve(target, url, signal());
    await cache.flush();
    expect(cache.peek(target)).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(records.size).toBe(1);
    fetch.mockRejectedValueOnce(new Error("offline"));
    expect(await cache.resolve(target, urlV2, signal())).toBe(v1DataUrl);
    expect(cache.peek(target)).toBe(v1DataUrl);
    expect(records.size).toBe(1);
    fetch.mockResolvedValueOnce(
      new Response(new Uint8Array(PROJECT_FAVICON_MAX_DATA_URL_LENGTH), { headers: svgHeaders }),
    );
    expect(await cache.resolve(target, urlV2, signal())).toBe(urlV2);
    await cache.flush();
    expect(cache.peek(target)).toBeNull();
    expect(records.size).toBe(0);
    expect(await cache.resolve(target, url, signal())).toBe(v1DataUrl);
    const largePng = { "content-type": "image/png", "content-length": String(4 * 1024 * 1024 + 1) };
    fetch.mockResolvedValueOnce(new Response(null, { headers: largePng }));
    expect(await cache.resolve(target, urlV3, signal())).toBe(urlV3);
    await cache.flush();
    expect(cache.peek(target)).toBeNull();
    expect(records.size).toBe(0);
  });
||||||| parent of 2a003dffab (Fork diff v0.1.13..dg/custom)

  it("skips corrupt records and tolerates unavailable storage", async () => {
    const corrupt = createProjectFaviconCache({
      storage: {
        list: async () => [
          { ...target, faviconPath: null, revision: "r", dataUrl: image },
          { ...target, cwd: "/broken", faviconPath: null, revision: "r", dataUrl: "not-an-image" },
          "garbage",
        ],
        put: async () => {},
        remove: async () => {},
      },
      load: async () => replacement,
    });
    await corrupt.hydrate();
    expect(corrupt.peek(target)).toBe(image);
    expect(corrupt.peek({ ...target, cwd: "/broken" })).toBeNull();

    const unavailable = createProjectFaviconCache({
      storage: {
        list: async () => {
          throw new Error("storage unavailable");
        },
        put: async () => {
          throw new Error("quota exceeded");
        },
        remove: async () => {
          throw new Error("quota exceeded");
        },
      },
      load: async () => image,
    });
    expect(await unavailable.resolve(target, url, signal())).toBe(image);
    await unavailable.flush();
    expect(unavailable.peek(target)).toBe(image);
  });
});

describe("project favicon image loader", () => {
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16"/></svg>';
  const svgBase64 = btoa(svg);

  function loader(response: Response, downscale = vi.fn(async () => replacement)) {
    return {
      downscale,
      load: createProjectFaviconImageLoader({ fetch: async () => response, downscale }),
    };
  }

  it("falls back to the file extension when the response has no image type", async () => {
    const { load } = loader(new Response(svg, { headers: { "content-type": "text/plain" } }));
    expect(await load(url, signal())).toBe(`data:image/svg+xml;base64,${svgBase64}`);
  });

  it("downscales large bitmaps and refuses large vector icons", async () => {
    const bytes = new Uint8Array(PROJECT_FAVICON_MAX_DATA_URL_LENGTH);
    const bitmap = loader(new Response(bytes, { headers: { "content-type": "image/png" } }));
    expect(await bitmap.load("https://remote.test/api/assets/t/v1-icon.png", signal())).toBe(
      replacement,
    );
    expect(bitmap.downscale).toHaveBeenCalledWith(
      expect.objectContaining({ mimeType: "image/png", bytes }),
      expect.any(AbortSignal),
    );
    const vector = loader(new Response(bytes, { headers: { "content-type": "image/svg+xml" } }));
    await expect(vector.load(url, signal())).rejects.toThrow("exceeds the cache limit");
    expect(vector.downscale).not.toHaveBeenCalled();
  });

  it("stops reading a response that exceeds the source limit", async () => {
    let pulled = 0;
    const chunk = new Uint8Array(1024 * 1024);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(chunk);
      },
    });
    const { load, downscale } = loader(
      new Response(stream, { headers: { "content-type": "image/png" } }),
    );
    await expect(load(url, signal())).rejects.toThrow("too large");
    expect(pulled).toBeLessThan(PROJECT_FAVICON_MAX_SOURCE_BYTES / chunk.byteLength + 3);
    expect(downscale).not.toHaveBeenCalled();
    let cancelled = false;
    const declaredStream = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    const declared = loader(
      new Response(declaredStream, {
        headers: { "content-type": "image/png", "content-length": String(2 ** 40) },
      }),
    );
    await expect(declared.load(url, signal())).rejects.toThrow("too large");
    expect(cancelled).toBe(true);
    expect(declared.downscale).not.toHaveBeenCalled();
  });
=======
>>>>>>> 2a003dffab (Fork diff v0.1.13..dg/custom)
});
