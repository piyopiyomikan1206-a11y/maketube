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

const proxyUrl = process.env.YTDLP_PROXY ? process.env.YTDLP_PROXY.trim() : "";

let cookiesFilePath = null;
if (process.env.YTDLP_COOKIES && process.env.YTDLP_COOKIES.trim()) {
  cookiesFilePath = path.join(os.tmpdir(), "yt_cookies.txt");
  fs.writeFileSync(cookiesFilePath, process.env.YTDLP_COOKIES, "utf8");
}

app.get("/", (req, res) => {
  res.json({
    ok: true,
    service: "Maketube yt-dlp Resolver",
    proxyEnabled: Boolean(proxyUrl),
  });
});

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

  const targetUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const args = [
    "--no-playlist",
    "--js-runtimes",
    "node",
    "-f",
    "bv*+ba/b",
    "-g",
  ];

  if (proxyUrl) {
    args.push("--proxy", proxyUrl);
  }

  if (cookiesFilePath) {
    args.push("--cookies", cookiesFilePath);
  }

  args.push(targetUrl);

  try {
    const { stdout } = await execFileAsync("yt-dlp", args, { timeout: 25000 });

    const streamUrl = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.startsWith("http"));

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
