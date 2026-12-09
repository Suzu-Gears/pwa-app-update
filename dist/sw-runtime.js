"use strict";
(() => {
  // src/shared.ts
  var UPDATE_QUERY_PARAM = "app-update";
  var CLEAR_CACHES_MESSAGE = "pwa-app-update:clear-caches";
  var BUILD_INFO_FILES = ["version.json", "cache-manifest.json", "sw.js"];
  var ATTEMPT_TTL_MS = 10 * 60 * 1e3;
  var matchesRule = (path, rule) => !!rule && ((rule.paths?.includes(path) ?? false) || (rule.prefixes?.some((prefix) => path.startsWith(prefix)) ?? false));
  var isEntryPath = (path) => path === "" || path === "index.html";
  var isPassthroughPath = (path, config2) => BUILD_INFO_FILES.includes(path) || matchesRule(path, config2.passthrough);
  var isShellPath = (path, config2) => !isEntryPath(path) && !isPassthroughPath(path, config2) && matchesRule(path, config2.shell ?? { prefixes: [""] });
  var isKeepAssetPath = (path, config2) => !isPassthroughPath(path, config2) && !isShellPath(path, config2) && matchesRule(path, config2.keepAssets);
  function normalizeCacheManifest(raw) {
    if (!raw || typeof raw !== "object") return null;
    const source = raw;
    if (source.version === void 0 || !Array.isArray(source.files)) return null;
    const files = [];
    for (const value of source.files) {
      if (typeof value === "string" && value) {
        files.push({ path: value, size: 0 });
      } else if (value && typeof value === "object") {
        const { path, size } = value;
        const n = Number(size);
        if (typeof path === "string" && path) files.push({ path, size: Number.isFinite(n) && n > 0 ? n : 0 });
      }
    }
    return {
      version: String(source.version),
      totalSize: files.reduce((sum, f) => sum + f.size, 0),
      files
    };
  }

  // src/sw-runtime.ts
  var config = self.__PWA_APP_UPDATE_CONFIG__;
  var CACHE_NAME = config.cacheName;
  var scope = () => self.registration.scope;
  var scopeUrl = (path) => new URL(path, scope()).toString();
  var toPath = (url) => {
    const scopePath = new URL(scope()).pathname;
    return url.pathname.startsWith(scopePath) ? url.pathname.slice(scopePath.length) : null;
  };
  var isHtmlResponse = (response) => (response.headers.get("Content-Type") ?? "").includes("text/html");
  var stripRedirect = async (response) => {
    if (!response.redirected) return response;
    const body = await response.blob();
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
  var classify = (request) => {
    if (request.method !== "GET") return null;
    const url = new URL(request.url);
    if (url.origin !== self.location.origin) return null;
    if (url.searchParams.has(UPDATE_QUERY_PARAM)) return null;
    const path = toPath(url);
    if (path === null || isPassthroughPath(path, config)) return null;
    if (request.mode === "navigate") {
      return isEntryPath(path) || config.spaFallback !== false ? "entry" : null;
    }
    if (isShellPath(path, config)) return "shell";
    if (isKeepAssetPath(path, config)) return "keep";
    return null;
  };
  var precacheAppShell = async () => {
    const cache = await caches.open(CACHE_NAME);
    try {
      if (!await cache.match(scope())) {
        const response = await fetch(scopeUrl("index.html"), { cache: "no-store" });
        if (response.status === 200 && isHtmlResponse(response)) {
          const shell = await stripRedirect(response);
          await cache.put(scopeUrl("index.html"), shell.clone());
          await cache.put(scope(), shell);
        }
      }
    } catch {
    }
    const precacheShell = async () => {
      const res = await fetch(scopeUrl(`cache-manifest.json?t=${Date.now()}`), { cache: "no-store" });
      if (!res.ok) return;
      const manifest = normalizeCacheManifest(await res.json());
      if (!manifest) return;
      await Promise.all(
        manifest.files.map((f) => f.path).filter((path) => isShellPath(path, config)).map(async (path) => {
          const url = scopeUrl(path);
          if (await cache.match(url, { ignoreVary: true })) return;
          try {
            const response = await fetch(url);
            if (response.status === 200 && !isHtmlResponse(response)) await cache.put(url, await stripRedirect(response));
          } catch {
          }
        })
      );
    };
    try {
      await precacheShell();
    } catch {
    }
    return await cache.match(scope()) !== void 0;
  };
  var putInCache = async (cache, key, response) => {
    try {
      await cache.put(key, await stripRedirect(response));
    } catch {
    }
  };
  var respond = async (request, kind) => {
    const cache = await caches.open(CACHE_NAME);
    const key = kind === "entry" ? scope() : request;
    const cached = await cache.match(key, { ignoreVary: true });
    if (cached) return kind === "entry" ? stripRedirect(cached) : cached;
    try {
      const isRange = kind === "keep" && config.keepAssets?.rangeRequests === true && request.headers.has("range");
      const response = isRange ? await fetch(request.url, { credentials: "same-origin" }) : await fetch(request);
      const storable = response.status === 200 && kind === "entry" === isHtmlResponse(response);
      if (storable) {
        const saving = putInCache(cache, isRange ? request.url : key, response.clone());
        if (request.destination === "") await saving;
      }
      return response;
    } catch (error) {
      if (kind === "entry") {
        const fallback = await cache.match(scope());
        if (fallback) return stripRedirect(fallback);
      }
      throw error;
    }
  };
  self.addEventListener("install", (event) => {
    event.waitUntil(
      (async () => {
        await precacheAppShell();
        await self.skipWaiting();
      })()
    );
  });
  self.addEventListener("activate", (event) => {
    event.waitUntil(
      (async () => {
        const prefixes = config.deleteCaches ?? [];
        if (prefixes.length > 0) {
          const names = await caches.keys();
          await Promise.all(
            names.filter((name) => name !== CACHE_NAME && prefixes.some((p) => name.startsWith(p))).map((name) => caches.delete(name))
          );
        }
        await self.clients.claim();
      })()
    );
  });
  self.addEventListener("message", (event) => {
    const data = event.data;
    if (data?.type !== CLEAR_CACHES_MESSAGE) return;
    const port = event.ports[0];
    port?.postMessage({ type: "accepted" });
    event.waitUntil(
      (async () => {
        let ok = false;
        try {
          await caches.delete(CACHE_NAME);
          ok = await precacheAppShell();
        } catch {
        }
        port?.postMessage({ type: "done", ok });
      })()
    );
  });
  self.addEventListener("fetch", (event) => {
    const kind = classify(event.request);
    if (!kind) return;
    event.respondWith(respond(event.request, kind));
    event.stopImmediatePropagation();
  });
  self.pwaAppUpdate = {
    config,
    handles: (request) => classify(request) !== null
  };
})();
