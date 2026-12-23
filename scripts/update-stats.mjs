import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUT_PNG = resolve(__dirname, "../assets/nothing-profile.png");
const STATS_JSON = resolve(__dirname, "../assets/.stats.json");

const USERNAME = process.env.GITHUB_USER || "Lazy-BOT19";
const TOKEN = process.env.GITHUB_TOKEN;
const TIME_ZONE = process.env.STATS_TIMEZONE || "Europe/Paris";
const FORCE = process.argv.includes("--force");

const CARD_WIDTH = 1024;
const CARD_HEIGHT = 964;
const RENDER_VERSION = 2;

if (!TOKEN) {
  console.error("Missing GITHUB_TOKEN environment variable.");
  process.exit(1);
}

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const FONT_CSS_URL =
  "https://fonts.googleapis.com/css2?family=Doto:ROND,wght@100,600;100,700;100,800&family=JetBrains+Mono:wght@400;500;600&family=Space+Grotesk:wght@400;500&display=swap";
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
  if (!start || !end) return "NO ACTIVE STREAK";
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

  const last30 = [];
  let last30Total = 0;
  let max30 = 0;
  for (let i = 29; i >= 0; i--) {
    const date = addDays(today, -i);
    const count = dayMap.get(date) || 0;
    last30.push({ date, count });
    last30Total += count;
    if (count > max30) max30 = count;
  }

  return {
    totalContributions,
    current,
    longest,
    todayCount,
    last30,
    last30Total,
    max30,
  };
}

function escapeHtml(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function dotLevelClass(count, max30) {
  if (count <= 0) return "lvl-0";
  const ratio = max30 > 0 ? count / max30 : 0;
  if (ratio >= 0.8) return "lvl-peak";
  if (ratio >= 0.5) return "lvl-3";
  if (ratio >= 0.25) return "lvl-2";
  return "lvl-1";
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
  const totalRange = `${formatDate(createdDate, true)} — PRESENT`;

  const currNum = String(stats.current.count).padStart(2, "0");
  const currUnit = stats.current.count === 1 ? "DAY" : "DAYS";
  const currRange = formatRange(stats.current.start, stats.current.end, currentYear);
  const currActive = stats.current.count > 0;

  const longNum = String(stats.longest.count).padStart(2, "0");
  const longUnit = stats.longest.count === 1 ? "DAY" : "DAYS";
  const longRange = formatRange(stats.longest.start, stats.longest.end, currentYear);

  const syncedDate = formatDate(today, true);

  const dotsHtml = stats.last30
    .map(
      (day) =>
        `<span class="day-dot ${dotLevelClass(day.count, stats.max30)}" title="${escapeHtml(`${day.date}: ${day.count}`)}"></span>`
    )
    .join("");

  const renderLedgerItems = (items) =>
    items
      .map((item, idx) =>
        idx === 0
          ? `<span class="stack-item">${escapeHtml(item)}</span>`
          : `<span class="stack-sep">&middot;</span><span class="stack-item">${escapeHtml(item)}</span>`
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
  background-image: radial-gradient(#1D1D20 1px, transparent 1px);
  background-size: 22px 22px;
  background-position: 11px 11px;
  border: 1px solid #242426;
  border-radius: 28px;
  padding: 46px 54px;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  color: #FFFFFF;
  font-family: 'Space Grotesk', -apple-system, BlinkMacSystemFont, sans-serif;
}

.mono {
  font-family: 'JetBrains Mono', ui-monospace, SFMono-Regular, monospace;
}

.dot-font {
  font-family: 'Doto', 'JetBrains Mono', monospace;
  font-variation-settings: "ROND" 100;
  font-feature-settings: "tnum" 1;
}

/* Header */
.header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11.5px;
  letter-spacing: 0.2em;
  color: #6E6E73;
  text-transform: uppercase;
}

.header-left span {
  color: #3A3A3E;
  margin: 0 8px;
}

.status {
  display: flex;
  align-items: center;
  gap: 10px;
}

.led {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: #D71921;
  box-shadow: 0 0 10px rgba(215, 25, 33, 0.72);
  flex-shrink: 0;
}

.led.dim {
  background: #3A3A3E;
  box-shadow: none;
}

/* Hero */
.hero {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.wordmark {
  font-size: 88px;
  font-weight: 800;
  line-height: 0.96;
  letter-spacing: 0.08em;
  color: #FFFFFF;
}

.tagline {
  font-size: 19.5px;
  font-weight: 400;
  line-height: 1.4;
  color: #A1A1A6;
  letter-spacing: -0.01em;
}

/* Dividers */
.divider {
  border: 0;
  border-top: 1px dashed #222225;
  width: 100%;
}

/* Section Headers */
.section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11.5px;
  font-weight: 500;
  letter-spacing: 0.2em;
  color: #6E6E73;
  text-transform: uppercase;
  margin-bottom: 14px;
}

.section-num {
  color: #D71921;
  font-weight: 600;
}

.section-slash {
  color: #3A3A3E;
  margin: 0 8px;
}

.synced {
  display: flex;
  align-items: center;
  gap: 9px;
  color: #6E6E73;
}

.synced .led {
  width: 7px;
  height: 7px;
}

/* 01 / FOCUS */
.focus-grid {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 14px;
}

.tile {
  background: #0B0B0D;
  border: 1px solid #1E1E22;
  border-radius: 16px;
  padding: 18px 22px;
}

.focus-title {
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0.16em;
  color: #FFFFFF;
  text-transform: uppercase;
  margin-bottom: 8px;
}

.focus-desc {
  font-size: 15px;
  font-weight: 400;
  line-height: 1.4;
  color: #8E8E93;
}

/* 02 / STACK */
.ledger {
  background: #0B0B0D;
  border: 1px solid #1E1E22;
  border-radius: 16px;
  padding: 10px 22px;
}

.ledger-row {
  display: flex;
  align-items: center;
  padding: 11px 0;
}

.ledger-row + .ledger-row {
  border-top: 1px dashed #1C1C20;
}

.ledger-key {
  width: 126px;
  flex-shrink: 0;
  font-size: 11px;
  font-weight: 500;
  letter-spacing: 0.18em;
  color: #6E6E73;
  text-transform: uppercase;
}

.ledger-vals {
  display: flex;
  align-items: center;
  flex-wrap: nowrap;
  font-size: 12.5px;
  font-weight: 400;
  color: #E5E5EA;
  white-space: nowrap;
}

.stack-sep {
  color: #48484A;
  margin: 0 9px;
}

/* 03 / ACTIVITY */
.kpi-grid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 14px;
  margin-bottom: 14px;
}

.kpi {
  background: #0B0B0D;
  border: 1px solid #1E1E22;
  border-radius: 16px;
  padding: 20px 22px 18px;
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  position: relative;
}

.kpi.featured {
  background: #0F0F12;
  border-color: #2B2B30;
}

.kpi-led {
  position: absolute;
  top: 16px;
  right: 16px;
  width: 8px;
  height: 8px;
}

.kpi-num-row {
  display: flex;
  align-items: baseline;
  justify-content: center;
  gap: 8px;
  line-height: 1;
  margin-bottom: 12px;
}

.kpi-num {
  font-size: 50px;
  font-weight: 800;
  letter-spacing: 0.04em;
  color: #FFFFFF;
}

.kpi-unit {
  font-size: 11px;
  font-weight: 500;
  letter-spacing: 0.18em;
  color: #8E8E93;
  text-transform: uppercase;
}

.kpi-label {
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.18em;
  color: #A1A1A6;
  text-transform: uppercase;
  margin-bottom: 6px;
}

.kpi.featured .kpi-label {
  color: #FFFFFF;
}

.kpi-range {
  font-size: 10.5px;
  font-weight: 400;
  letter-spacing: 0.1em;
  color: #71717A;
  text-transform: uppercase;
}

.kpi.featured .kpi-range {
  color: #8E8E93;
}

/* Telemetry 30-day bar */
.telemetry {
  background: #0B0B0D;
  border: 1px solid #1E1E22;
  border-radius: 14px;
  padding: 13px 20px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 18px;
}

.telemetry-label {
  font-size: 10.5px;
  font-weight: 500;
  letter-spacing: 0.18em;
  color: #6E6E73;
  white-space: nowrap;
}

.dots-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex: 1;
  max-width: 540px;
}

.day-dot {
  width: 11px;
  height: 11px;
  border-radius: 50%;
  display: block;
}

.day-dot.lvl-0 {
  background: #17171A;
  border: 1px solid #232327;
}

.day-dot.lvl-1 {
  background: #48484A;
}

.day-dot.lvl-2 {
  background: #8E8E93;
}

.day-dot.lvl-3 {
  background: #FFFFFF;
}

.day-dot.lvl-peak {
  background: #D71921;
  box-shadow: 0 0 8px rgba(215, 25, 33, 0.65);
}

.telemetry-val {
  font-size: 10.5px;
  font-weight: 500;
  letter-spacing: 0.14em;
  color: #A1A1A6;
  white-space: nowrap;
}
</style>
</head>
<body>
  <div class="card">
    <!-- Header -->
    <div class="header mono">
      <div class="header-left">${escapeHtml(USERNAME)}<span>/</span>NOTHING PROFILE</div>
      <div class="status">ACTIVE<span class="led"></span></div>
    </div>

    <!-- Hero -->
    <div class="hero">
      <div class="wordmark dot-font">LAZY</div>
      <div class="tagline">Software developer building across web, mobile, desktop, extensions &amp; systems.</div>
    </div>

    <hr class="divider" />

    <!-- 01 / FOCUS -->
    <section>
      <div class="section-head mono">
        <div><span class="section-num">01</span><span class="section-slash">/</span>FOCUS</div>
      </div>
      <div class="focus-grid">
        <div class="tile">
          <div class="focus-title mono">Web &amp; Full-Stack</div>
          <div class="focus-desc">Modern web applications and APIs.</div>
        </div>
        <div class="tile">
          <div class="focus-title mono">Mobile &amp; Desktop</div>
          <div class="focus-desc">Native Android, mobile apps &amp; macOS utilities.</div>
        </div>
        <div class="tile">
          <div class="focus-title mono">Extensions &amp; Tooling</div>
          <div class="focus-desc">Browser extensions, native hosts &amp; CLI tools.</div>
        </div>
        <div class="tile">
          <div class="focus-title mono">Systems &amp; Embedded</div>
          <div class="focus-desc">Low-level C, Rust, custom interfaces &amp; hardware.</div>
        </div>
      </div>
    </section>

    <hr class="divider" />

    <!-- 02 / STACK -->
    <section>
      <div class="section-head mono">
        <div><span class="section-num">02</span><span class="section-slash">/</span>STACK</div>
      </div>
      <div class="ledger">
        <div class="ledger-row">
          <div class="ledger-key mono">Languages</div>
          <div class="ledger-vals mono">${renderLedgerItems([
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
        <div class="ledger-row">
          <div class="ledger-key mono">Web &amp; Data</div>
          <div class="ledger-vals mono">${renderLedgerItems([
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
        <div class="ledger-row">
          <div class="ledger-key mono">Platforms</div>
          <div class="ledger-vals mono">${renderLedgerItems([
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

    <!-- 03 / ACTIVITY -->
    <section>
      <div class="section-head mono">
        <div><span class="section-num">03</span><span class="section-slash">/</span>ACTIVITY</div>
        <div class="synced">SYNCED &middot; ${escapeHtml(syncedDate)}<span class="led"></span></div>
      </div>

      <div class="kpi-grid">
        <div class="kpi">
          <div class="kpi-num-row">
            <span class="kpi-num dot-font">${escapeHtml(totalStr)}</span>
          </div>
          <div class="kpi-label mono">Total Contributions</div>
          <div class="kpi-range mono">${escapeHtml(totalRange)}</div>
        </div>

        <div class="kpi featured">
          <span class="led kpi-led${currActive ? "" : " dim"}"></span>
          <div class="kpi-num-row">
            <span class="kpi-num dot-font">${currNum}</span>
            <span class="kpi-unit mono">${currUnit}</span>
          </div>
          <div class="kpi-label mono">Current Streak</div>
          <div class="kpi-range mono">${escapeHtml(currRange)}</div>
        </div>

        <div class="kpi">
          <div class="kpi-num-row">
            <span class="kpi-num dot-font">${longNum}</span>
            <span class="kpi-unit mono">${longUnit}</span>
          </div>
          <div class="kpi-label mono">Longest Streak</div>
          <div class="kpi-range mono">${escapeHtml(longRange)}</div>
        </div>
      </div>

      <div class="telemetry">
        <div class="telemetry-label mono">LAST 30 DAYS</div>
        <div class="dots-strip">${dotsHtml}</div>
        <div class="telemetry-val mono">${stats.last30Total} IN 30D &middot; ${stats.todayCount} TODAY</div>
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
      last30: stats.last30,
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

  await writeFile(STATS_JSON, `${snapshot}\n`, "utf8");

  console.log(
    JSON.stringify({
      status: "rendered",
      user: USERNAME,
      today,
      totalContributions: stats.totalContributions,
      currentStreak: stats.current,
      longestStreak: stats.longest,
      last30Total: stats.last30Total,
      todayCount: stats.todayCount,
    })
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
