#!/usr/bin/env node
/**
 * Count all-time posts matching a phrase via:
 *   GET /2/tweets/counts/all
 *
 * Usage:
 *   X_BEARER_TOKEN="..." node get-total-mentions.js "onion burger" 
 *   X_BEARER_TOKEN="..." node get-total-mentions.js "onion burger" --exclude-retweets
 *   X_BEARER_TOKEN="..." node get-total-mentions.js "onion burger" --start 2006-03-21T00:00:00Z --end 2026-02-08T00:00:00Z
 */

const API_URL = "https://api.x.com/2/tweets/counts/all";

function usage(exitCode = 0) {
  console.log(`
Usage:
	X_BEARER_TOKEN="..." node get-total-mentions.js "<phrase1>" ["<phrase2>" ...] [options]
	

Options:
  --query "<raw query>"     Use a full twitter query string instead of a phrase
  --exclude-retweets        Add -is:retweet
  --granularity day|hour    Default: day
  --start <ISO8601>         Default: 2006-03-01T00:00:00Z
  --end <ISO8601>           Default: now
  --quiet                   Only print the final total
  --max-pages <N>           Safety limit (default: unlimited)

Examples:
  X_BEARER_TOKEN="..." node get-total-mentions.js "happy hour"
  X_BEARER_TOKEN="..." node get-total-mentions.js "happy hour" --exclude-retweets
  X_BEARER_TOKEN="..." node get-total-mentions.js --query '"happy hour" lang:en -is:retweet'
	X_BEARER_TOKEN="..." node get-total-mentions.js "bfb 23" "bfb23" "bfb-23"
`.trim());
  process.exit(exitCode);
}

function parseArgs(argv) {
  const out = {
		phrases: [],
    query: null,
    excludeRetweets: false,
    granularity: "day",
    start: "2006-03-21T00:00:00Z",
    end: null, // null => omit => "now"
    quiet: false,
    maxPages: Infinity,
  };

  const args = [...argv];
  while (args.length) {
    const a = args.shift();

    if (a === "-h" || a === "--help") usage(0);
    if (a === "--exclude-retweets") { out.excludeRetweets = true; continue; }
    if (a === "--quiet") { out.quiet = true; continue; }

    if (a === "--granularity") {
      const g = args.shift();
      if (!g || !["day", "hour", "minute"].includes(g)) {
        console.error("Invalid --granularity. Use day|hour|minute.");
        process.exit(2);
      }
      out.granularity = g;
      continue;
    }

    if (a === "--start") { out.start = args.shift() ?? out.start; continue; }
    if (a === "--end") { out.end = args.shift() ?? out.end; continue; }

    if (a === "--max-pages") {
      const n = Number(args.shift());
      if (!Number.isFinite(n) || n <= 0) {
        console.error("Invalid --max-pages.");
        process.exit(2);
      }
      out.maxPages = n;
      continue;
    }

    if (a === "--query") {
      out.query = args.shift();
      if (!out.query) {
        console.error("Missing value for --query");
        process.exit(2);
      }
      continue;
    }

		// Any non-flag becomes a phrase (unless --query is provided)
		if (!a.startsWith("-") && !out.query) {
			out.phrases.push(a);
			continue;
		}

    console.error(`Unknown argument: ${a}`);
    usage(2);
  }

  return out;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
function formatHuman(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;

  return new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(d);
}
function parseEpochToMs(epochStr) {
  const n = Number(epochStr);
  if (!Number.isFinite(n)) return null;
  // if it ever comes back in ms, handle that too
  return n > 1e12 ? n : n * 1000;
}

function formatHumanFromMs(ms) {
  return new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(new Date(ms));
}

function sumBucketCounts(data) {
  if (!Array.isArray(data)) return 0;
  let s = 0;
  for (const row of data) s += Number(row.tweet_count || 0);
  return s;
}

function utcMonthKeyFromIso(iso) {
  // iso like "2025-10-01T00:00:00.000Z" -> "2025-10"
  return typeof iso === "string" ? iso.slice(0, 7) : null;
}

function makeLast12UtcMonthKeys(now = new Date()) {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11, 1, 0, 0, 0));
  const keys = [];
  for (let i = 0; i < 12; i++) {
    const d = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + i, 1, 0, 0, 0));
    const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    keys.push(key);
  }
  return keys;
}

function formatMonthLabelUtc(monthKey) {
  // "2025-10" -> "Oct 2025"
  const d = new Date(`${monthKey}-01T00:00:00Z`);
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(d);
}

// Basic retry wrapper with rate-limit handling
async function fetchJsonWithRetry(url, headers, opts = {}, attempt = 1) {
  const res = await fetch(url, { headers });

  // Rate limited
  if (res.status === 429) {
    const retryAfter = res.headers.get("retry-after"); // seconds (sometimes present)
    const reset = res.headers.get("x-rate-limit-reset"); // unix seconds (often present)

    let waitMs = 60_000;

    if (retryAfter && Number.isFinite(Number(retryAfter))) {
      waitMs = Math.max(1, Number(retryAfter)) * 1000;
    } else {
      const resetMs = parseEpochToMs(reset);
      if (resetMs) {
        waitMs = resetMs - Date.now() + 1000; // +1s buffer
        if (waitMs < 1000) waitMs = 1000;
      }
    }

    if (!opts.quiet) {
      const until =
        reset ? formatHumanFromMs(parseEpochToMs(reset) ?? (Date.now() + waitMs)) : formatHumanFromMs(Date.now() + waitMs);
      console.log(`Rate limit hit (429). Waiting ${Math.ceil(waitMs / 1000)}s until ${until}…`);
    }

    await sleep(waitMs);
    return fetchJsonWithRetry(url, headers, opts, attempt);
  }
	

  // Transient server errors
  if (res.status >= 500 && res.status <= 599 && attempt <= 6) {
    const backoffMs = Math.min(30_000, 500 * Math.pow(2, attempt - 1));
    await sleep(backoffMs);
    return fetchJsonWithRetry(url, headers, attempt + 1);
  }

  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* keep null */ }

	if (!res.ok) {
    const parts = [];

    if (json?.title) parts.push(json.title);
    if (json?.detail) parts.push(json.detail);

    // twitter often returns more specific info here
    if (Array.isArray(json?.errors) && json.errors.length) {
      const errText = json.errors
        .map((e) => e.detail || e.message || e.title || JSON.stringify(e))
        .join(" | ");
      parts.push(`errors: ${errText}`);
    }

    // Fallback to raw text if JSON parsing didn’t work
    if (!parts.length && text) parts.push(text);
    if (!parts.length) parts.push(`HTTP ${res.status}`);

    throw new Error(parts.join(" — "));
  }

  return { json, headers: res.headers };
}

async function main() {
  const cfg = parseArgs(process.argv.slice(2));
	if (!cfg.query && (!cfg.phrases || cfg.phrases.length === 0)) usage(2);

	const token = process.env.X_BEARER_TOKEN;
  if (!token) {
    console.error("Missing X_BEARER_TOKEN environment variable.");
    process.exit(2);
  }

  // Build query:
  // - For an exact phrase match, wrap in quotes (and escape quotes inside).
  // - Or allow passing a raw query via --query.
	let query = cfg.query;

	if (!query) {
		const quoted = cfg.phrases.map((p) => `"${p.replace(/"/g, '\\"')}"`);
		query = quoted.length === 1 ? quoted[0] : `(${quoted.join(" OR ")})`;
	}

	if (cfg.excludeRetweets) query += " -is:retweet";

	// Month bins for last 12 UTC calendar months
	const now = new Date();
	const last12MonthKeys = makeLast12UtcMonthKeys(now);
	const monthCounts = Object.fromEntries(last12MonthKeys.map((k) => [k, 0]));
	const oldestMonthStartMs = Date.parse(`${last12MonthKeys[0]}-01T00:00:00Z`);
	let monthlyDone = false; // once pages go older than our window, stop processing buckets

  let total = 0;
  let nextToken = undefined;
  let page = 0;

	if (!cfg.quiet) console.log("Requesting counts…");

  while (page < cfg.maxPages) {
    const params = new URLSearchParams();
    params.set("query", query);
    params.set("granularity", cfg.granularity);
    if (cfg.start) params.set("start_time", cfg.start);
    if (cfg.end) params.set("end_time", cfg.end);
    if (nextToken) params.set("next_token", nextToken);

    const url = `${API_URL}?${params.toString()}`;
		const { json, headers } = await fetchJsonWithRetry(
			url,
			{ Authorization: `Bearer ${token}` },
			{ quiet: cfg.quiet }
		);
		const remaining = headers.get("x-rate-limit-remaining");
		const reset = headers.get("x-rate-limit-reset");

		const buckets = json?.data || [];
		const windowStartIso = buckets[0]?.start;
		const windowStartHuman = windowStartIso ? formatHuman(windowStartIso) : "";
		if (!monthlyDone && buckets.length) {
			const windowStartMs = Date.parse(buckets[0].start);
			if (Number.isFinite(windowStartMs) && windowStartMs < oldestMonthStartMs) {
				monthlyDone = true;
			} else {
				for (const b of buckets) {
					const startMs = Date.parse(b.start);
					if (!Number.isFinite(startMs) || startMs < oldestMonthStartMs) continue;

					const k = utcMonthKeyFromIso(b.start);
					if (k && Object.prototype.hasOwnProperty.call(monthCounts, k)) {
						monthCounts[k] += Number(b.tweet_count || 0);
					}
				}
			}
		}

    const pageTotal =
      Number(json?.meta?.total_tweet_count) || sumBucketCounts(json?.data);

    total += pageTotal;
    page += 1;

    if (!cfg.quiet) {
      const remaining = headers.get("x-rate-limit-remaining");
      const reset = headers.get("x-rate-limit-reset");
      const windowInfo =
        remaining && reset ? ` | rate remaining: ${remaining}, reset: ${reset}` : "";
			console.log(
				`page ${page}${windowStartHuman ? ` [${windowStartHuman}]` : ""}: +${pageTotal.toLocaleString()} ` +
				`(running total: ${total.toLocaleString()})${windowInfo}`
			);
    }

    nextToken = json?.meta?.next_token;
		if (nextToken && remaining === "0" && reset) {
			const resetMs = parseEpochToMs(reset);
			if (resetMs) {
				const waitMs = resetMs - Date.now() + 1000; // +1s buffer
				if (waitMs > 0 && !cfg.quiet) {
					console.log(
						`Rate limit reached; waiting ${Math.ceil(waitMs / 1000)}s until ${formatHumanFromMs(resetMs)}`
					);
				}
				if (waitMs > 0) await sleep(waitMs);
			}
		}
    if (!nextToken) break;
  }

	if (!cfg.quiet) {
		const through = new Intl.DateTimeFormat(undefined, {
			year: "numeric",
			month: "short",
			day: "2-digit",
			timeZoneName: "short",
		}).format(new Date());

		console.log(`\nLast 12 months by calendar month (UTC buckets; through ${through}):`);
		for (const k of last12MonthKeys) {
			console.log(`${formatMonthLabelUtc(k)}: ${monthCounts[k].toLocaleString()}`);
		}
		console.log("");
	}

  console.log(total.toLocaleString());
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
