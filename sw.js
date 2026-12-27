// 合い言葉つき公開版の、鍵を開ける係（service worker）。
// app/・data/・tiles/ への読み込みを受け取り、暗号のまま置いてあるファイル（b/…）を取ってきて、開けてから画面に渡す。
// 端末には暗号のまま覚えておく。鍵は入口（index.html）で合い言葉から作り、端末の中（IndexedDB）にだけ置く。
const ROOT = new URL('./', self.location.href).href, FILES = 'sealed-files', STATE = 'sealed-state';
let now = null, loading = null, why = '';   // now：{ key, files, list }。why：開けられなかったわけのしるし（入口の画面に出す）

self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });

const rest = function (ms) { return new Promise(function (ok) { setTimeout(ok, ms); }); };
function getKey() { return readKey().catch(function () { return rest(300).then(readKey); }); }   // スマホでは、端末の中の読み取りがたまに失敗するので、1回だけやり直す
async function readKey() {
  const raw = await new Promise(function (ok, ng) {
    const r = indexedDB.open('sealed-map', 1);
    r.onupgradeneeded = function () { r.result.createObjectStore('keys'); };
    r.onerror = function () { ng(r.error); };
    r.onsuccess = function () { const q = r.result.transaction('keys', 'readonly').objectStore('keys').get('raw'); q.onsuccess = function () { r.result.close(); ok(q.result || null); }; q.onerror = function () { r.result.close(); ng(q.error); }; };
  });
  return raw ? crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']) : null;
}
async function unseal(key, buf, gz) {
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: buf.slice(0, 12) }, key, buf.slice(12));
  return gz ? new Response(new Blob([plain]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer() : plain;
}
const blobUrl = function (name) { return ROOT + 'b/' + name.slice(0, 2) + '/' + name; };
// 暗号のままのファイルを取ってくる。電波が一瞬途切れただけなら、1回だけやり直す（取りやめたときと、置いていないときは、やり直さない）
async function grab(url, signal) {
  for (let n = 0; ; n++) {
    let bad = 0;
    try {
      const r = await fetch(url, { cache: 'no-store', signal: signal });
      if (r.ok) { return await r.arrayBuffer(); }
      bad = r.status;
    } catch (err) { if (n || (signal && signal.aborted)) { throw err; } }
    if (n || (bad && bad < 500 && bad !== 429)) { throw new Error('status ' + bad); }
    await rest(600);
  }
}
const wait = function (ms) { return new Promise(function (ok, ng) { setTimeout(function () { ng(new Error('timeout')); }, ms); }); };

// ファイルの一覧。画面を開くとき（fresh）は新しい一覧があるか確かめ、つながらないときは覚えている一覧を使う
async function load(fresh) {
  const key = await getKey();
  if (!key) { why = 'S1'; return null; }
  const state = await caches.open(STATE), kept = await state.match(ROOT + 'lock.json');
  let lock = kept ? await kept.json() : null;
  if (fresh || !lock) {
    try {
      const r = await Promise.race([fetch(ROOT + 'lock.json', { cache: 'no-store' }), wait(lock ? 6000 : 30000)]);
      if (r.ok) {
        const text = await r.text(), next = JSON.parse(text);
        if (!lock || next.list !== lock.list) {
          const buf = await grab(blobUrl(next.list));
          let files;
          try { files = JSON.parse(new TextDecoder().decode(await unseal(key, buf, true))); } catch (e) { why = 'S2'; return null; }   // 合い言葉が変わった → 入口へ
          await state.put(ROOT + 'list', new Response(buf)); await state.put(ROOT + 'lock.json', new Response(text));
          now = { key: key, files: files, list: next.list };
          prune(files);
          return now;
        }
      }
    } catch (e) { if (!lock) { throw e; } }
  }
  if (now && now.list === lock.list) { return now; }
  const l = await state.match(ROOT + 'list');
  if (!l) { await state.delete(ROOT + 'lock.json'); return load(true); }
  now = { key: key, files: JSON.parse(new TextDecoder().decode(await unseal(key, await l.arrayBuffer(), true))), list: lock.list };
  return now;
}
function ready(fresh) {
  if (!fresh && now) { return Promise.resolve(now); }
  if (!loading) { loading = load(fresh).finally(function () { loading = null; }); }
  return loading;
}
// 入口の画面からの「開けられる？」に答える
const partsNow = new Map();   // 読んでいる途中の動画の区切り → 取りやめる係
self.addEventListener('message', function (e) {
  if (e.data && e.data.stop) { const one = partsNow.get(e.data.stop); if (one) { one.abort(); } return; }   // 先の時刻へ飛んだので、前の分の通信を止める（app.js の jump）
  if (e.data !== 'ready?' || !e.ports[0]) { return; }
  e.waitUntil(ready(true).then(function (s) { e.ports[0].postMessage({ ok: !!s, why: s ? '' : why }); }, function (err) { e.ports[0].postMessage({ ok: false, why: 'S3 ' + String(err && err.message || err).slice(0, 60) }); }));
});
async function prune(files) {   // 使わなくなった古いファイルを、この端末の覚え書きから片付ける
  const use = new Set(Object.keys(files).map(function (p) { return blobUrl(files[p][0]); })), c = await caches.open(FILES);
  for (const q of await c.keys()) { if (!use.has(q.url)) { await c.delete(q); } }
}

async function serve(path, isPage, e) {
  const s = await ready(isPage);
  if (!s) { return isPage ? Response.redirect(ROOT + '?back=' + (why || 'S0'), 302) : new Response('', { status: 403 }); }
  const f = s.files[path];
  if (!f) { return new Response('', { status: 404 }); }
  const url = blobUrl(f[0]);
  let c = null, hit = null;
  try { c = await caches.open(FILES); hit = await c.match(url); } catch (err) { /* 覚え書きを読めないときは、通信で取ってくる */ }
  let body = null;
  if (hit) { try { body = await unseal(s.key, await hit.arrayBuffer(), f[2]); } catch (err) { await c.delete(url).catch(function () { }); } }
  if (!body) {
    const one = new AbortController(), video = path.startsWith('data/video/');
    if (video) { partsNow.set(path, one); }
    let buf;
    try {
      buf = await grab(url, one.signal);
    } finally { if (partsNow.get(path) === one) { partsNow.delete(path); } }
    body = await unseal(s.key, buf, f[2]);
    // 覚え終わるまで、この係を眠らせない（途中で止まると、次に開いたときに読み直しになるため）
    if (c) { e.waitUntil(c.put(url, new Response(buf)).catch(function () { /* 端末の空きが無いときは、覚えずに使う */ })); }
  }
  return new Response(body, { headers: { 'Content-Type': f[1], 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' } });
}

self.addEventListener('fetch', function (e) {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || !(u.origin + u.pathname).startsWith(ROOT)) { return; }
  let path = decodeURIComponent((u.origin + u.pathname).slice(ROOT.length));
  if (!/^(app|data|tiles)\//.test(path)) { return; }
  if (path === 'app/') { path = 'app/index.html'; }
  e.respondWith(serve(path, e.request.mode === 'navigate', e).catch(function (err) {
    console.error('sealed', path, err);
    return e.request.mode === 'navigate' ? new Response('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><p style="font-family:sans-serif;padding:24px">うまく開けませんでした。電波の良い所で、<a href="' + ROOT + '">もう一度開いてください</a>。</p>', { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }) : new Response('', { status: 503 });
  }));
});
