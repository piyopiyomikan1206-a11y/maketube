app.get("/stream", async (req, res) => {
  const videoId = String(req.query.v || "").trim();
  if (!/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
    return res.status(400).json({ error: { message: "Invalid video ID" } });
  }

  const cached = cache.get(videoId);
  const targetUrl = cached?.streamUrl || (await resolveViaYtDlp(videoId));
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

    for (const key of ["content-type", "content-length", "content-range", "accept-ranges"]) {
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
      res.status(502).json({ error: { message: "Stream proxy failed: " + err.message } });
    } else {
      res.end();
    }
  }
});
