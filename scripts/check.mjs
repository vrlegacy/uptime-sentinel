// Runs every monitor in monitors.json once, attempts repairs, manages incident
// issues (GitHub emails you when one opens), and writes results to data/.
// Node 20+, no dependencies.
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA = path.join(ROOT, "data");
const DRY_RUN = process.argv.includes("--dry-run"); // no issues, no repairs

const config = JSON.parse(await readFile(path.join(ROOT, "monitors.json"), "utf8"));
const alertAfter = config.alertAfterFailures ?? 2;
const historyLimit = config.historyLimit ?? 2016;

async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(path.join(DATA, file), "utf8"));
  } catch {
    return fallback;
  }
}

async function writeJson(file, value) {
  const full = path.join(DATA, file);
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, JSON.stringify(value, null, 2) + "\n");
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- checks ----------

async function checkHttp(m) {
  const attempts = m.attempts ?? 1;
  let last;
  for (let i = 0; i < attempts; i++) {
    const start = Date.now();
    try {
      const res = await fetch(m.url, {
        method: m.method ?? "GET",
        redirect: "follow",
        signal: AbortSignal.timeout(m.timeoutMs ?? 30000),
        headers: { "user-agent": "uptime-sentinel" },
      });
      const body = await res.text();
      const ms = Date.now() - start;
      const okStatus = m.expectStatus ? m.expectStatus.includes(res.status) : res.ok;
      const okText = !m.expectText || body.includes(m.expectText);
      last = {
        ok: okStatus && okText,
        code: res.status,
        ms,
        error: !okStatus ? `HTTP ${res.status}` : !okText ? "Expected text not found in response" : null,
      };
    } catch (e) {
      last = {
        ok: false,
        code: null,
        ms: Date.now() - start,
        error: e.name === "TimeoutError" ? `Timed out after ${m.timeoutMs ?? 30000}ms` : String(e.message ?? e),
      };
    }
    if (last.ok) return last;
    if (i < attempts - 1) await sleep(5000);
  }
  return last;
}

async function supabaseProject(m) {
  const token = process.env[m.secret];
  if (!token) return { skipped: `Secret ${m.secret} not set` };
  const res = await fetch(`https://api.supabase.com/v1/projects/${m.projectRef}`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`Supabase API HTTP ${res.status}`);
  return res.json();
}

async function checkSupabase(m) {
  const start = Date.now();
  try {
    const project = await supabaseProject(m);
    if (project.skipped) return { ok: null, code: null, ms: 0, error: project.skipped };
    const ok = project.status === "ACTIVE_HEALTHY";
    return {
      ok,
      code: project.status,
      ms: Date.now() - start,
      error: ok ? null : `Project status ${project.status}`,
    };
  } catch (e) {
    return { ok: false, code: null, ms: Date.now() - start, error: String(e.message ?? e) };
  }
}

const CHECKS = { http: checkHttp, supabase: checkSupabase };

// ---------- repairs ----------

const REPAIRS = {
  async "render-deploy-hook"(m) {
    const hook = process.env[m.repair.secret];
    if (!hook) return { ok: false, detail: `Secret ${m.repair.secret} not set` };
    const res = await fetch(hook, { method: "POST", signal: AbortSignal.timeout(20000) });
    return { ok: res.ok, detail: `Render deploy hook → HTTP ${res.status}` };
  },

  async "supabase-restore"(m) {
    const token = process.env[m.secret];
    if (!token) return { ok: false, detail: `Secret ${m.secret} not set` };
    const project = await supabaseProject(m);
    // Supabase's docs don't name the paused state; INACTIVE is what a paused project reports.
    if (project.status !== "INACTIVE") {
      return { ok: false, detail: `Status ${project.status} is not restorable automatically` };
    }
    const res = await fetch(`https://api.supabase.com/v1/projects/${m.projectRef}/restore`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(20000),
    });
    return { ok: res.ok, detail: `Supabase restore → HTTP ${res.status}` };
  },
};

// ---------- GitHub issues (alerts) ----------

const repo = process.env.GITHUB_REPOSITORY;
const ghToken = process.env.GITHUB_TOKEN;

async function gh(method, url, body) {
  if (DRY_RUN || !repo || !ghToken) return null;
  const res = await fetch(`https://api.github.com/repos/${repo}${url}`, {
    method,
    headers: {
      authorization: `Bearer ${ghToken}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    console.error(`GitHub API ${method} ${url} → ${res.status}: ${await res.text()}`);
    return null;
  }
  return res.json();
}

const mentions = (config.notify ?? []).map((u) => `@${u}`).join(" ");

async function openIssue(m, result) {
  const issue = await gh("POST", "/issues", {
    title: `🔴 ${m.name} is down`,
    labels: ["incident", m.id],
    body: [
      `**${m.name}** has failed ${alertAfter}+ checks in a row.`,
      "",
      `- Target: ${m.url ?? `Supabase project \`${m.projectRef}\``}`,
      `- Error: \`${result.error}\``,
      `- Detected: ${new Date().toISOString()}`,
      m.repair ? `- Auto-repair: \`${m.repair.type}\` will be attempted (see comments).` : "- No auto-repair configured.",
      "",
      `This issue closes automatically when the check passes again. ${mentions}`,
    ].join("\n"),
  });
  return issue?.number ?? null;
}

const comment = (n, body) => n && gh("POST", `/issues/${n}/comments`, { body });
const closeIssue = (n) => n && gh("PATCH", `/issues/${n}`, { state: "closed", state_reason: "completed" });

// ---------- main ----------

const now = new Date().toISOString();
const status = await readJson("status.json", { updated: null, monitors: {} });
const incidents = await readJson("incidents.json", []);

const results = await Promise.all(
  config.monitors.map(async (m) => [m, await CHECKS[m.type](m)]),
);

for (const [m, r] of results) {
  const prev = status.monitors[m.id] ?? { status: "unknown", consecutiveFailures: 0 };
  const cur = { ...prev, name: m.name, group: m.group, type: m.type, url: m.url ?? null, lastCheck: now };

  cur.ms = r.ms;
  cur.code = r.code;
  cur.error = r.error;

  if (r.ok === null) {
    cur.status = "unknown";
  } else if (r.ok) {
    cur.consecutiveFailures = 0;
    if (prev.status !== "up") cur.since = now;
    cur.status = "up";
    if (prev.incidentIssue) {
      await comment(prev.incidentIssue, `🟢 Recovered at ${now} (${r.ms}ms).`);
      await closeIssue(prev.incidentIssue);
    }
    const open = incidents.find((i) => i.monitor === m.id && !i.resolvedAt);
    if (open) open.resolvedAt = now;
    cur.incidentIssue = null;
  } else {
    cur.consecutiveFailures = (prev.consecutiveFailures ?? 0) + 1;
    if (cur.consecutiveFailures >= alertAfter) {
      if (prev.status !== "down") {
        cur.since = now;
        cur.incidentIssue = await openIssue(m, r);
        incidents.unshift({
          monitor: m.id,
          name: m.name,
          startedAt: now,
          resolvedAt: null,
          error: r.error,
          issue: cur.incidentIssue,
          repairs: [],
        });
      }
      cur.status = "down";

      const cooldown = (m.repair?.cooldownMinutes ?? 60) * 60_000;
      const lastAt = prev.lastRepair ? Date.parse(prev.lastRepair.at) : 0;
      if (m.repair && !DRY_RUN && Date.now() - lastAt > cooldown) {
        let rep;
        try {
          rep = await REPAIRS[m.repair.type](m);
        } catch (e) {
          rep = { ok: false, detail: String(e.message ?? e) };
        }
        cur.lastRepair = { at: now, type: m.repair.type, ...rep };
        await comment(cur.incidentIssue, `🔧 Auto-repair \`${m.repair.type}\`: ${rep.ok ? "triggered" : "failed"} — ${rep.detail}`);
        const open = incidents.find((i) => i.monitor === m.id && !i.resolvedAt);
        open?.repairs.push(cur.lastRepair);
      }
    } else if (prev.status === "unknown") {
      cur.status = "unknown";
    }
  }

  status.monitors[m.id] = cur;

  const history = await readJson(`history/${m.id}.json`, []);
  history.push({ t: now, ok: r.ok, ms: r.ms, code: r.code });
  await writeJson(`history/${m.id}.json`, history.slice(-historyLimit));

  console.log(`${cur.status.padEnd(7)} ${m.id.padEnd(24)} ${r.ms}ms ${r.error ?? ""}`);
}

// Drop monitors that were removed from the config.
for (const id of Object.keys(status.monitors)) {
  if (!config.monitors.some((m) => m.id === id)) delete status.monitors[id];
}

status.updated = now;
await writeJson("status.json", status);
await writeJson("incidents.json", incidents.slice(0, 200));
