import { Router } from "express";

const router = Router();

function renderDownloadTesterPage(): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>BG Player Download Tester</title>
    <style>
      :root {
        color-scheme: dark;
        --bg: #07111f;
        --panel: rgba(15, 23, 42, 0.82);
        --line: rgba(148, 163, 184, 0.2);
        --text: #e2e8f0;
        --muted: #94a3b8;
        --accent: #38bdf8;
        --accent-2: #22c55e;
        --danger: #fb7185;
      }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        background:
          radial-gradient(circle at top left, rgba(56, 189, 248, 0.18), transparent 28%),
          radial-gradient(circle at top right, rgba(34, 197, 94, 0.14), transparent 24%),
          linear-gradient(180deg, #08101d 0%, #030712 100%);
        color: var(--text);
        min-height: 100vh;
        padding: 32px 16px;
      }
      .shell {
        max-width: 880px;
        margin: 0 auto;
        display: grid;
        gap: 20px;
      }
      .panel {
        background: var(--panel);
        border: 1px solid var(--line);
        border-radius: 24px;
        padding: 24px;
        backdrop-filter: blur(18px);
        box-shadow: 0 18px 60px rgba(2, 6, 23, 0.35);
      }
      .eyebrow {
        color: var(--accent);
        text-transform: uppercase;
        letter-spacing: 0.3em;
        font-size: 12px;
        font-weight: 700;
      }
      h1 {
        margin: 12px 0 10px;
        font-size: clamp(32px, 6vw, 56px);
        line-height: 0.96;
      }
      p {
        margin: 0;
        color: var(--muted);
        line-height: 1.6;
      }
      form {
        display: grid;
        gap: 14px;
        margin-top: 24px;
      }
      .row {
        display: grid;
        grid-template-columns: minmax(0, 1fr) 140px;
        gap: 12px;
      }
      input, select, button, a.button {
        width: 100%;
        border-radius: 16px;
        border: 1px solid var(--line);
        background: rgba(15, 23, 42, 0.82);
        color: var(--text);
        padding: 15px 16px;
        font: inherit;
      }
      input::placeholder { color: #64748b; }
      .actions {
        display: flex;
        flex-wrap: wrap;
        gap: 12px;
      }
      button, a.button {
        cursor: pointer;
        text-decoration: none;
        text-align: center;
        background: linear-gradient(135deg, rgba(56, 189, 248, 0.22), rgba(37, 99, 235, 0.18));
      }
      a.button[aria-disabled="true"] {
        opacity: 0.5;
        pointer-events: none;
      }
      .status {
        display: grid;
        gap: 12px;
      }
      .status-card {
        border-radius: 18px;
        border: 1px solid var(--line);
        padding: 16px;
        background: rgba(2, 6, 23, 0.4);
      }
      .ok { color: var(--accent-2); }
      .error { color: var(--danger); }
      pre {
        margin: 0;
        white-space: pre-wrap;
        word-break: break-word;
        color: #cbd5e1;
        font-size: 13px;
        line-height: 1.5;
      }
      ul {
        margin: 0;
        padding-left: 18px;
        color: #cbd5e1;
      }
      .meta {
        display: grid;
        gap: 8px;
      }
      .meta strong {
        color: #f8fafc;
      }
      @media (max-width: 700px) {
        .row { grid-template-columns: 1fr; }
      }
    </style>
  </head>
  <body>
    <main class="shell">
      <section class="panel">
        <div class="eyebrow">Live Vercel Test</div>
        <h1>Paste a YouTube link and test download resolution.</h1>
        <p>This page hits the same deployed resolver your mobile app uses. If the server can produce a direct download URL, the download button will light up.</p>
        <form id="tester-form">
          <div class="row">
            <input id="video-url" type="text" placeholder="https://youtu.be/..." autocomplete="off" required />
            <select id="quality">
              <option value="720">720p</option>
              <option value="480" selected>480p</option>
              <option value="360">360p</option>
              <option value="audio">Audio</option>
              <option value="direct">Direct</option>
            </select>
          </div>
          <div class="actions">
            <button id="check-button" type="submit">Check resolver</button>
            <a id="download-link" class="button" href="#" aria-disabled="true" target="_blank" rel="noreferrer">Download video</a>
          </div>
        </form>
      </section>

      <section class="panel status">
        <div class="status-card">
          <strong id="status-label">Waiting for a test...</strong>
          <p id="status-copy">Paste a link above to see whether this deployed Vercel server can resolve a direct download URL.</p>
        </div>
        <div id="meta-card" class="status-card" hidden>
          <div id="meta" class="meta"></div>
        </div>
        <div id="attempts-card" class="status-card" hidden>
          <strong>Resolver attempts</strong>
          <ul id="attempts"></ul>
        </div>
        <div class="status-card">
          <strong>Raw response</strong>
          <pre id="raw-output">No request yet.</pre>
        </div>
      </section>
    </main>

    <script>
      const form = document.getElementById("tester-form");
      const urlInput = document.getElementById("video-url");
      const qualityInput = document.getElementById("quality");
      const statusLabel = document.getElementById("status-label");
      const statusCopy = document.getElementById("status-copy");
      const rawOutput = document.getElementById("raw-output");
      const attemptsCard = document.getElementById("attempts-card");
      const attemptsList = document.getElementById("attempts");
      const metaCard = document.getElementById("meta-card");
      const meta = document.getElementById("meta");
      const downloadLink = document.getElementById("download-link");
      const checkButton = document.getElementById("check-button");

      function extractVideoId(input) {
        const trimmed = input.trim();
        const patterns = [
          /(?:youtube\\.com\\/watch\\?v=|youtu\\.be\\/)([A-Za-z0-9_-]{11})/,
          /youtube\\.com\\/embed\\/([A-Za-z0-9_-]{11})/,
          /youtube\\.com\\/shorts\\/([A-Za-z0-9_-]{11})/,
          /^([A-Za-z0-9_-]{11})$/,
        ];

        for (const pattern of patterns) {
          const match = trimmed.match(pattern);
          if (match) return match[1];
        }

        return null;
      }

      function resetDownloadLink() {
        downloadLink.href = "#";
        downloadLink.setAttribute("aria-disabled", "true");
      }

      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        const videoId = extractVideoId(urlInput.value);
        const quality = qualityInput.value;
        resetDownloadLink();
        attemptsCard.hidden = true;
        metaCard.hidden = true;
        attemptsList.innerHTML = "";
        meta.innerHTML = "";

        if (!videoId) {
          statusLabel.textContent = "Invalid YouTube link";
          statusLabel.className = "error";
          statusCopy.textContent = "Paste a full watch URL, short URL, shorts URL, or a raw 11-character video ID.";
          rawOutput.textContent = "No request sent.";
          return;
        }

        checkButton.disabled = true;
        statusLabel.textContent = "Testing live resolver...";
        statusLabel.className = "";
        statusCopy.textContent = "Waiting for the deployed Vercel function to resolve a direct media URL.";
        rawOutput.textContent = "Running...";

        try {
          const response = await fetch("/api/resolve/" + videoId + "?quality=" + encodeURIComponent(quality) + "&debug=1");
          const data = await response.json();
          rawOutput.textContent = JSON.stringify(data, null, 2);

          if (!response.ok) {
            statusLabel.textContent = "Direct download failed";
            statusLabel.className = "error";
            statusCopy.textContent = data.error || "The server could not resolve a downloadable media URL.";
            if (Array.isArray(data.attempts) && data.attempts.length > 0) {
              attemptsCard.hidden = false;
              for (const attempt of data.attempts) {
                const item = document.createElement("li");
                item.textContent = attempt.resolver + ": " + (attempt.ok ? "ok" : attempt.error || "failed");
                attemptsList.appendChild(item);
              }
            }
            return;
          }

          statusLabel.textContent = "Direct download ready";
          statusLabel.className = "ok";
          statusCopy.textContent = "The server produced a direct media URL. Use the download button to hit the redirect endpoint.";
          metaCard.hidden = false;

          const fields = [
            ["Video ID", data.videoId],
            ["Title", data.title],
            ["Channel", data.channelName],
            ["Playback", data.playback ? data.playback.contentType + " " + (data.playback.qualityLabel || "") : ""],
            ["Download", data.download ? data.download.contentType + " " + (data.download.qualityLabel || "") : "No dedicated download variant"],
          ];

          for (const field of fields) {
            if (!field[1]) continue;
            const line = document.createElement("div");
            line.innerHTML = "<strong>" + field[0] + ":</strong> " + field[1];
            meta.appendChild(line);
          }

          downloadLink.href = "/api/download-direct/" + videoId + "?quality=" + encodeURIComponent(quality);
          downloadLink.setAttribute("aria-disabled", "false");
        } catch (error) {
          statusLabel.textContent = "Request failed";
          statusLabel.className = "error";
          statusCopy.textContent = error instanceof Error ? error.message : String(error);
          rawOutput.textContent = String(error);
        } finally {
          checkButton.disabled = false;
        }
      });
    </script>
  </body>
</html>`;
}

router.get("/download-test", (_req, res) => {
  res.type("html").send(renderDownloadTesterPage());
});

export default router;
