import { Router } from "express";
import { db } from "@workspace/db";
import { bookmarksTable, historyTable, macrosTable } from "@workspace/db";
import { eq, desc } from "drizzle-orm";
import { z } from "zod";

const router = Router();

function normalizeUrl(raw: string): string {
  const trimmed = raw.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

async function fetchUrlMeta(url: string): Promise<{ title: string | null; favicon: string | null; canEmbed: boolean }> {
  try {
    const { default: fetch } = await import("node-fetch");
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);

    const response = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml,application/xhtml+xml;q=0.9,*/*;q=0.8",
      },
      signal: controller.signal as any,
    });
    clearTimeout(timeout);

    const xfo = response.headers.get("x-frame-options");
    const csp = response.headers.get("content-security-policy");
    const canEmbed = !xfo && !(csp && csp.includes("frame-ancestors"));

    const contentType = response.headers.get("content-type") || "";
    if (!contentType.includes("text/html")) {
      return { title: null, favicon: null, canEmbed };
    }

    const html = await response.text();
    const titleMatch = html.match(/<title[^>]*>([^<]*)<\/title>/i);
    const title = titleMatch ? titleMatch[1].trim() : null;

    const faviconMatch = html.match(/<link[^>]+rel=["'](?:shortcut )?icon["'][^>]+href=["']([^"']+)["']/i)
      || html.match(/<link[^>]+href=["']([^"']+)["'][^>]+rel=["'](?:shortcut )?icon["']/i);

    let favicon: string | null = null;
    if (faviconMatch) {
      const raw = faviconMatch[1];
      if (/^https?:\/\//i.test(raw)) {
        favicon = raw;
      } else {
        const base = new URL(url);
        favicon = `${base.protocol}//${base.host}${raw.startsWith("/") ? raw : "/" + raw}`;
      }
    } else {
      try {
        const base = new URL(url);
        favicon = `${base.protocol}//${base.host}/favicon.ico`;
      } catch {}
    }

    return { title, favicon, canEmbed };
  } catch {
    return { title: null, favicon: null, canEmbed: false };
  }
}

const proxyFetchSchema = z.object({ url: z.string().min(1) });

router.post("/proxy/fetch", async (req, res) => {
  const parsed = proxyFetchSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "url is required" });
    return;
  }
  const url = normalizeUrl(parsed.data.url);
  try {
    new URL(url);
  } catch {
    res.status(400).json({ error: "Invalid URL" });
    return;
  }

  const meta = await fetchUrlMeta(url);
  const proxyUrl = `/api/proxy/content?url=${encodeURIComponent(url)}`;

  res.json({
    proxyUrl,
    originalUrl: url,
    canEmbed: true,
    title: meta.title,
    favicon: meta.favicon,
  });
});

router.post("/proxy/screenshot", async (req, res) => {
  const parsed = proxyFetchSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "url is required" });
    return;
  }
  const url = normalizeUrl(parsed.data.url);
  try {
    new URL(url);
  } catch {
    res.status(400).json({ error: "Invalid URL" });
    return;
  }

  const meta = await fetchUrlMeta(url);
  res.json({ url, ...meta });
});

// Check if a URL is a Cloudflare endpoint that should NOT be proxied
function isCfEndpoint(href: string, base: URL): boolean {
  try {
    const abs = new URL(href, base.href);
    if (abs.hostname === "challenges.cloudflare.com") return true;
    if (abs.pathname.startsWith("/cdn-cgi/")) return true;
  } catch {}
  return false;
}

function makeProxyUrl(href: string, base: URL): string {
  try {
    const abs = new URL(href, base.href).href;
    // Don't proxy Cloudflare challenge endpoints — let the browser connect directly
    if (isCfEndpoint(href, base)) return abs;
    return `/api/proxy/content?url=${encodeURIComponent(abs)}`;
  } catch {
    return href;
  }
}

function buildInjectedScript(base: URL, macroScripts: string[] = []): string {
  const baseHref = base.href;
  const baseOrigin = base.origin;
  const baseHost = base.host;

  const macroBlock = macroScripts.length > 0
    ? macroScripts.map(s => `try { (function(){\n${s}\n})(); } catch(e) { console.warn('[WebBox macro error]', e); }`).join("\n")
    : "";

  return `<script>
(function() {
  var __BASE = ${JSON.stringify(baseHref)};
  var __ORIGIN = ${JSON.stringify(baseOrigin)};
  var __HOST = ${JSON.stringify(baseHost)};
  // Use location.origin so the proxy URL is always absolute against OUR server,
  // not against the <base href> of the proxied site.
  var __PROXY_HOST = location.origin;
  var __PROXY = __PROXY_HOST + '/api/proxy/content?url=';

  function isCfEndpoint(s) {
    try {
      var u = new URL(s, __BASE);
      if (u.hostname === 'challenges.cloudflare.com') return true;
      if (u.pathname.indexOf('/cdn-cgi/') === 0) return true;
    } catch(e) {}
    return false;
  }

  function toProxy(url) {
    if (!url) return url;
    var s = String(url);
    if (s.startsWith('data:') || s.startsWith('blob:') || s.startsWith('javascript:') || s.startsWith('#')) return s;
    // Already proxied
    if (s.indexOf('/api/proxy/') !== -1 && s.indexOf(__PROXY_HOST) !== -1) return s;
    if (s.startsWith('/api/proxy/')) return __PROXY_HOST + s;
    // Cloudflare challenge endpoints go direct (not through proxy)
    if (isCfEndpoint(s)) {
      try { return new URL(s, __BASE).href; } catch(e) { return s; }
    }
    try {
      var abs = new URL(s, __BASE).href;
      return __PROXY + encodeURIComponent(abs);
    } catch(e) { return s; }
  }

  // Override fetch
  var _fetch = window.fetch;
  window.fetch = function(input, init) {
    try {
      var url = input instanceof Request ? input.url : String(input);
      var proxied = toProxy(url);
      if (proxied !== url) {
        if (input instanceof Request) {
          input = new Request(proxied, input);
        } else {
          input = proxied;
        }
      }
    } catch(e) {}
    return _fetch.apply(this, [input, init]);
  };

  // Override XHR
  var _open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(method, url) {
    var args = Array.prototype.slice.call(arguments);
    try { args[1] = toProxy(String(url)); } catch(e) {}
    return _open.apply(this, args);
  };

  // Intercept link clicks to route through proxy
  document.addEventListener('click', function(e) {
    var el = e.target;
    while (el && el.tagName !== 'A') el = el.parentElement;
    if (!el) return;
    var href = el.getAttribute('href');
    if (!href || href === '#' || href.startsWith('javascript:')) return;
    try {
      var abs = new URL(href, __BASE).href;
      if (!abs.startsWith(__ORIGIN) || true) {
        e.preventDefault();
        e.stopPropagation();
        window.location.href = __PROXY + encodeURIComponent(abs);
      }
    } catch(e2) {}
  }, true);

  // Override history.pushState / replaceState
  var _push = history.pushState;
  var _replace = history.replaceState;
  history.pushState = function(state, title, url) {
    if (url) {
      try { url = toProxy(String(url)); } catch(e) {}
    }
    return _push.call(this, state, title, url);
  };
  history.replaceState = function(state, title, url) {
    if (url) {
      try { url = toProxy(String(url)); } catch(e) {}
    }
    return _replace.call(this, state, title, url);
  };

  // Run macros after page is ready
  ${macroBlock ? `
  function runMacros() {
    ${macroBlock}
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function() { setTimeout(runMacros, 500); });
  } else {
    setTimeout(runMacros, 500);
  }
  window.addEventListener('load', function() { setTimeout(runMacros, 1000); });
  ` : ""}
})();
</script>`;
}

function injectMacroScript(script: string): string {
  return `
(function() {
  'use strict';
  function _webboxNotify(text, variant) {
    window.parent.postMessage({ type: 'WEBBOX_TOAST', text: text, variant: variant || 'success' }, '*');
  }
  ${script}
})();`;
}

function rewriteHtml(html: string, baseUrl: URL, macroScripts: string[] = []): string {
  // Remove existing base tags
  html = html.replace(/<base[^>]*>/gi, "");

  // Build interceptor script with macros embedded
  const injected = buildInjectedScript(baseUrl, macroScripts);

  // Inject interceptor right after <head>
  html = html.replace(/(<head[^>]*>)/i, `$1${injected}`);

  // Rewrite <script src="...">
  html = html.replace(/(<script[^>]+)src=(["'])([^"']+)\2/gi, (m, pre, q, src) => {
    return `${pre}src=${q}${makeProxyUrl(src, baseUrl)}${q}`;
  });

  // Rewrite <link href="..."> (stylesheets, fonts)
  html = html.replace(/(<link[^>]+)href=(["'])([^"']+)\2/gi, (m, pre, q, href) => {
    if (href.startsWith('data:') || href.startsWith('#')) return m;
    return `${pre}href=${q}${makeProxyUrl(href, baseUrl)}${q}`;
  });

  // Rewrite <img src="..."> and <img srcset="...">
  html = html.replace(/(<img[^>]+)src=(["'])([^"']+)\2/gi, (m, pre, q, src) => {
    if (src.startsWith('data:')) return m;
    return `${pre}src=${q}${makeProxyUrl(src, baseUrl)}${q}`;
  });
  html = html.replace(/(<img[^>]+)srcset=(["'])([^"']+)\2/gi, (m, pre, q, srcset) => {
    const rewritten = srcset.replace(/([^\s,]+)(\s+\d+[wx])?/g, (sm: string, u: string, d: string) => {
      if (!u || u.startsWith('data:')) return sm;
      return makeProxyUrl(u, baseUrl) + (d || '');
    });
    return `${pre}srcset=${q}${rewritten}${q}`;
  });

  // Rewrite <source src="..."> and <source srcset="...">
  html = html.replace(/(<source[^>]+)src=(["'])([^"']+)\2/gi, (m, pre, q, src) => {
    if (src.startsWith('data:')) return m;
    return `${pre}src=${q}${makeProxyUrl(src, baseUrl)}${q}`;
  });
  html = html.replace(/(<source[^>]+)srcset=(["'])([^"']+)\2/gi, (m, pre, q, srcset) => {
    const rewritten = srcset.replace(/([^\s,]+)(\s+\d+[wx])?/g, (sm: string, u: string, d: string) => {
      if (!u || u.startsWith('data:')) return sm;
      return makeProxyUrl(u, baseUrl) + (d || '');
    });
    return `${pre}srcset=${q}${rewritten}${q}`;
  });

  // Rewrite <video src> and <audio src>
  html = html.replace(/(<(?:video|audio)[^>]+)src=(["'])([^"']+)\2/gi, (m, pre, q, src) => {
    if (src.startsWith('data:') || src.startsWith('blob:')) return m;
    return `${pre}src=${q}${makeProxyUrl(src, baseUrl)}${q}`;
  });

  // Rewrite <form action="...">
  html = html.replace(/(<form[^>]+)action=(["'])([^"']+)\2/gi, (m, pre, q, action) => {
    if (action.startsWith('javascript:') || action === '#') return m;
    return `${pre}action=${q}${makeProxyUrl(action, baseUrl)}${q}`;
  });

  // Rewrite <a href="...">
  html = html.replace(/(<a[^>]+)href=(["'])([^"']+)\2/gi, (m, pre, q, href) => {
    if (href.startsWith('javascript:') || href === '#' || href.startsWith('mailto:') || href.startsWith('tel:')) return m;
    if (href.startsWith('data:')) return m;
    return `${pre}href=${q}${makeProxyUrl(href, baseUrl)}${q}`;
  });

  // Rewrite inline style url() references
  html = html.replace(/(<[^>]+style=(["'])[^"']*url\([^)]+\)[^"']*\2)/gi, (m) => {
    return m.replace(/url\((['"]?)([^'")\s]+)\1\)/g, (um: string, q2: string, u: string) => {
      if (u.startsWith('data:')) return um;
      return `url(${q2}${makeProxyUrl(u, baseUrl)}${q2})`;
    });
  });

  // Rewrite <style> blocks
  html = html.replace(/(<style[^>]*>)([\s\S]*?)(<\/style>)/gi, (m, open, css, close) => {
    const rewrittenCss = css.replace(/url\((['"]?)([^'")\s]+)\1\)/g, (um: string, q2: string, u: string) => {
      if (u.startsWith('data:')) return um;
      return `url(${q2}${makeProxyUrl(u, baseUrl)}${q2})`;
    });
    return `${open}${rewrittenCss}${close}`;
  });

  return html;
}

// Load all enabled macros from the database
async function loadEnabledMacros(): Promise<{ urlPattern: string; script: string }[]> {
  try {
    const macros = await db
      .select({ urlPattern: macrosTable.urlPattern, script: macrosTable.script })
      .from(macrosTable)
      .where(eq(macrosTable.enabled, true));
    return macros;
  } catch {
    return [];
  }
}

// Find macros matching the given URL
function findMatchingMacros(url: string, macros: { urlPattern: string; script: string }[]): string[] {
  return macros
    .filter(m => {
      try {
        const pattern = m.urlPattern.trim();
        // Support glob-style wildcards and plain hostname matches
        if (pattern.includes("*")) {
          const regex = new RegExp("^" + pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$");
          return regex.test(url);
        }
        return url.includes(pattern);
      } catch {
        return false;
      }
    })
    .map(m => injectMacroScript(m.script));
}

// Seed the default playmogo.com auto-play macro if no macros exist
async function seedDefaultMacros() {
  try {
    const existing = await db.select({ id: macrosTable.id }).from(macrosTable).limit(1);
    if (existing.length === 0) {
      await db.insert(macrosTable).values({
        title: "PlayMogo Auto-Play",
        urlPattern: "playmogo.com",
        script: `// Auto-click the Video.js play button and notify WebBox
function tryClickPlay() {
  var btn = document.querySelector('.vjs-big-play-button') ||
            document.querySelector('.vjs-big-play-button > .vjs-icon-placeholder');
  if (btn) {
    var parent = btn.closest('.vjs-big-play-button') || btn;
    parent.click();
    _webboxNotify('Video Play Successfully', 'success');
    return true;
  }
  // Also try native video element
  var video = document.querySelector('video');
  if (video && video.paused) {
    video.play().then(function() {
      _webboxNotify('Video Play Successfully', 'success');
    }).catch(function() {});
    return true;
  }
  return false;
}
if (!tryClickPlay()) {
  var _obs = new MutationObserver(function() {
    if (tryClickPlay()) _obs.disconnect();
  });
  if (document.body) {
    _obs.observe(document.body, { childList: true, subtree: true });
  }
  setTimeout(tryClickPlay, 1500);
  setTimeout(tryClickPlay, 3000);
  setTimeout(tryClickPlay, 6000);
}`,
        enabled: true,
      });
    }
  } catch {
    // Table may not exist yet during first boot; ignore
  }
}

// Run seed once at startup (non-blocking)
seedDefaultMacros().catch(() => {});

async function handleProxyContent(req: any, res: any) {
  const rawUrl = req.query.url as string;
  if (!rawUrl) {
    res.status(400).send("Missing url parameter");
    return;
  }

  let url: string;
  try {
    url = normalizeUrl(rawUrl);
    new URL(url);
  } catch {
    res.status(400).send("Invalid URL");
    return;
  }

  try {
    const { default: fetch } = await import("node-fetch");
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20000);

    const response = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml,application/xhtml+xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        "Accept-Encoding": "identity",
      },
      redirect: "follow",
      signal: controller.signal as any,
    });
    clearTimeout(timeout);

    const contentType = response.headers.get("content-type") || "text/html";

    // Strip embedding-blocking headers
    res.removeHeader("x-frame-options");
    res.removeHeader("X-Frame-Options");
    res.setHeader("Content-Security-Policy", "default-src * 'unsafe-inline' 'unsafe-eval' data: blob:;");

    if (contentType.includes("text/css")) {
      let css = await response.text();
      const finalUrl2 = response.url || url;
      const cssBase = new URL(finalUrl2);
      css = css.replace(/url\((['"]?)([^'")\s]+)\1\)/g, (_m: string, q2: string, u: string) => {
        if (u.startsWith('data:') || u.startsWith('blob:')) return _m;
        return `url(${q2}${makeProxyUrl(u, cssBase)}${q2})`;
      });
      res.setHeader("Content-Type", "text/css; charset=utf-8");
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.send(css);
      return;
    }

    if (!contentType.includes("text/html")) {
      res.setHeader("Content-Type", contentType);
      res.setHeader("Access-Control-Allow-Origin", "*");
      const buffer = Buffer.from(await response.arrayBuffer());
      res.send(buffer);
      return;
    }

    let html = await response.text();
    const finalUrl = response.url || url;
    const baseUrl = new URL(finalUrl);

    // Detect Cloudflare / bot-protection challenge pages
    const isCfChallenge = html.includes("cf_chl_opt") || html.includes("challenges.cloudflare.com") || (response.status === 403 && html.includes("cloudflare"));
    const isBotBlocked = html.includes("Just a moment") || html.includes("Checking if the site connection is secure") || html.includes("DDoS protection by");

    if (isCfChallenge || isBotBlocked) {
      // Redirect the iframe to the real URL so the user's browser solves the
      // Cloudflare challenge natively. After the challenge is complete, the
      // real page loads in the iframe.
      res.redirect(302, url);
      return;
    }

    // Load and inject matching macros
    const allMacros = await loadEnabledMacros();
    const matchingScripts = findMatchingMacros(finalUrl, allMacros);

    html = rewriteHtml(html, baseUrl, matchingScripts);

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(html);
  } catch (err: any) {
    req.log.error({ err }, "Proxy content fetch failed");
    const errorHtml = `<!DOCTYPE html><html><head><title>Error</title><style>
      body { font-family: system-ui, sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; background: #0f172a; color: #94a3b8; }
      .box { text-align: center; padding: 2rem; max-width: 400px; }
      h2 { color: #f1f5f9; margin-bottom: 0.5rem; font-size: 1.25rem; }
      p { font-size: 0.875rem; line-height: 1.6; margin: 0.5rem 0; }
      a { color: #38bdf8; text-decoration: none; }
      a:hover { text-decoration: underline; }
    </style></head><body><div class="box">
      <h2>Could not load this page</h2>
      <p>${err?.name === "AbortError" ? "The request timed out." : (err?.message || "The site is unavailable.")}</p>
      <p><a href="${url}" target="_top">Try opening directly &rarr;</a></p>
    </div></body></html>`;
    res.status(502).send(errorHtml);
  }
}

router.get("/proxy/content", handleProxyContent);
router.post("/proxy/content", handleProxyContent);

// ─── Macros API ──────────────────────────────────────────────────────────────

const macroInputSchema = z.object({
  title: z.string().min(1),
  urlPattern: z.string().min(1),
  script: z.string().min(1),
  enabled: z.boolean().optional().default(true),
});

const macroToggleSchema = z.object({ enabled: z.boolean() });

router.get("/proxy/macros", async (req, res) => {
  const macros = await db
    .select()
    .from(macrosTable)
    .orderBy(desc(macrosTable.createdAt));
  res.json(macros.map(m => ({ ...m, createdAt: m.createdAt.toISOString() })));
});

router.post("/proxy/macros", async (req, res) => {
  const parsed = macroInputSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "title, urlPattern, and script are required" });
    return;
  }
  const [macro] = await db
    .insert(macrosTable)
    .values({
      title: parsed.data.title,
      urlPattern: parsed.data.urlPattern,
      script: parsed.data.script,
      enabled: parsed.data.enabled ?? true,
    })
    .returning();
  res.status(201).json({ ...macro, createdAt: macro.createdAt.toISOString() });
});

router.patch("/proxy/macros/:id", async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  const parsed = macroToggleSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "enabled (boolean) is required" });
    return;
  }
  const [macro] = await db
    .update(macrosTable)
    .set({ enabled: parsed.data.enabled })
    .where(eq(macrosTable.id, id))
    .returning();
  if (!macro) {
    res.status(404).json({ error: "Macro not found" });
    return;
  }
  res.json({ ...macro, createdAt: macro.createdAt.toISOString() });
});

router.delete("/proxy/macros/:id", async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  await db.delete(macrosTable).where(eq(macrosTable.id, id));
  res.status(204).send();
});

// ─── Bookmarks API ───────────────────────────────────────────────────────────

router.get("/proxy/bookmarks", async (req, res) => {
  const bookmarks = await db
    .select()
    .from(bookmarksTable)
    .orderBy(desc(bookmarksTable.createdAt));
  res.json(bookmarks.map(b => ({ ...b, createdAt: b.createdAt.toISOString() })));
});

const bookmarkInputSchema = z.object({
  url: z.string().min(1),
  title: z.string().min(1),
  favicon: z.string().nullable().optional(),
});

router.post("/proxy/bookmarks", async (req, res) => {
  const parsed = bookmarkInputSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "url and title are required" });
    return;
  }
  const [bookmark] = await db
    .insert(bookmarksTable)
    .values({
      url: parsed.data.url,
      title: parsed.data.title,
      favicon: parsed.data.favicon ?? null,
    })
    .returning();
  res.status(201).json({ ...bookmark, createdAt: bookmark.createdAt.toISOString() });
});

router.delete("/proxy/bookmarks/:id", async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  await db.delete(bookmarksTable).where(eq(bookmarksTable.id, id));
  res.status(204).send();
});

// ─── History API ─────────────────────────────────────────────────────────────

const historyInputSchema = z.object({
  url: z.string().min(1),
  title: z.string().min(1),
  favicon: z.string().nullable().optional(),
});

router.get("/proxy/history", async (req, res) => {
  const limit = parseInt((req.query.limit as string) || "20", 10);
  const entries = await db
    .select()
    .from(historyTable)
    .orderBy(desc(historyTable.visitedAt))
    .limit(isNaN(limit) ? 20 : limit);
  res.json(entries.map(e => ({ ...e, visitedAt: e.visitedAt.toISOString() })));
});

router.post("/proxy/history", async (req, res) => {
  const parsed = historyInputSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "url and title are required" });
    return;
  }
  const [entry] = await db
    .insert(historyTable)
    .values({
      url: parsed.data.url,
      title: parsed.data.title,
      favicon: parsed.data.favicon ?? null,
    })
    .returning();
  res.status(201).json({ ...entry, visitedAt: entry.visitedAt.toISOString() });
});

export default router;
