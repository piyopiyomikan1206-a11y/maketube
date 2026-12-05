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
    service: "Maketube yt-dlp Resolver",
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

      const contentType = response.headers.get("content-type") || "";
      const bodyText = await response.text();

      if (contentType.includes("application/json")) {
        try {
          const json = JSON.parse(bodyText);
          const url = extractStreamUrlFromJson(json);
          if (url) return url;
        } catch {
          // JSONパース失敗時はテキスト探索へ
        }
      } else {
        try {
          const json = JSON.parse(bodyText);
          const url = extractStreamUrlFromJson(json);
          if (url) return url;
        } catch {
          // プレーンテキストとして扱う
        }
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

app.get("/resolve", async (req, res) => {
  const videoId = String(req.query.v || "").trim();

  if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
    return res.status(400).json({ error: { message: "Invalid video ID" } });
  }

  const cached = cache.get(videoId);
  if (cached && cached.expiresAt > Date.now()) {
    return res.json({
      streamUrl: cached.streamUrl,
      cached: true,
    });
  }

  try {
    let streamUrl = await resolveViaRequestProxy(videoId);

    if (!streamUrl) {
      streamUrl = await resolveViaYtDlp(videoId);
    }

    if (!streamUrl) {
      return res.status(502).json({
        error: { message: "再生可能なストリームURLが見つかりませんでした。" },
      });
    }

    cache.set(videoId, {
      streamUrl,
      expiresAt: Date.now() + CACHE_TTL_MS,
    });

    return res.json({ streamUrl });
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

app.listen(PORT, () => {
  console.log(`Resolver running on port ${PORT}`);
});
