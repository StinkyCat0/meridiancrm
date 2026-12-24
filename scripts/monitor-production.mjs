const ORIGINS = (process.env.MONITOR_ORIGINS || "https://crm.meridianstudios.org")
  .split(",")
  .map((value) => value.trim().replace(/\/+$/, ""))
  .filter(Boolean);
const HEALTH_PATH = process.env.MONITOR_HEALTH_PATH || "/api/v1/health";
const ISSUE_TITLE =
  process.env.MONITOR_ISSUE_TITLE || "Production monitor failure - crm.meridianstudios.org";
const TIMEOUT_MS = 10_000;
const failures = [];

async function request(url, init = {}) {
  return fetch(url, {
    ...init,
    redirect: "follow",
    headers: { "user-agent": "meridian-crm-monitor/1.0", ...(init.headers || {}) },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

function record(origin, detail) {
  failures.push(`${origin}: ${detail}`);
}

for (const origin of ORIGINS) {
  let healthBody;
  try {
    const response = await request(`${origin}${HEALTH_PATH}`, { cache: "no-store" });
    if (!response.ok) {
      record(origin, `health returned ${response.status}`);
      continue;
    }
    healthBody = await response.json();
    if (healthBody?.status !== "ok" || healthBody?.database !== "up") {
      record(
        origin,
        `health body invalid: status=${healthBody?.status ?? "missing"} database=${healthBody?.database ?? "missing"}`,
      );
      continue;
    }
  } catch (error) {
    record(origin, `health request failed: ${error?.name || "error"}`);
    continue;
  }

  try {
    const htmlResponse = await request(`${origin}/`, { cache: "no-store" });
    if (!htmlResponse.ok) {
      record(origin, `homepage returned ${htmlResponse.status}`);
      continue;
    }
    const html = await htmlResponse.text();
    const match = html.match(/assets\/index-[^"']+\.js/);
    if (!match) {
      record(origin, "homepage is missing the built entry asset");
      continue;
    }
    const asset = match[0];
    const assetResponse = await request(`${origin}/${asset}`, { cache: "no-store" });
    const body = assetResponse.ok ? await assetResponse.text() : "";
    if (!assetResponse.ok || body.length === 0) {
      record(origin, `asset ${asset} unavailable (status ${assetResponse.status})`);
      continue;
    }
    console.log(
      `OK ${origin} health=ok database=up asset=${asset} version=${healthBody?.version ?? "n/a"}`,
    );
  } catch (error) {
    record(origin, `web asset request failed: ${error?.name || "error"}`);
  }
}

async function githubIssues(path, init = {}) {
  const response = await request(`https://api.github.com${path}`, {
    ...init,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
      "x-github-api-version": "2022-11-28",
      "content-type": "application/json",
      ...(init.headers || {}),
    },
  });
  if (!response.ok) {
    throw new Error(`GitHub API ${path} returned ${response.status}`);
  }
  return response.status === 204 ? null : response.json();
}

async function reportIssue() {
  if (process.env.REPORT_GITHUB_ISSUES !== "1" || !process.env.GITHUB_TOKEN) return;
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo) return;
  const runUrl = `${process.env.GITHUB_SERVER_URL || "https://github.com"}/${repo}/actions/runs/${process.env.GITHUB_RUN_ID || ""}`;
  const openIssues = await githubIssues(`/repos/${repo}/issues?state=open&per_page=100`);
  const existing = openIssues.find((issue) => !issue.pull_request && issue.title === ISSUE_TITLE);
  if (failures.length > 0) {
    const body = [
      `Production monitor failed at ${new Date().toISOString()}.`,
      "",
      "```",
      ...failures,
      "```",
      "",
      `Workflow run: ${runUrl}`,
    ].join("\n");
    if (existing) {
      await githubIssues(`/repos/${repo}/issues/${existing.number}/comments`, {
        method: "POST",
        body: JSON.stringify({ body }),
      });
    } else {
      await githubIssues(`/repos/${repo}/issues`, {
        method: "POST",
        body: JSON.stringify({ title: ISSUE_TITLE, body }),
      });
    }
    return;
  }
  if (existing) {
    await githubIssues(`/repos/${repo}/issues/${existing.number}/comments`, {
      method: "POST",
      body: JSON.stringify({
        body: `Production monitor recovered at ${new Date().toISOString()}.\n\nWorkflow run: ${runUrl}`,
      }),
    });
    await githubIssues(`/repos/${repo}/issues/${existing.number}`, {
      method: "PATCH",
      body: JSON.stringify({ state: "closed", state_reason: "completed" }),
    });
  }
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`FAIL ${failure}`);
  await reportIssue().catch((error) => console.error(`monitor issue report failed: ${error.message}`));
  process.exit(1);
}
await reportIssue().catch((error) => console.error(`monitor issue report failed: ${error.message}`));
console.log("Production monitor passed.");
