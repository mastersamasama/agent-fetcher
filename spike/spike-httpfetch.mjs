const target = 'https://api.ipify.org?format=json';
const proxy = process.argv[2] || null;
const { httpFetch, closeAllSessions } = await import('@teng-lin/agent-fetch');
const r = await httpFetch(target, { timeout: 20000, includeRawHtml: true, ...(proxy ? { proxy } : {}) });
console.log(JSON.stringify({ via: proxy ?? 'direct', success: r.success, status: r.statusCode ?? null, error: r.error ?? null, body: String(r.rawHtml ?? '').slice(0, 40) }));
try { await closeAllSessions(); } catch {}
process.exit(0);
