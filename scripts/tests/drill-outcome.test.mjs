import assert from 'node:assert/strict';
import test from 'node:test';
import {
  appendDrillLogRow,
  formatDrillLogRow,
  issueTitle,
  matchesDrill,
  planOutcome,
  recordDrillOutcome,
} from '../drill-outcome.mjs';

function fakeGithub(issues) {
  const calls = [];
  let next = 1000;
  const github = {
    calls,
    paginate: async (fn, params) => (await fn(params)).data,
    rest: {
      issues: {
        listForRepo: async ({ state, labels }) => ({
          data: issues.filter((i) => i.state === state && i.labels.includes(labels)),
        }),
        create: async (args) => {
          calls.push(['create', args]);
          const issue = { number: next++, title: args.title, state: 'open', labels: args.labels };
          issues.push(issue);
          return { data: issue };
        },
        createComment: async (args) => {
          calls.push(['comment', args.issue_number, args.body]);
          return { data: {} };
        },
        update: async (args) => {
          calls.push(['update', args.issue_number, args.state ?? null, args.state_reason ?? null, args.title ?? null]);
          const issue = issues.find((i) => i.number === args.issue_number);
          Object.assign(issue, args.state ? { state: args.state } : {}, args.title ? { title: args.title } : {});
          return { data: issue };
        },
      },
    },
  };
  return github;
}

const context = { repo: { owner: 'o', repo: 'r' }, serverUrl: 'https://github.com', runId: 42, workflow: 'Load tests' };
const open = (number, title) => ({ number, title, state: 'open', labels: ['drill-outcome', 'operations'] });

test('matches existing dated titles and the stable title, but not other drills', () => {
  assert.ok(matchesDrill('[drill] load-tests 2026-11-15: failure', 'load-tests'));
  assert.ok(matchesDrill(issueTitle('load-tests'), 'load-tests'));
  assert.ok(!matchesDrill('[drill] load-tests-extra 2026-11-15: failure', 'load-tests'));
  assert.ok(!matchesDrill('[drill] rollback 2026-11-15: failure', 'load-tests'));
});

test('first failure opens one issue', async () => {
  const github = fakeGithub([]);
  const result = await recordDrillOutcome({ github, context, drill: 'load-tests', status: 'failure', details: ['k6 never ran'] });
  assert.equal(result.issueNumber, 1000);
  assert.equal(github.calls.filter(([kind]) => kind === 'create').length, 1);
  assert.equal(github.calls[0][1].title, '[drill] load-tests: failing');
});

test('repeat failure comments on the oldest open issue and closes duplicates', async () => {
  const github = fakeGithub([
    open(10, '[drill] load-tests 2026-11-15: failure'),
    open(20, '[drill] load-tests 2026-11-22: failure'),
    open(30, '[drill] load-tests 2026-11-29: success'),
    open(40, '[drill] backup-restore-test 2026-11-29: failure'),
  ]);
  const result = await recordDrillOutcome({ github, context, drill: 'load-tests', status: 'failure' });
  assert.equal(result.issueNumber, 10);
  assert.deepEqual(result.closed, [20, 30]);
  assert.ok(!github.calls.some(([kind]) => kind === 'create'));
  assert.ok(github.calls.some(([kind, n, body]) => kind === 'comment' && n === 10 && body.includes('/actions/runs/42')));
  assert.ok(github.calls.some(([kind, n, , , title]) => kind === 'update' && n === 10 && title === '[drill] load-tests: failing'));
  assert.ok(github.calls.some(([kind, n, state, reason]) => kind === 'update' && n === 20 && state === 'closed' && reason === 'not_planned'));
  assert.ok(!github.calls.some(([, n]) => n === 40));
});

test('success closes every open issue for the drill and opens none', async () => {
  const github = fakeGithub([open(10, '[drill] load-tests: failing'), open(11, '[drill] chaos-engineering 2026-11-29: success')]);
  const result = await recordDrillOutcome({ github, context, drill: 'load-tests', status: 'success' });
  assert.equal(result.issueNumber, null);
  assert.deepEqual(result.closed, [10]);
  assert.ok(!github.calls.some(([kind]) => kind === 'create'));
  assert.ok(github.calls.some(([kind, n, state, reason]) => kind === 'update' && n === 10 && state === 'closed' && reason === 'completed'));
});

test('planOutcome keeps no success issue as the canonical failure issue', () => {
  const plan = planOutcome([open(1, '[drill] chaos-engineering 2026-11-22: success')], 'failure');
  assert.equal(plan.canonical, null);
  assert.deepEqual(plan.close, [{ number: 1, reason: 'completed' }]);
});

test('appends a row to the end of the outcome table once', () => {
  const md = '# Log\n\n| Date | Drill | Result | RTO / TTR achieved | RPO achieved | Run / issue |\n|---|---|---|---|---|---|\n| a | b | c | d | e | f |\n\n## Notes\n';
  const row = formatDrillLogRow({ date: '2026-12-20', drill: 'load-tests', status: 'success', runUrl: 'https://github.com/o/r/actions/runs/7' });
  assert.equal(row, '| 2026-12-20 | Load tests (`load-tests.yml`) | pass | see run | n/a | [run 7](https://github.com/o/r/actions/runs/7) |');
  const once = appendDrillLogRow(md, row);
  assert.equal(once, md.replace('| a | b | c | d | e | f |\n', `| a | b | c | d | e | f |\n${row}\n`));
  assert.equal(appendDrillLogRow(once, row), once);
});
