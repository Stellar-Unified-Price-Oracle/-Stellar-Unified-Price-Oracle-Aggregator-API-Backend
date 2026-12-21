#!/usr/bin/env node
/**
 * One open issue per drill type.
 *
 * - A failed drill comments on the open issue for that drill (or opens one) and
 *   closes any duplicates.
 * - A successful drill closes the open issue and is recorded in
 *   docs/operations/DRILL_LOG.md instead of opening an issue.
 *
 * Used from .github/actions/record-drill-outcome through actions/github-script
 * (recordDrillOutcome) and from the command line:
 *
 *   node scripts/drill-outcome.mjs append-log --drill <name> --workflow <file> --status success --run-url <url> [--rto <v>] [--rpo <v>]
 *   GITHUB_TOKEN=... node scripts/drill-outcome.mjs dedupe --repo <owner/repo> [--dry-run]
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DRILL_LOG = path.join(ROOT, 'docs/operations/DRILL_LOG.md');
export const LABELS = ['drill-outcome', 'operations'];

export const DRILLS = {
  'backup-restore-test': { workflow: 'backup-restore-test.yml', label: 'Backup/restore' },
  'chaos-engineering': { workflow: 'chaos-engineering.yml', label: 'Chaos engineering' },
  'load-tests': { workflow: 'load-tests.yml', label: 'Load tests' },
  'regional failover': { workflow: 'disaster-recovery-drill.yml', label: 'Regional failover' },
  rollback: { workflow: 'rollback.yml', label: 'Rollback' },
  'secret-rotation-drill': { workflow: 'secret-rotation-drill.yml', label: 'Secret rotation' },
};

export function issueTitle(drill) {
  return `[drill] ${drill}: failing`;
}

export function matchesDrill(title, drill) {
  const prefix = `[drill] ${drill}`;
  return title === prefix || title.startsWith(`${prefix} `) || title.startsWith(`${prefix}:`);
}

function isSuccessTitle(title) {
  return /:\s*success\s*$/i.test(title);
}

export async function findOpenDrillIssues(github, repo, drill) {
  const issues = await github.paginate(github.rest.issues.listForRepo, {
    ...repo,
    state: 'open',
    labels: LABELS[0],
    per_page: 100,
  });
  return issues
    .filter((issue) => !issue.pull_request && matchesDrill(issue.title, drill))
    .sort((a, b) => a.number - b.number);
}

export function planOutcome(openIssues, status) {
  if (status === 'success') {
    return { canonical: null, close: openIssues.map((i) => ({ number: i.number, reason: 'completed' })) };
  }
  const failing = openIssues.filter((i) => !isSuccessTitle(i.title));
  const canonical = failing[0] ?? null;
  const close = openIssues
    .filter((i) => i !== canonical)
    .map((i) => ({ number: i.number, reason: isSuccessTitle(i.title) ? 'completed' : 'not_planned' }));
  return { canonical, close };
}

export function outcomeComment({ status, runUrl, details = [] }) {
  return [
    `**${status === 'success' ? 'Drill passed' : 'Drill failed again'}** — ${runUrl}`,
    ...(details.length ? ['', ...details] : []),
  ].join('\n');
}

export async function recordDrillOutcome({ github, context, core, drill, status, details = [] }) {
  const repo = { owner: context.repo.owner, repo: context.repo.repo };
  const runUrl = `${context.serverUrl}/${repo.owner}/${repo.repo}/actions/runs/${context.runId}`;
  const normalized = status === 'success' ? 'success' : 'failure';
  const open = await findOpenDrillIssues(github, repo, drill);
  const plan = planOutcome(open, normalized);
  let issueNumber = plan.canonical?.number ?? null;

  if (normalized === 'failure') {
    if (plan.canonical) {
      await github.rest.issues.createComment({
        ...repo,
        issue_number: plan.canonical.number,
        body: outcomeComment({ status: normalized, runUrl, details }),
      });
      if (plan.canonical.title !== issueTitle(drill)) {
        await github.rest.issues.update({ ...repo, issue_number: plan.canonical.number, title: issueTitle(drill) });
      }
    } else {
      const { data } = await github.rest.issues.create({
        ...repo,
        title: issueTitle(drill),
        labels: LABELS,
        body: [
          `The scheduled **${drill}** drill is failing. Later failing runs comment here;`,
          'the next successful run closes this issue automatically.',
          '',
          `First failing run: ${runUrl}`,
          `Workflow: ${context.workflow}`,
          ...(details.length ? ['', ...details] : []),
        ].join('\n'),
      });
      issueNumber = data.number;
    }
  }

  for (const { number, reason } of plan.close) {
    const body =
      normalized === 'success'
        ? outcomeComment({ status: normalized, runUrl, details }) + '\n\nClosing: the drill is passing again.'
        : reason === 'completed'
          ? `Superseded by #${issueNumber}, which tracks the current ${drill} failure.`
          : `Duplicate of #${issueNumber}; one issue per drill type is kept open.`;
    await github.rest.issues.createComment({ ...repo, issue_number: number, body });
    await github.rest.issues.update({ ...repo, issue_number: number, state: 'closed', state_reason: reason });
  }

  core?.setOutput?.('issue-number', issueNumber ?? '');
  core?.setOutput?.('closed', plan.close.map((c) => c.number).join(','));
  core?.info?.(
    `${drill}: ${normalized}; open issue ${issueNumber ?? 'none'}; closed ${plan.close.map((c) => `#${c.number}`).join(', ') || 'none'}`,
  );
  return { issueNumber, closed: plan.close.map((c) => c.number), runUrl };
}

export function formatDrillLogRow({ date, drill, status, rto, rpo, runUrl }) {
  const meta = DRILLS[drill] ?? { workflow: '', label: drill };
  const name = meta.workflow ? `${meta.label} (\`${meta.workflow}\`)` : meta.label;
  const runId = runUrl.split('/').pop();
  return `| ${date} | ${name} | ${status === 'success' ? 'pass' : status} | ${rto || 'see run'} | ${rpo || 'n/a'} | [run ${runId}](${runUrl}) |`;
}

export function appendDrillLogRow(markdown, row) {
  const lines = markdown.split('\n');
  const header = lines.findIndex((l) => /^\|\s*Date\s*\|/.test(l));
  if (header === -1) throw new Error('DRILL_LOG.md has no "| Date |" table');
  let end = header + 1;
  while (end + 1 < lines.length && lines[end + 1].startsWith('|')) end++;
  if (lines.slice(header, end + 1).includes(row)) return markdown;
  lines.splice(end + 1, 0, row);
  return lines.join('\n');
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const key = argv[i].slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) args[key] = true;
      else args[key] = argv[++i];
    } else args._.push(argv[i]);
  }
  return args;
}

function restClient(token) {
  const call = async (method, url, body) => {
    const res = await fetch(`https://api.github.com${url}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'user-agent': 'drill-outcome-script',
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new Error(`${method} ${url}: ${res.status} ${await res.text()}`);
    return { data: await res.json() };
  };
  const listForRepo = ({ owner, repo, state, labels, per_page, page = 1 }) =>
    call('GET', `/repos/${owner}/${repo}/issues?state=${state}&labels=${encodeURIComponent(labels)}&per_page=${per_page}&page=${page}`);
  return {
    paginate: async (fn, params) => {
      const all = [];
      for (let page = 1; ; page++) {
        const { data } = await fn({ ...params, page });
        all.push(...data);
        if (data.length < params.per_page) return all;
      }
    },
    rest: {
      issues: {
        listForRepo,
        createComment: ({ owner, repo, issue_number, body }) =>
          call('POST', `/repos/${owner}/${repo}/issues/${issue_number}/comments`, { body }),
        update: ({ owner, repo, issue_number, ...rest }) =>
          call('PATCH', `/repos/${owner}/${repo}/issues/${issue_number}`, rest),
      },
    },
  };
}

async function dedupe({ repo, dryRun, token }) {
  const [owner, name] = String(repo).split('/');
  const github = restClient(token);
  for (const drill of Object.keys(DRILLS)) {
    const open = await findOpenDrillIssues(github, { owner, repo: name }, drill);
    if (open.length === 0) continue;
    const latest = open[open.length - 1];
    const status = isSuccessTitle(latest.title) ? 'success' : 'failure';
    const plan = planOutcome(open, status);
    const keep = plan.canonical;
    console.log(
      `${drill}: ${open.length} open; latest run ${status}; keep ${keep ? `#${keep.number}` : 'none'}; ` +
        `close ${plan.close.map((c) => `#${c.number}`).join(', ') || 'none'}`,
    );
    if (dryRun) continue;
    if (keep && keep.title !== issueTitle(drill)) {
      await github.rest.issues.update({ owner, repo: name, issue_number: keep.number, title: issueTitle(drill) });
    }
    for (const { number, reason } of plan.close) {
      const body = keep
        ? `Duplicate of #${keep.number}; one issue per drill type is kept open.`
        : `The latest ${drill} drill passed, so nothing needs action. Successful drills are now recorded in docs/operations/DRILL_LOG.md instead of issues.`;
      await github.rest.issues.createComment({ owner, repo: name, issue_number: number, body });
      await github.rest.issues.update({ owner, repo: name, issue_number: number, state: 'closed', state_reason: reason });
    }
  }
}

async function main(argv) {
  const args = parseArgs(argv);
  const command = args._[0];
  if (command === 'append-log') {
    if (!args.drill || !args.status || !args['run-url']) {
      throw new Error('append-log needs --drill, --status and --run-url');
    }
    const row = formatDrillLogRow({
      date: args.date || new Date().toISOString().slice(0, 10),
      drill: args.drill,
      status: args.status,
      rto: args.rto,
      rpo: args.rpo,
      runUrl: args['run-url'],
    });
    writeFileSync(DRILL_LOG, appendDrillLogRow(readFileSync(DRILL_LOG, 'utf8'), row));
    console.log(row);
    return 0;
  }
  if (command === 'dedupe') {
    const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
    if (!args.repo || !token) throw new Error('dedupe needs --repo owner/repo and GITHUB_TOKEN');
    await dedupe({ repo: args.repo, dryRun: Boolean(args['dry-run']), token });
    return 0;
  }
  console.error('usage: drill-outcome.mjs append-log|dedupe ...');
  return 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(error.message);
      process.exitCode = 1;
    },
  );
}
