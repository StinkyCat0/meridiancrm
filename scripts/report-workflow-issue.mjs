const title = process.env.REPORT_TITLE;
const result = process.env.REPORT_RESULT || "unknown";
const repo = process.env.GITHUB_REPOSITORY;
const token = process.env.GITHUB_TOKEN;
const runUrl = process.env.REPORT_RUN_URL || "";
const sha = process.env.REPORT_SHA || "";

if (!title || !repo || !token) {
  console.log("Workflow issue reporting skipped (missing configuration).");
  process.exit(0);
}

async function api(path, init = {}) {
  const response = await fetch(`https://api.github.com${path}`, {
    ...init,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "x-github-api-version": "2022-11-28",
      "content-type": "application/json",
      ...(init.headers || {}),
    },
  });
  if (!response.ok) throw new Error(`GitHub API ${path} returned ${response.status}`);
  return response.status === 204 ? null : response.json();
}

try {
  const openIssues = await api(`/repos/${repo}/issues?state=open&per_page=100`);
  const existing = openIssues.find((issue) => !issue.pull_request && issue.title === title);
  if (result === "failure") {
    const body = [
      `Deployment workflow failed at ${new Date().toISOString()}.`,
      "",
      `Commit: ${sha || "unknown"}`,
      `Workflow run: ${runUrl || "unknown"}`,
      "",
      "Inspect the failed run logs and fix the deploy before retrying. Secrets are not included in this issue.",
    ].join("\n");
    if (existing) {
      await api(`/repos/${repo}/issues/${existing.number}/comments`, {
        method: "POST",
        body: JSON.stringify({ body }),
      });
    } else {
      await api(`/repos/${repo}/issues`, {
        method: "POST",
        body: JSON.stringify({ title, body }),
      });
    }
  } else if (result === "success" && existing) {
    await api(`/repos/${repo}/issues/${existing.number}/comments`, {
      method: "POST",
      body: JSON.stringify({
        body: `Deployment workflow recovered at ${new Date().toISOString()}.\n\nCommit: ${sha || "unknown"}\nWorkflow run: ${runUrl || "unknown"}`,
      }),
    });
    await api(`/repos/${repo}/issues/${existing.number}`, {
      method: "PATCH",
      body: JSON.stringify({ state: "closed", state_reason: "completed" }),
    });
  }
} catch (error) {
  console.error(`workflow issue reporting failed: ${error.message}`);
  process.exitCode = 1;
}
