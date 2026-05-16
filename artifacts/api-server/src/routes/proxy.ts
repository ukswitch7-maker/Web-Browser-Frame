import { Router } from "express";
import { db } from "@workspace/db";
import { bookmarksTable, historyTable } from "@workspace/db";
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

router.get("/proxy/content", async (req, res) => {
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
    const timeout = setTimeout(() => controller.abort(), 15000);

    const response = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml,application/xhtml+xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
      },
      redirect: "follow",
      signal: controller.signal as any,
    });
    clearTimeout(timeout);

    const contentType = response.headers.get("content-type") || "text/html";

    res.setHeader("X-Frame-Options", "SAMEORIGIN");
    res.setHeader("Content-Security-Policy", "default-src * 'unsafe-inline' 'unsafe-eval' data: blob:");
    res.removeHeader("x-frame-options");

    if (!contentType.includes("text/html")) {
      res.setHeader("Content-Type", contentType);
      const buffer = await response.buffer();
      res.send(buffer);
      return;
    }

    let html = await response.text();
    const baseUrl = new URL(response.url || url);

    html = html.replace(/<base[^>]*>/gi, "");
    html = html.replace(/<head([^>]*)>/i, `<head$1><base href="${baseUrl.origin}${baseUrl.pathname}">`);

    html = html.replace(/<a\s([^>]*?)href=["']([^"'#][^"']*)["']/gi, (match, attrs, href) => {
      try {
        const absolute = new URL(href, baseUrl.href).href;
        const proxied = `/api/proxy/content?url=${encodeURIComponent(absolute)}`;
        return `<a ${attrs}href="${proxied}"`;
      } catch {
        return match;
      }
    });

    html = html.replace(/<form([^>]*?)action=["']([^"']+)["']/gi, (match, attrs, action) => {
      try {
        const absolute = new URL(action, baseUrl.href).href;
        return `<form${attrs}action="${absolute}"`;
      } catch {
        return match;
      }
    });

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(html);
  } catch (err: any) {
    req.log.error({ err }, "Proxy content fetch failed");
    const errorHtml = `<!DOCTYPE html><html><head><title>Error</title><style>
      body { font-family: sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; background: #0f172a; color: #94a3b8; }
      .box { text-align: center; padding: 2rem; }
      h2 { color: #f1f5f9; margin-bottom: 0.5rem; }
      a { color: #38bdf8; }
    </style></head><body><div class="box">
      <h2>Could not load this page</h2>
      <p>${err?.message || "The request timed out or the site is unavailable."}</p>
      <p><a href="${url}" target="_top">Open directly in browser</a></p>
    </div></body></html>`;
    res.status(502).send(errorHtml);
  }
});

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
