import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUT_PATH = resolve(__dirname, "../assets/nothing-stats.svg");

const USERNAME = process.env.GITHUB_USER || "Lazy-BOT19";
const TOKEN = process.env.GITHUB_TOKEN;
const TIME_ZONE = process.env.STATS_TIMEZONE || "Europe/Paris";

if (!TOKEN) {
  console.error("Missing GITHUB_TOKEN environment variable.");
  process.exit(1);
}

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

async function graphql(query, variables = {}) {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
      "User-Agent": `${USERNAME}-profile-stats`,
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

  // Build dense timeline from earliest date up to today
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

  // Current streak: include today if active; otherwise keep alive if yesterday was active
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

  // Last 30 days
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

function squareStyle(count, max30) {
  if (count <= 0) {
    return { fill: "#161618", stroke: "#222224" };
  }
  const ratio = max30 > 0 ? count / max30 : 0;
  if (ratio >= 0.8) return { fill: "#D71921", stroke: "#D71921" };
  if (ratio >= 0.5) return { fill: "#FFFFFF", stroke: "#FFFFFF" };
  if (ratio >= 0.25) return { fill: "#8E8E93", stroke: "#8E8E93" };
  return { fill: "#48484A", stroke: "#48484A" };
}

function escapeXml(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function renderSvg({ createdDate, today, stats }) {
  const currentYear = Number(today.slice(0, 4));
  const totalStr = stats.totalContributions.toLocaleString("en-US");
  const totalRange = `${formatDate(createdDate, true)} — PRESENT`;

  const currLabel = stats.current.count === 1 ? "DAY" : "DAYS";
  const currRange = formatRange(stats.current.start, stats.current.end, currentYear);

  const longLabel = stats.longest.count === 1 ? "DAY" : "DAYS";
  const longRange = formatRange(stats.longest.start, stats.longest.end, currentYear);

  const syncedDate = formatDate(today, true);

  // 30 squares centered between LAST 30 DAYS label and summary text
  const squareSize = 14;
  const squareStep = 19;
  const stripStartX = 200;
  const stripY = 259;

  const squares = stats.last30
    .map((day, idx) => {
      const { fill, stroke } = squareStyle(day.count, stats.max30);
      const x = stripStartX + idx * squareStep;
      const tip = `${day.date}: ${day.count} contribution${day.count === 1 ? "" : "s"}`;
      return `      <rect x="${x}" y="${stripY}" width="${squareSize}" height="${squareSize}" rx="3" fill="${fill}" stroke="${stroke}" stroke-width="1"><title>${escapeXml(tip)}</title></rect>`;
    })
    .join("\n");

  const summary = `${stats.last30Total} IN 30D · ${stats.todayCount} TODAY`;

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 316" width="1024" height="316" role="img" aria-label="${escapeXml(`${USERNAME} GitHub Activity & Streak`)}">
  <defs>
    <pattern id="dots" x="0" y="0" width="24" height="24" patternUnits="userSpaceOnUse">
      <circle cx="12" cy="12" r="1" fill="#1C1C1E" />
    </pattern>
    <clipPath id="card-clip">
      <rect width="1024" height="316" rx="24" />
    </clipPath>
    <style>
      .mono {
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace;
      }
      .meta {
        font-size: 12px;
        fill: #6E6E73;
        letter-spacing: 2.2px;
      }
      .num {
        font-size: 46px;
        font-weight: 700;
        fill: #FFFFFF;
        letter-spacing: -1px;
      }
      .unit {
        font-size: 13px;
        font-weight: 500;
        fill: #8E8E93;
        letter-spacing: 1.8px;
      }
      .label {
        font-size: 12px;
        font-weight: 600;
        fill: #A1A1A6;
        letter-spacing: 2px;
      }
      .label-active {
        font-size: 12px;
        font-weight: 700;
        fill: #FFFFFF;
        letter-spacing: 2px;
      }
      .range {
        font-size: 11px;
        fill: #71717A;
        letter-spacing: 1.2px;
      }
      .range-active {
        font-size: 11px;
        fill: #8E8E93;
        letter-spacing: 1.2px;
      }
      .strip-label {
        font-size: 11px;
        fill: #6E6E73;
        letter-spacing: 2px;
      }
      .strip-val {
        font-size: 11px;
        fill: #A1A1A6;
        letter-spacing: 1.5px;
      }
    </style>
  </defs>

  <g clip-path="url(#card-clip)">
    <rect width="1024" height="316" rx="24" fill="#000000" />
    <rect width="1024" height="316" fill="url(#dots)" />

    <!-- Header bar -->
    <text x="64" y="48" class="mono meta">03 / ACTIVITY</text>
    <text x="938" y="48" text-anchor="end" class="mono meta">SYNCED · ${escapeXml(syncedDate)}</text>
    <circle cx="955" cy="43.5" r="4.5" fill="#D71921" />

    <!-- Top divider -->
    <line x1="64" y1="74" x2="960" y2="74" stroke="#222224" stroke-width="1" stroke-dasharray="3 5" />

    <!-- Vertical column dividers -->
    <line x1="341" y1="98" x2="341" y2="210" stroke="#222224" stroke-width="1" stroke-dasharray="3 5" />
    <line x1="683" y1="98" x2="683" y2="210" stroke="#222224" stroke-width="1" stroke-dasharray="3 5" />

    <!-- Col 1: Total Contributions -->
    <g transform="translate(170, 0)">
      <text x="0" y="144" text-anchor="middle" class="mono num">${escapeXml(totalStr)}</text>
      <text x="0" y="176" text-anchor="middle" class="mono label">TOTAL CONTRIBUTIONS</text>
      <text x="0" y="199" text-anchor="middle" class="mono range">${escapeXml(totalRange)}</text>
    </g>

    <!-- Col 2: Current Streak (Featured) -->
    <g transform="translate(512, 0)">
      <text x="0" y="144" text-anchor="middle" class="mono num">${stats.current.count}<tspan class="unit" dx="8">${currLabel}</tspan></text>
      <circle cx="-74" cy="172" r="3.5" fill="${stats.current.count > 0 ? "#D71921" : "#48484A"}" />
      <text x="6" y="176" text-anchor="middle" class="mono label-active">CURRENT STREAK</text>
      <text x="0" y="199" text-anchor="middle" class="mono range-active">${escapeXml(currRange)}</text>
    </g>

    <!-- Col 3: Longest Streak -->
    <g transform="translate(854, 0)">
      <text x="0" y="144" text-anchor="middle" class="mono num">${stats.longest.count}<tspan class="unit" dx="8">${longLabel}</tspan></text>
      <text x="0" y="176" text-anchor="middle" class="mono label">LONGEST STREAK</text>
      <text x="0" y="199" text-anchor="middle" class="mono range">${escapeXml(longRange)}</text>
    </g>

    <!-- Bottom divider -->
    <line x1="64" y1="234" x2="960" y2="234" stroke="#222224" stroke-width="1" stroke-dasharray="3 5" />

    <!-- Last 30 days dot-matrix strip -->
    <text x="64" y="270" class="mono strip-label">LAST 30 DAYS</text>
    <g>
${squares}
    </g>
    <text x="960" y="270" text-anchor="end" class="mono strip-val">${escapeXml(summary)}</text>
  </g>

  <!-- Crisp outer border -->
  <rect x="0.5" y="0.5" width="1023" height="315" rx="23.5" fill="none" stroke="#222224" stroke-width="1" />
</svg>
`;
}

async function main() {
  const today = todayInTz(TIME_ZONE);
  const { createdDate, dayMap } = await fetchAllDays(USERNAME);
  const stats = computeStats(dayMap, today);
  const svg = renderSvg({ createdDate, today, stats });

  await mkdir(dirname(OUT_PATH), { recursive: true });
  await writeFile(OUT_PATH, svg, "utf8");

  console.log(
    JSON.stringify({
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
