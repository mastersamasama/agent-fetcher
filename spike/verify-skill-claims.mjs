// Run every command form the `acquire` skill documents and check it behaves as claimed.
// A skill that lies is worse than no skill: the agent follows it and cannot tell why the
// result makes no sense.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(execFile);

async function af(args, { expectExit = 0 } = {}) {
  try {
    const { stdout } = await run('node', ['dist/cli.js', ...args], { maxBuffer: 64 * 1024 * 1024 });
    return { code: 0, stdout };
  } catch (e) {
    return { code: e.code ?? -1, stdout: e.stdout ?? '' };
  }
}

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

// --- claim: default output is markdown with frontmatter and a nonce block
{
  const r = await af(['get', 'https://example.com/']);
  const hasFm = r.stdout.startsWith('---');
  const hasNonce = /---AF-CONTENT-BEGIN:[a-f0-9]+---/.test(r.stdout);
  check('default get is markdown with frontmatter + nonce', hasFm && hasNonce, `exit=${r.code}`);
}

// --- claim: --jsonl makes a multi-URL batch a line loop
{
  const r = await af(['get', 'https://example.com/', 'https://www.iana.org/help/example-domains', '--jsonl']);
  const lines = r.stdout.trim().split('\n').filter(Boolean);
  let parsed = 0;
  for (const l of lines) {
    try {
      JSON.parse(l);
      parsed++;
    } catch {
      /* not a line-object */
    }
  }
  check('--jsonl: one parseable object per line', parsed === 2 && lines.length === 2, `${parsed}/${lines.length} lines`);
}

// --- claim: --links returns the ARTICLE's ranked outbound links
{
  const r = await af(['get', 'https://tech.meituan.com/2020/08/20/KDD-Cup-Debiasing-Practice.html', '--json', '--links', '5']);
  const d = JSON.parse(r.stdout);
  const ok = typeof d.links?.total === 'number' && Array.isArray(d.links.items);
  const firstIsExternalCode = d.links.items[0]?.kind === 'code' && d.links.items[0]?.scope === 'external';
  check('--links present and ranked (external code first)', ok && firstIsExternalCode, `total=${d.links?.total}`);
}

// --- claim: a JSON endpoint is content, stays on http, does not open a browser
{
  const t0 = Date.now();
  const r = await af(['get', 'https://api.ossinsight.io/v1/collections/', '--json', '--full']);
  const d = JSON.parse(r.stdout);
  const ok = d.ok && d.provenance.extractor === 'json_passthrough' && d.provenance.stage_used === 'http';
  check('JSON endpoint is terminal content on the http stage', ok, `${Date.now() - t0}ms extractor=${d.provenance?.extractor}`);
}

// --- claim: provenance.proxy reports what HAPPENED
{
  const r = await af(['get', 'https://example.com/', '--json']);
  const p = JSON.parse(r.stdout).provenance.proxy;
  const ok = ['explicit', 'local_kernel', 'direct'].includes(p.mode) && typeof p.detail === 'string' && typeof p.pool_size === 'number';
  check('provenance.proxy states the outcome, not the config', ok, `${p.mode}: ${p.detail}`);
}

// --- claim: --source accepts a bare hostname with no registration
{
  const r = await af(['search', 'async runtime', '--source', 'news.ycombinator.com', '--json', '--limit', '3']);
  const d = JSON.parse(r.stdout);
  const ok = d.ok && d.merged.length > 0 && d.merged.every((m) => m.url.includes('ycombinator'));
  check('--source <bare hostname> works unregistered', ok, `${d.merged?.length ?? 0} results`);
}

// --- claim: a mistyped label still fails loudly
{
  const r = await af(['search', 'x', '--source', '@meitaun', '--json']);
  const d = JSON.parse(r.stdout);
  check('a mistyped @label is still an error', r.code === 3 && d.code === 'CONFIG_ERROR', `exit=${r.code}`);
}

// --- claim: search results put page strings under `untrusted`
{
  const r = await af(['search', 'rust async', '--json', '--limit', '3']);
  const d = JSON.parse(r.stdout);
  const ok = d.merged.length > 0 && d.merged.every((m) => m.untrusted && typeof m.untrusted.title === 'string');
  check('search titles are nested under untrusted', ok, `${d.merged?.length ?? 0} rows`);
}

// --- claim: doctor reports key/status/detail/required_for/remediation
{
  const r = await af(['doctor', '--json']);
  const d = JSON.parse(r.stdout);
  const ok = d.checks.every((c) => 'key' in c && 'status' in c && 'detail' in c && 'required_for' in c && 'remediation' in c);
  check('doctor check shape is as documented', ok, `${d.checks.length} checks`);
}

// --- claim: adaptor add validates BEFORE writing, and rejects a bad id
{
  const bad = JSON.stringify({ schemaVersion: 1, id: 'Bad Id!', label: '@bad', hosts: ['x.test'] });
  const r = await new Promise((resolve) => {
    const p = execFile('node', ['dist/cli.js', 'adaptor', 'add', '--json'], (e, stdout) =>
      resolve({ code: e?.code ?? 0, stdout: stdout ?? e?.stdout ?? '' }),
    );
    p.stdin.end(bad);
  });
  const d = JSON.parse(r.stdout);
  check('adaptor add rejects an invalid id without writing', r.code === 3 && d.code === 'CONFIG_ERROR', d.message);
}

// --- claim: adaptor ls --json exposes full channel definitions (the working example)
{
  const r = await af(['adaptor', 'ls', '--json']);
  const d = JSON.parse(r.stdout);
  const oss = d.adaptors.find((a) => a.label === '@ossinsight');
  const ok = oss && oss.channels[0].definition && oss.channels[0].definition.itemsPath === 'data.rows';
  check('adaptor ls --json carries channel definitions', Boolean(ok), `adaptor_dir=${d.adaptor_dir}`);
}

console.log(`\n${results.filter((r) => r.ok).length}/${results.length} claims verified`);
process.exitCode = results.every((r) => r.ok) ? 0 : 1;
