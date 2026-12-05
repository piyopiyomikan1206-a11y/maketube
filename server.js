import express from "express";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const execFileAsync = promisify(execFile);
const app = express();
const PORT = process.env.PORT || 3000;

const cache = new Map();
const CACHE_TTL_MS = 1000 * 60 * 120;

const rawProxy =
  process.env.YTDLP_PROXY ||
  process.env.REQUEST_PROXY ||
  process.env.PROXY_URL ||
  "";
const proxyBase = rawProxy.trim().replace(/\/+$/, "");

let cookiesFilePath = null;
if (process.env.YTDLP_COOKIES && process.env.YTDLP_COOKIES.trim()) {
  cookiesFilePath = path.join(os.tmpdir(), "yt_cookies.txt");
  fs.writeFileSync(cookiesFilePath, process.env.YTDLP_COOKIES, "utf8");
}

app.get("/", (req, res) => {
  res.json({
    ok: true,
    service: "Maketube yt-dlp Resolver & Stream Proxy",
    proxyEnabled: Boolean(proxyBase),
    proxyMode: proxyBase ? "request-proxy" : "direct",
  });
});

function extractStreamUrlFromText(text) {
  if (!text || typeof text !== "string") return null;
  const lines = text
    .split(/[\r\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const line of lines) {
    if (line.startsWith("http://") || line.startsWith("https://")) {
      return line;
    }
  }
  const match = text.match(/https?:\/\/[^\s"'<>\\]+/);
  return match ? match[0] : null;
}

function extractStreamUrlFromJson(data) {
  if (!data || typeof data !== "object") return null;
  if (typeof data.streamUrl === "string" && data.streamUrl.startsWith("http")) {
    return data.streamUrl;
  }
  if (typeof data.url === "string" && data.url.startsWith("http")) {
    return data.url;
  }
  if (data.data) {
    const nested = extractStreamUrlFromJson(data.data);
    if (nested) return nested;
  }
  return null;
}

async function resolveViaRequestProxy(videoId) {
  if (!proxyBase) return null;

  const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const candidates = [
    `${proxyBase}/resolve?v=${encodeURIComponent(videoId)}`,
    `${proxyBase}?url=${encodeURIComponent(watchUrl)}`,
    `${proxyBase}/${encodeURIComponent(watchUrl)}`,
    `${proxyBase}/${watchUrl}`,
  ];

  for (const endpoint of candidates) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12000);
      const response = await fetch(endpoint, {
        signal: controller.signal,
        headers: {
          "User-Agent": "Mozilla/5.0",
          Accept: "application/json, text/plain, */*",
        },
      });
      clearTimeout(timer);

      if (!response.ok) continue;

      const bodyText = await response.text();
      try {
        const json = JSON.parse(bodyText);
        const url = extractStreamUrlFromJson(json);
        if (url) return url;
      } catch {
        // JSON以外はテキストから抽出
      }

      const plainUrl = extractStreamUrlFromText(bodyText);
      if (plainUrl && !plainUrl.includes("workers.dev")) {
        return plainUrl;
      }
    } catch {
      // 次の候補へ
    }
  }

  return null;
}

async function resolveViaYtDlp(videoId) {
  const targetUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const args = [
    "--no-playlist",
    "--js-runtimes",
    "node",
    "-f",
    "bv*+ba/b",
    "-g",
  ];

  if (cookiesFilePath) {
    args.push("--cookies", cookiesFilePath);
  }

  args.push(targetUrl);

  const { stdout } = await execFileAsync("yt-dlp", args, { timeout: 25000 });
  return extractStreamUrlFromText(stdout);
}

async function getOrResolveStreamUrl(videoId) {
  const cached = cache.get(videoId);
  if (cached && cached.expiresAt > Date.now()) {
    return { streamUrl: cached.streamUrl, cached: true };
  }

  let streamUrl = await resolveViaRequestProxy(videoId);
  if (!streamUrl) {
    streamUrl = await resolveViaYtDlp(videoId);
  }

  if (streamUrl) {
    cache.set(videoId, {
      streamUrl,
      expiresAt: Date.now() + CACHE_TTL_MS,
    });
  }

  return { streamUrl, cached: false };
}

app.get("/resolve", async (req, res) => {
  const videoId = String(req.query.v || "").trim();

  if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
    return res.status(400).json({ error: { message: "Invalid video ID" } });
  }

  try {
    const { streamUrl, cached } = await getOrResolveStreamUrl(videoId);

    if (!streamUrl) {
      return res.status(502).json({
        error: { message: "再生可能なストリームURLが見つかりませんでした。" },
      });
    }

    return res.json({ streamUrl, cached });
  } catch (err) {
    return res.status(500).json({
      error: {
        message:
          "yt-dlp によるストリーム抽出に失敗しました: " +
          (err.stderr || err.message),
      },
    });
  }
});

app.get("/stream", async (req, res) => {
  const videoId = String(req.query.v || "").trim();
  if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
    return res.status(400).json({ error: { message: "Invalid video ID" } });
  }

  let targetUrl;
  try {
    const resolved = await getOrResolveStreamUrl(videoId);
    targetUrl = resolved.streamUrl;
  } catch (err) {
    return res.status(500).json({
      error: {
        message: "ストリームURLの取得に失敗しました: " + (err.stderr || err.message),
      },
    });
  }

  if (!targetUrl) {
    return res.status(502).json({ error: { message: "Stream URL not found" } });
  }

  const headers = {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  };
  if (req.headers.range) {
    headers.Range = req.headers.range;
  }

  try {
    const upstream = await fetch(targetUrl, { headers });
    res.status(upstream.status);

    for (const key of [
      "content-type",
      "content-length",
      "content-range",
      "accept-ranges",
    ]) {
      const val = upstream.headers.get(key);
      if (val) res.setHeader(key, val);
    }

    if (!upstream.body) {
      return res.end();
    }

    const reader = upstream.body.getReader();
    const pump = async () => {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!res.write(Buffer.from(value))) {
          await new Promise((resolve) => res.once("drain", resolve));
        }
      }
      res.end();
    };

    req.on("close", () => {
      reader.cancel().catch(() => {});
    });

    await pump();
  } catch (err) {
    if (!res.headersSent) {
      res
        .status(502)
        .json({ error: { message: "Stream proxy failed: " + err.message } });
    } else {
      res.end();
    }
  }
});

app.listen(PORT, () => {
  console.log(`Resolver running on port ${PORT}`);
});
