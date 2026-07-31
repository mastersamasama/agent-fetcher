// Which library actually recovers TEXT **and** IMAGES from office documents?
// The registry listing cannot answer this; only running them on a real file can.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const dir = join(process.env['TEMP'] ?? '/tmp', 'samples');

async function tryMammoth(file) {
  const mammoth = await import('mammoth');
  const buf = await readFile(file);
  let images = 0;
  const r = await mammoth.convertToHtml(
    { buffer: buf },
    {
      // The whole question: does it hand us the image bytes?
      convertImage: mammoth.images.imgElement(async (image) => {
        images += 1;
        const b64 = await image.read('base64');
        return { src: `data:${image.contentType};base64,${b64.slice(0, 24)}...`, alt: image.altText ?? '' };
      }),
    },
  );
  const text = r.value.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  return { text: text.length, images, imgTags: (r.value.match(/<img/g) || []).length, warnings: r.messages.length };
}

async function tryOfficeparser(file) {
  const op = await import('officeparser');
  const text = await op.parseOfficeAsync(file);
  return { text: String(text).replace(/\s+/g, ' ').trim().length, images: 0, imgTags: 0, warnings: 0 };
}

const files = process.argv.slice(2);
for (const f of files) {
  console.log(`\n### ${f.split(/[\\/]/).pop()}`);
  for (const [name, fn] of [
    ['mammoth', tryMammoth],
    ['officeparser', tryOfficeparser],
  ]) {
    try {
      const r = await fn(join(dir, f));
      console.log(
        `  ${name.padEnd(14)} text=${String(r.text).padStart(7)}  images=${String(r.images).padStart(3)}  <img>=${String(r.imgTags).padStart(3)}  warnings=${r.warnings}`,
      );
    } catch (e) {
      console.log(`  ${name.padEnd(14)} ERROR ${String(e).slice(0, 100)}`);
    }
  }
}
