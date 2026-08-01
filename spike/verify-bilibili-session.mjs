// Everything that was blocked on a bilibili account, checked in one pass.
// Run: node spike/verify-bilibili-session.mjs <session-id>
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(execFile);

const session = process.argv[2];
if (!session) {
  console.log('usage: node spike/verify-bilibili-session.mjs <session-id>');
  process.exit(2);
}

async function af(args) {
  try {
    const { stdout } = await run('node', ['dist/cli.js', ...args], { maxBuffer: 64 * 1024 * 1024 });
    return { code: 0, stdout };
  } catch (e) {
    return { code: e.code ?? -1, stdout: e.stdout ?? '' };
  }
}

const jsonFromFence = (md) => {
  const m = /```json\n([\s\S]*?)\n```/.exec(md);
  if (m) return JSON.parse(m[1]);
  // A structured passthrough may render without a fence when it is short.
  const i = md.indexOf('{');
  return i >= 0 ? JSON.parse(md.slice(i, md.lastIndexOf('}') + 1)) : null;
};

console.log('=== 1. is the session logged in? ===');
{
  const r = await af(['get', 'https://api.bilibili.com/x/web-interface/nav', '--json', '--full', '--session', session, '--cache', 'off', '--ignore-robots']);
  const d = JSON.parse(r.stdout);
  const j = jsonFromFence(d.content_md.replace(/\\_/g, '_').replace(/\\\\/g, '\\'));
  console.log('  isLogin :', j?.data?.isLogin);
  console.log('  uname   :', j?.data?.uname ?? '(none)');
  console.log('  mid     :', j?.data?.mid ?? '?');
  if (!j?.data?.isLogin) {
    console.log('\n  STOP: the session is anonymous; the checks below would all fail for that reason.');
    process.exit(1);
  }
}

console.log('\n=== 2. does the player API now expose subtitles? ===');
let cid = null;
const BV = 'BV1NQaJzwEkP'; // the video from the screenshot, whose player shows 登入可享
{
  const r = await af(['get', `https://api.bilibili.com/x/web-interface/view?bvid=${BV}`, '--json', '--full', '--session', session, '--cache', 'off', '--ignore-robots']);
  const j = jsonFromFence(JSON.parse(r.stdout).content_md.replace(/\\_/g, '_'));
  cid = j?.data?.cid;
  console.log('  title   :', (j?.data?.title ?? '').slice(0, 44));
  console.log('  cid     :', cid);
}
if (cid) {
  const r = await af(['get', `https://api.bilibili.com/x/player/v2?bvid=${BV}&cid=${cid}`, '--json', '--full', '--session', session, '--cache', 'off', '--ignore-robots']);
  const j = jsonFromFence(JSON.parse(r.stdout).content_md.replace(/\\_/g, '_'));
  const subs = j?.data?.subtitle?.subtitles ?? [];
  console.log('  tracks  :', subs.length, subs.map((s) => s.lan).join(', '));
  console.log('  need_login_subtitle:', j?.data?.need_login_subtitle);
}

console.log('\n=== 3. does the search channel clear risk control? ===');
{
  const r = await af(['adaptor', 'test', '@bilibili', '推荐系统']);
  console.log(r.stdout.split('\n').slice(0, 4).map((l) => '  ' + l).join('\n'));
}

console.log('\n=== 4. does af get produce a real transcript? ===');
{
  const r = await af(['get', `https://www.bilibili.com/video/${BV}`, '--json', '--full', '--session', session, '--proxy', 'http://127.0.0.1:7897', '--ignore-robots']);
  try {
    const d = JSON.parse(r.stdout);
    if (!d.ok) {
      console.log('  FAIL', d.code, '|', d.message);
    } else {
      const md = d.content_md;
      const heads = [...md.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
      console.log('  title    :', d.page_derived.title);
      console.log('  sections :', heads.join(' | '));
      const t = md.indexOf('## Transcript');
      if (t >= 0) console.log('  transcript:', md.slice(t, t + 200).replace(/\n+/g, ' '));
    }
  } catch {
    console.log('  (unparseable output)');
  }
}
