import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
test('main URL contains the application; old app URL preserves auth query and hash', () => {
  const html = read('index.html');
  assert.match(html, /id="casesInput"/);
  assert.match(html, /src="script.js\?v=1.19"/);
  assert.doesNotMatch(html, /landing\.(js|css)|id="root"/);
  assert.match(read('app.html'), /location.replace\('\.\/' \+ location.search \+ location.hash\)/);
  const manifest = JSON.parse(read('manifest.webmanifest'));
  assert.equal(manifest.start_url, './');
  assert.equal(manifest.id, './app.html', 'installed PWA identity must survive entry-point change');
  assert.doesNotMatch(read('sw.js'), /landing\./);
});
test('production build contains the single PWA, privacy and install resources', () => {
  execFileSync('npm', ['run', 'build'], { stdio: 'pipe' });
  for (const file of ['index.html','app.html','script.js','style.css','sw.js','manifest.webmanifest','privacy.html','icon-192.png','icon-512.png','.nojekyll','fonts/manrope-cyrillic-wght-normal.woff2']) {
    assert.ok(existsSync(new URL('../dist/' + file, import.meta.url)), file);
  }
  assert.equal(read('dist/index.html'), read('index.html'));
  assert.equal(existsSync(new URL('../dist/landing.js', import.meta.url)), false);
});

test('install icons have dedicated sizes, purposes and offline cache entries', () => {
  const icons = JSON.parse(read('manifest.webmanifest')).icons;
  const apple = read('index.html').match(/rel="apple-touch-icon" sizes="180x180" href="([^"]+)"/);
  assert.ok(apple);
  assert.deepEqual(icons.map(i=>[i.sizes,i.purpose]), [
    ['192x192','any'], ['512x512','any'], ['512x512','maskable']
  ]);
  assert.equal(new Set(icons.map(i=>i.src)).size,3);
  for (const {src,sizes} of [...icons,{src:'./'+apple[1],sizes:'180x180'}]) {
    const png = readFileSync(new URL('../dist/'+src,import.meta.url));
    assert.equal(png.toString('hex',0,8),'89504e470d0a1a0a');
    assert.equal(png.readUInt32BE(16)+'x'+png.readUInt32BE(20),sizes);
    assert.ok(read('dist/sw.js').includes('"'+src+'"'));
  }
});
