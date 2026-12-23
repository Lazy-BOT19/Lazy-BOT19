import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUT_PNG = resolve(__dirname, "../assets/nothing-profile.png");
const STATS_JSON = resolve(__dirname, "../assets/.stats.json");
const README_PATH = resolve(__dirname, "../README.md");

const USERNAME = process.env.GITHUB_USER || "Lazy-BOT19";
const TOKEN = process.env.GITHUB_TOKEN;
const TIME_ZONE = process.env.STATS_TIMEZONE || "Europe/Paris";
const FORCE = process.argv.includes("--force");

const CARD_WIDTH = 1024;
const CARD_HEIGHT = 804;
const RENDER_VERSION = 3;

if (!TOKEN) {
  console.error("Missing GITHUB_TOKEN environment variable.");
  process.exit(1);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const FONT_CSS_URL =
  "https://fonts.googleapis.com/css2?family=Doto:ROND,wght@100,700&family=Inter:wght@400;500&family=JetBrains+Mono:wght@400;500&family=Old+Standard+TT:wght@400&display=swap";
const CHROME_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

async function graphql(query, variables = {}) {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
      "User-Agent": `${USERNAME}-profile-card`,
    },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) {
    throw new Error(`GitHub GraphQL HTTP ${res.status}`);
  }
  const json = await res.json();
  if (json.errors?.length) {
    throw new Error(`GitHub GraphQL error: ${json.errors.map((e) => e.message).join("; ")}`);
  }
  return json.data;
}

function todayInTz(timeZone) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function addDays(dateStr, delta) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return dt.toISOString().slice(0, 10);
}

function formatDate(dateStr, includeYear = true) {
  if (!dateStr) return "";
  const [y, m, d] = dateStr.split("-").map(Number);
  const month = MONTHS[m - 1];
  const day = String(d).padStart(2, "0");
  return includeYear ? `${month} ${day}, ${y}` : `${month} ${day}`;
}

function formatRange(start, end, currentYear) {
  if (!start || !end) return "No active streak";
  const sameYear = start.slice(0, 4) === end.slice(0, 4);
  const isCurrentYear = Number(end.slice(0, 4)) === currentYear;
  if (start === end) {
    return formatDate(start, !isCurrentYear);
  }
  if (sameYear && isCurrentYear) {
    return `${formatDate(start, false)} — ${formatDate(end, false)}`;
  }
  return `${formatDate(start, true)} — ${formatDate(end, true)}`;
}

async function fetchAllDays(login) {
  const meta = await graphql(
    `query($login: String!) {
      user(login: $login) {
        createdAt
        contributionsCollection {
          contributionYears
        }
      }
    }`,
    { login }
  );

  const user = meta.user;
  if (!user) throw new Error(`User ${login} not found`);

  const createdDate = user.createdAt.slice(0, 10);
  const years = [...new Set(user.contributionsCollection.contributionYears)].sort((a, b) => a - b);

  const aliases = years
    .map(
      (year) => `
      y${year}: contributionsCollection(from: "${year}-01-01T00:00:00Z", to: "${year}-12-31T23:59:59Z") {
        contributionCalendar {
          weeks {
            contributionDays {
              date
              contributionCount
            }
          }
        }
      }`
    )
    .join("\n");

  const data = await graphql(
    `query($login: String!) {
      user(login: $login) {
        ${aliases}
      }
    }`,
    { login }
  );

  const dayMap = new Map();
  for (const year of years) {
    const weeks = data.user[`y${year}`]?.contributionCalendar?.weeks || [];
    for (const week of weeks) {
      for (const day of week.contributionDays) {
        const prev = dayMap.get(day.date) || 0;
        dayMap.set(day.date, Math.max(prev, day.contributionCount));
      }
    }
  }

  return { createdDate, dayMap };
}

function computeStats(dayMap, today) {
  const dates = [...dayMap.keys()].filter((d) => d <= today).sort();
  let totalContributions = 0;
  for (const date of dates) {
    totalContributions += dayMap.get(date) || 0;
  }

  const startDate = dates[0] || today;
  let longest = { count: 0, start: null, end: null };
  let run = { count: 0, start: null, end: null };

  for (let d = startDate; d <= today; d = addDays(d, 1)) {
    const count = dayMap.get(d) || 0;
    if (count > 0) {
      if (run.count === 0) {
        run = { count: 1, start: d, end: d };
      } else {
        run.count += 1;
        run.end = d;
      }
      if (run.count > longest.count) {
        longest = { ...run };
      }
    } else {
      run = { count: 0, start: null, end: null };
    }
  }

  const todayCount = dayMap.get(today) || 0;
  const yesterday = addDays(today, -1);
  let cursor = todayCount > 0 ? today : (dayMap.get(yesterday) || 0) > 0 ? yesterday : null;
  let current = { count: 0, start: null, end: null };

  if (cursor) {
    current.end = cursor;
    while ((dayMap.get(cursor) || 0) > 0) {
      current.count += 1;
      current.start = cursor;
      cursor = addDays(cursor, -1);
    }
  }

  return {
    totalContributions,
    current,
    longest,
  };
}

function escapeHtml(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

async function fetchEmbeddedFontCss() {
  const res = await fetch(FONT_CSS_URL, {
    headers: { "User-Agent": CHROME_UA },
  });
  if (!res.ok) {
    throw new Error(`Google Fonts CSS HTTP ${res.status}`);
  }
  let css = await res.text();
  const urls = [...new Set([...css.matchAll(/url\((https:\/\/[^)]+\.woff2)\)/g)].map((m) => m[1]))];
  if (urls.length === 0) {
    throw new Error("No woff2 font URLs found in Google Fonts CSS");
  }

  const entries = await Promise.all(
    urls.map(async (url) => {
      const fontRes = await fetch(url);
      if (!fontRes.ok) {
        throw new Error(`Font fetch HTTP ${fontRes.status} for ${url}`);
      }
      const buf = Buffer.from(await fontRes.arrayBuffer());
      return [url, `data:font/woff2;base64,${buf.toString("base64")}`];
    })
  );

  for (const [url, dataUri] of entries) {
    css = css.replaceAll(url, dataUri);
  }
  return css;
}

function findChrome() {
  const envPath = process.env.CHROME_PATH;
  if (envPath && existsSync(envPath)) return envPath;

  const macPath = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  if (existsSync(macPath)) return macPath;

  for (const bin of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"]) {
    try {
      const found = execFileSync("which", [bin], { encoding: "utf8" }).trim();
      if (found) return found;
    } catch {
      // continue searching
    }
  }
  throw new Error("Could not find Chrome/Chromium binary. Set CHROME_PATH.");
}

function buildHtml({ fontCss, createdDate, today, stats }) {
  const currentYear = Number(today.slice(0, 4));
  const totalStr = stats.totalContributions.toLocaleString("en-US");
  const totalRange = `${formatDate(createdDate, true)} — Present`;

  const currUnit = stats.current.count === 1 ? "day" : "days";
  const currRange = formatRange(stats.current.start, stats.current.end, currentYear);

  const longUnit = stats.longest.count === 1 ? "day" : "days";
  const longRange = formatRange(stats.longest.start, stats.longest.end, currentYear);

  const updatedDate = formatDate(today, true);

  const renderItems = (items) =>
    items
      .map((item, idx) =>
        idx === 0
          ? `<span>${escapeHtml(item)}</span>`
          : `<span class="sep">&middot;</span><span>${escapeHtml(item)}</span>`
      )
      .join("");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
${fontCss}

* {
  box-sizing: border-box;
  margin: 0;
  padding: 0;
}

html, body {
  width: ${CARD_WIDTH}px;
  height: ${CARD_HEIGHT}px;
  background: transparent;
  overflow: hidden;
  -webkit-font-smoothing: antialiased;
  text-rendering: geometricPrecision;
}

.card {
  width: ${CARD_WIDTH}px;
  height: ${CARD_HEIGHT}px;
  background-color: #000000;
  background-image: radial-gradient(#19191B 1px, transparent 1px);
  background-size: 24px 24px;
  background-position: 12px 12px;
  border: 1px solid #222224;
  border-radius: 24px;
  padding: 52px 60px;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  color: #FFFFFF;
  font-family: 'Inter', -apple-system, BlinkMacSystemFont, sans-serif;
}

.mono {
  font-family: 'JetBrains Mono', ui-monospace, SFMono-Regular, monospace;
}

.dot {
  font-family: 'Doto', 'JetBrains Mono', monospace;
  font-variation-settings: "ROND" 100;
}

.ntype {
  font-family: 'Old Standard TT', Georgia, serif;
  font-weight: 400;
}

/* Header */
.header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11px;
  letter-spacing: 0.2em;
  color: #6E6E73;
  text-transform: uppercase;
}

.status {
  display: flex;
  align-items: center;
  gap: 9px;
}

.led {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #D71921;
}

/* Hero */
.hero {
  display: flex;
  flex-direction: column;
  gap: 18px;
}

.wordmark {
  font-size: 74px;
  font-weight: 700;
  line-height: 0.94;
  letter-spacing: 0.08em;
  color: #FFFFFF;
}

.tagline {
  font-size: 18px;
  font-weight: 400;
  line-height: 1.45;
  color: #9A9AA0;
  letter-spacing: -0.01em;
}

/* Divider */
.divider {
  border: 0;
  border-top: 1px dashed #222224;
  width: 100%;
}

/* Section header */
.section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11px;
  font-weight: 400;
  letter-spacing: 0.2em;
  color: #6E6E73;
  text-transform: uppercase;
  margin-bottom: 22px;
}

.updated {
  color: #48484A;
  letter-spacing: 0.14em;
}

/* 01 / FOCUS — flat 2x2 grid */
.focus-grid {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  column-gap: 56px;
  row-gap: 28px;
}

.focus-title {
  font-size: 15px;
  font-weight: 500;
  color: #FFFFFF;
  margin-bottom: 5px;
  letter-spacing: -0.005em;
}

.focus-desc {
  font-size: 14.5px;
  font-weight: 400;
  line-height: 1.45;
  color: #8E8E93;
}

/* 02 / STACK — flat ledger */
.stack {
  display: flex;
  flex-direction: column;
  gap: 15px;
}

.stack-row {
  display: flex;
  align-items: baseline;
}

.stack-key {
  width: 132px;
  flex-shrink: 0;
  font-size: 11px;
  letter-spacing: 0.18em;
  color: #6E6E73;
  text-transform: uppercase;
}

.stack-vals {
  font-size: 13px;
  color: #D1D1D6;
  white-space: nowrap;
}

.sep {
  color: #48484A;
  margin: 0 9px;
}

/* 03 / ACTIVITY — flat 3-col typographic stats */
.stats-grid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
}

.stat {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.stat + .stat {
  border-left: 1px solid #1C1C1E;
  padding-left: 36px;
}

.stat-value {
  display: flex;
  align-items: baseline;
  gap: 8px;
  line-height: 1.05;
  margin-bottom: 4px;
}

.stat-num {
  font-size: 56px;
  color: #FFFFFF;
  letter-spacing: -0.02em;
}

.stat-unit {
  font-size: 20px;
  color: #8E8E93;
}

.stat-label {
  font-size: 14px;
  font-weight: 400;
  color: #A1A1A6;
}

.stat.primary .stat-label {
  color: #FFFFFF;
  font-weight: 500;
}

.stat-range {
  font-size: 11px;
  color: #6E6E73;
  letter-spacing: 0.04em;
}
</style>
</head>
<body>
  <div class="card">
    <div class="header mono">
      <span>${escapeHtml(USERNAME)}</span>
      <span class="status">ACTIVE<span class="led"></span></span>
    </div>

    <div class="hero">
      <div class="wordmark dot">LAZY</div>
      <div class="tagline">Software developer building across web, mobile, desktop, extensions &amp; systems.</div>
    </div>

    <hr class="divider" />

    <section>
      <div class="section-head mono">
        <span>01 / FOCUS</span>
      </div>
      <div class="focus-grid">
        <div>
          <div class="focus-title">Web &amp; Full-Stack</div>
          <div class="focus-desc">Modern web applications and APIs.</div>
        </div>
        <div>
          <div class="focus-title">Mobile &amp; Desktop</div>
          <div class="focus-desc">Native Android, mobile apps &amp; macOS utilities.</div>
        </div>
        <div>
          <div class="focus-title">Extensions &amp; Tooling</div>
          <div class="focus-desc">Browser extensions, native hosts &amp; CLI tools.</div>
        </div>
        <div>
          <div class="focus-title">Systems &amp; Embedded</div>
          <div class="focus-desc">Low-level C, Rust, custom interfaces &amp; hardware.</div>
        </div>
      </div>
    </section>

    <hr class="divider" />

    <section>
      <div class="section-head mono">
        <span>02 / STACK</span>
      </div>
      <div class="stack">
        <div class="stack-row">
          <div class="stack-key mono">Languages</div>
          <div class="stack-vals mono">${renderItems([
            "TypeScript",
            "JavaScript",
            "Rust",
            "Kotlin",
            "Swift",
            "Python",
            "C",
            "SQL",
          ])}</div>
        </div>
        <div class="stack-row">
          <div class="stack-key mono">Web &amp; Data</div>
          <div class="stack-vals mono">${renderItems([
            "Next.js",
            "React",
            "Svelte",
            "Vite",
            "Tailwind",
            "Prisma",
            "Node.js",
            "PostgreSQL",
          ])}</div>
        </div>
        <div class="stack-row">
          <div class="stack-key mono">Platforms</div>
          <div class="stack-vals mono">${renderItems([
            "Android",
            "React Native",
            "Expo",
            "macOS",
            "WebExtensions",
            "WebAssembly",
            "Git",
            "Bash",
          ])}</div>
        </div>
      </div>
    </section>

    <hr class="divider" />

    <section>
      <div class="section-head mono">
        <span>03 / ACTIVITY</span>
        <span class="updated">${escapeHtml(updatedDate)}</span>
      </div>
      <div class="stats-grid">
        <div class="stat">
          <div class="stat-value">
            <span class="stat-num ntype">${escapeHtml(totalStr)}</span>
          </div>
          <div class="stat-label">Total contributions</div>
          <div class="stat-range mono">${escapeHtml(totalRange)}</div>
        </div>
        <div class="stat primary">
          <div class="stat-value">
            <span class="stat-num ntype">${stats.current.count}</span>
            <span class="stat-unit ntype">${currUnit}</span>
          </div>
          <div class="stat-label">Current streak</div>
          <div class="stat-range mono">${escapeHtml(currRange)}</div>
        </div>
        <div class="stat">
          <div class="stat-value">
            <span class="stat-num ntype">${stats.longest.count}</span>
            <span class="stat-unit ntype">${longUnit}</span>
          </div>
          <div class="stat-label">Longest streak</div>
          <div class="stat-range mono">${escapeHtml(longRange)}</div>
        </div>
      </div>
    </section>
  </div>
</body>
</html>`;
}

async function main() {
  const today = todayInTz(TIME_ZONE);
  const { createdDate, dayMap } = await fetchAllDays(USERNAME);
  const stats = computeStats(dayMap, today);

  const snapshot = JSON.stringify(
    {
      renderVersion: RENDER_VERSION,
      today,
      totalContributions: stats.totalContributions,
      current: stats.current,
      longest: stats.longest,
    },
    null,
    2
  );

  if (!FORCE && existsSync(OUT_PNG) && existsSync(STATS_JSON)) {
    const prev = await readFile(STATS_JSON, "utf8");
    if (prev.trim() === snapshot.trim()) {
      console.log(JSON.stringify({ status: "unchanged", today, totalContributions: stats.totalContributions }));
      return;
    }
  }

  const fontCss = await fetchEmbeddedFontCss();
  const html = buildHtml({ fontCss, createdDate, today, stats });
  const tmpHtml = join(tmpdir(), `nothing-profile-${Date.now()}.html`);

  await mkdir(dirname(OUT_PNG), { recursive: true });
  await writeFile(tmpHtml, html, "utf8");

  try {
    const chrome = findChrome();
    execFileSync(
      chrome,
      [
        "--headless=new",
        "--no-sandbox",
        "--disable-gpu",
        "--hide-scrollbars",
        "--force-device-scale-factor=2",
        "--default-background-color=00000000",
        `--window-size=${CARD_WIDTH},${CARD_HEIGHT}`,
        `--screenshot=${OUT_PNG}`,
        `file://${tmpHtml}`,
      ],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
  } finally {
    await unlink(tmpHtml).catch(() => {});
  }

  const pngBytes = await readFile(OUT_PNG);
  const versionHash = createHash("sha256").update(pngBytes).digest("hex").slice(0, 8);
  const readme = `<p align="center">\n  <img src="./assets/nothing-profile.png?v=${versionHash}" alt="LAZY — Lazy-BOT19" width="100%" />\n</p>\n`;
  await writeFile(README_PATH, readme, "utf8");

  await writeFile(STATS_JSON, `${snapshot}\n`, "utf8");

  console.log(
    JSON.stringify({
      status: "rendered",
      user: USERNAME,
      today,
      totalContributions: stats.totalContributions,
      currentStreak: stats.current,
      longestStreak: stats.longest,
      versionHash,
    })
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
