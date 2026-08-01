const target = 'https://api.ipify.org?format=json';
const proxy = process.argv[2] || null;
try {
  const httpcloak = (await import('httpcloak')).default;
  const { resolvePreset } = await import('@teng-lin/agent-fetch');
  const s = new httpcloak.Session({ preset: resolvePreset(target), ...(proxy ? { proxy } : {}), timeout: 20 });
  const r = await s.get(target);
  console.log(JSON.stringify({ via: proxy ?? 'direct', ok: true, status: r.statusCode ?? '?', body: String(r.text ?? r.body ?? '').slice(0, 60) }));
  try { s.close(); } catch {}
} catch (e) {
  console.log(JSON.stringify({ via: proxy ?? 'direct', ok: false, error: String(e).slice(0, 200) }));
}
process.exit(0);
