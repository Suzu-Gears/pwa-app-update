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
  var isHashedPath = (path, config2) => path.startsWith(`${config2.assetsDir ?? "assets"}/`);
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
  function listReferencedAssetPaths(html, base, assetsDir = "assets") {
    const origin = "https://app.invalid";
    const baseUrl = new URL(base, origin);
    const assetsPrefix = `${baseUrl.pathname}${assetsDir}/`;
    const paths = [];
    for (const match of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
      try {
        const url = new URL(match[1], baseUrl);
        if (url.origin === origin && url.pathname.startsWith(assetsPrefix)) {
          paths.push(url.pathname.slice(baseUrl.pathname.length));
        }
      } catch {
      }
    }
    return paths;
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
  var PRECACHE_RETRY_DELAYS_MS = [1e3, 3e3];
  var fetchEntry = async (signal) => {
    const response = await fetch(scopeUrl("index.html"), { cache: "no-store", signal });
    return response.status === 200 && isHtmlResponse(response) ? stripRedirect(response) : null;
  };
  var fetchShellPaths = async (signal) => {
    try {
      const res = await fetch(scopeUrl(`cache-manifest.json?t=${Date.now()}`), { cache: "no-store", signal });
      const manifest = res.ok ? normalizeCacheManifest(await res.json()) : null;
      return manifest && manifest.files.map((f) => f.path).filter((path) => isShellPath(path, config));
    } catch {
      return null;
    }
  };
  var ensureCached = async (cache, path, refresh = false) => {
    const url = scopeUrl(path);
    try {
      if (await cache.match(url, { ignoreVary: true })) return true;
      for (const mode of refresh ? ["no-cache", "reload"] : ["default", "reload"]) {
        const response = await fetch(url, { cache: mode });
        if (response.status === 200 && !isHtmlResponse(response)) {
          await cache.put(url, await stripRedirect(response));
          return true;
        }
      }
    } catch {
    }
    return false;
  };
  var ensureAllCached = async (cache, paths) => (await Promise.all(paths.map((path) => ensureCached(cache, path)))).every(Boolean);
  var referencedBy = async (entry) => listReferencedAssetPaths(await entry.clone().text(), new URL(scope()).pathname, config.assetsDir);
  var precacheOnce = async (cache, isLast) => {
    const shellPaths = await fetchShellPaths();
    const ensureShell = async (refresh) => {
      const results = await Promise.all(
        (shellPaths ?? []).map(async (path) => {
          const hashed = isHashedPath(path, config);
          return await ensureCached(cache, path, refresh && !hashed) || !hashed;
        })
      );
      return shellPaths !== null && results.every(Boolean);
    };
    const saved = await cache.match(scope());
    if (saved && await ensureAllCached(cache, await referencedBy(saved))) return ensureShell(false);
    const entry = await fetchEntry();
    if (!entry) return false;
    const referenced = await referencedBy(entry);
    const sameDeploy = shellPaths !== null && referenced.every((path) => shellPaths.includes(path));
    if (!sameDeploy && !isLast) return false;
    if (!await ensureAllCached(cache, referenced)) return false;
    const oldFiles = (await cache.keys()).filter((request) => {
      const path = toPath(new URL(request.url));
      return path !== null && isShellPath(path, config) && !isHashedPath(path, config);
    });
    await Promise.all(oldFiles.map((request) => cache.delete(request)));
    await cache.put(scopeUrl("index.html"), entry.clone());
    await cache.put(scope(), entry);
    return await ensureShell(true) && sameDeploy;
  };
  var precacheAppShell = async () => {
    for (let i = 0; i <= PRECACHE_RETRY_DELAYS_MS.length; i++) {
      if (i > 0) await new Promise((resolve) => setTimeout(resolve, PRECACHE_RETRY_DELAYS_MS[i - 1]));
      const cache = await caches.open(CACHE_NAME);
      const complete = await precacheOnce(cache, i === PRECACHE_RETRY_DELAYS_MS.length).catch(() => false);
      if (complete || !navigator.onLine) break;
    }
  };
  var FILL_SHARE_LIMIT_MS = 15e3;
  var filling = null;
  var fillingSince = 0;
  var fillAppShell = () => {
    if (filling && Date.now() - fillingSince < FILL_SHARE_LIMIT_MS) return filling;
    fillingSince = Date.now();
    const run = filling = precacheAppShell().finally(() => {
      if (filling === run) filling = null;
    });
    return run;
  };
  var REDOWNLOAD_LIMIT_MS = 45e3;
  var downloadAppShell = async (signal) => {
    const [entry, shellPaths] = await Promise.all([fetchEntry(signal), fetchShellPaths(signal)]);
    if (!entry || !shellPaths) throw new Error("index.html \u304B cache-manifest.json \u304C\u53D6\u308C\u306A\u3044");
    if (!(await referencedBy(entry)).every((path) => shellPaths.includes(path))) throw new Error("\u914D\u4FE1\u306E\u5207\u308A\u66FF\u308F\u308A\u306E\u9014\u4E2D");
    const files = await Promise.all(
      shellPaths.map(async (path) => {
        const response = await fetch(scopeUrl(path), { cache: "reload", signal });
        if (response.status !== 200 || isHtmlResponse(response)) throw new Error(path);
        const { status, statusText, headers } = response;
        return [path, new Response(await response.blob(), { status, statusText, headers })];
      })
    );
    return [...files, ["index.html", entry.clone()], ["", entry]];
  };
  var putInCache = async (cache, key, response) => {
    try {
      await cache.put(key, await stripRedirect(response));
    } catch {
    }
  };
  var respondEntry = async (event) => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(scope(), { ignoreVary: true });
    if (cached && await ensureAllCached(cache, await referencedBy(cached))) return stripRedirect(cached);
    try {
      const response = await fetch(event.request);
      event.waitUntil(fillAppShell());
      return response;
    } catch (error) {
      if (cached) return stripRedirect(cached);
      throw error;
    }
  };
  var respond = async (request, kind) => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(request, { ignoreVary: true });
    if (cached) return cached;
    const isRange = kind === "keep" && config.keepAssets?.rangeRequests === true && request.headers.has("range");
    let response = isRange ? await fetch(request.url, { credentials: "same-origin" }) : await fetch(request);
    if (kind === "shell" && isHashedPath(toPath(new URL(request.url)) ?? "", config) && isHtmlResponse(response)) {
      response = await fetch(request.url, { cache: "reload", credentials: "same-origin" });
      if (isHtmlResponse(response)) return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
    }
    const storable = response.status === 200 && !isHtmlResponse(response);
    if (storable) {
      const saving = putInCache(cache, isRange ? request.url : request, response.clone());
      if (request.destination === "") await saving;
    }
    return response;
  };
  self.addEventListener("install", (event) => {
    event.waitUntil(
      (async () => {
        await fillAppShell();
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
        const abort = new AbortController();
        const timer = setTimeout(() => abort.abort(), REDOWNLOAD_LIMIT_MS);
        try {
          const files = await downloadAppShell(abort.signal);
          await caches.delete(CACHE_NAME);
          const cache = await caches.open(CACHE_NAME);
          for (const [path, response] of files) await cache.put(scopeUrl(path), response);
          ok = true;
        } catch {
        }
        clearTimeout(timer);
        port?.postMessage({ type: "done", ok });
      })()
    );
  });
  self.addEventListener("fetch", (event) => {
    const kind = classify(event.request);
    if (!kind) return;
    event.respondWith(kind === "entry" ? respondEntry(event) : respond(event.request, kind));
    event.stopImmediatePropagation();
  });
  self.pwaAppUpdate = {
    config,
    handles: (request) => classify(request) !== null
  };
})();
