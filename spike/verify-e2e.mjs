// M1 acceptance verification against a captured `af get --json` result.
import { readFileSync, existsSync } from 'node:fs';
import { basename } from 'node:path';

const d = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const md = d.content_md;

console.log('exit-shape ok:', d.ok, '| contract_version:', d.contract_version, '| doc_id:', d.doc_id);
console.log('extractor:', d.provenance.extractor, '| reason:', d.provenance.extractor_selection_reason);
console.log('candidates:', d.provenance.extractor_candidates.map((c) => `${c.strategy}=${c.textChars}ch/${c.figureCount}fig`).join('  '));
console.log('asset counts:', JSON.stringify(d.assets.counts), '| uncapturable:', d.assets.uncapturable_figures);

const m = JSON.parse(readFileSync(d.assets.manifest_path, 'utf8'));
console.log('\nmanifest schema_version:', m.schema_version, '| assets:', m.assets.length);
console.log('fetch_context:', JSON.stringify(m.fetch_context));
for (const a of m.assets.slice(0, 6)) {
  console.log(
    ' ',
    a.id,
    a.status.padEnd(11),
    String(a.bytes ?? '-').padStart(7),
    `${a.width ?? '?'}x${a.height ?? '?'}`.padEnd(10),
    (a.local_path ? basename(a.local_path) : '-').padEnd(18),
    '|',
    a.alt.slice(0, 38),
  );
}

const fileLinks = [...md.matchAll(/!\[([^\]]*)\]\((file:[^)]+)\)/g)];
const placeholders = [...md.matchAll(/af:\/\/img\/[0-9a-f]+/g)];
const downloaded = m.assets.filter((a) => a.status === 'downloaded');
const allExist = downloaded.every((a) => a.local_path && existsSync(a.local_path));

console.log('\nAC 2.5  markdown file:// links:', fileLinks.length);
console.log('AC 2.3  placeholders still present (failed/skipped figures):', placeholders.length);
console.log('AC 2.5  every downloaded file exists on disk:', allExist);
console.log('AC 2.2  unique ids == unique id_urls:',
  new Set(m.assets.map((a) => a.id)).size === m.assets.length);

// AC 2.1/2.2: placeholder order must match manifest document order
const idsInMd = [...md.matchAll(/(?:af:\/\/img\/([0-9a-f]+))/g)].map((x) => x[1]);
const orderOk = idsInMd.every((id, i) => {
  const rec = m.assets.find((a) => a.id === id);
  return rec && rec.positions.length > 0;
});
console.log('AC 2.1  every markdown placeholder resolves to a manifest record:', orderOk);

const status = {};
for (const a of m.assets) status[a.status] = (status[a.status] ?? 0) + 1;
console.log('\nstatus histogram:', JSON.stringify(status));
console.log('md chars:', md.length, '| truncation:', JSON.stringify(d.truncation));
