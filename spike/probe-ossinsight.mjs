import { transportFetch } from '../dist/transport/client.js';
const get = async (u) => {
  const r = await transportFetch({ url: u, timeout: 20000, includeRawHtml: true });
  let j = null;
  try { j = JSON.parse(r.rawHtml ?? ''); } catch { /* not json */ }
  return { status: r.statusCode, len: (r.rawHtml ?? '').length, j, head: (r.rawHtml ?? '').slice(0, 150).replace(/\s+/g, ' ') };
};
for (const u of [
  'https://api.ossinsight.io/v1/collections/10057/',
  'https://api.ossinsight.io/v1/collections/10057/repos/',
  'https://api.ossinsight.io/v1/collections/10057/ranking_by_stars/',
  'https://api.ossinsight.io/q/collection-stars-ranking?collectionId=10057',
  'https://api.ossinsight.io/q/collection-repo-list?collectionId=10057',
  'https://api.ossinsight.io/q/collection-stars-month-rank?collectionId=10057',
]) {
  const r = await get(u);
  console.log(String(r.status).padStart(3), String(r.len).padStart(6), u);
  if (r.j?.data?.rows?.length) {
    console.log('     rows:', r.j.data.rows.length, '| cols:', (r.j.data.columns ?? []).map((c) => c.col).join(','));
    console.log('     sample:', JSON.stringify(r.j.data.rows[0]).slice(0, 220));
  } else if (r.head) console.log('     ', r.head);
}
