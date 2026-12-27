const root = './runtime/Standalone/assets/';
// Cache storage is optional (private browsing, storage limits, plain HTTP).
const storage = globalThis.caches?.open('robin-packs').catch(() => null);
const packUrl = (id, hash) => `${root}${id}.pack?v=${hash}`;
export const cached = async url => (await storage)?.match(url).catch(() => null);

let activePacks = 0, background;

export async function waitForPacks() {
  while (activePacks) await new Promise(resolve => setTimeout(resolve, 100));
}

// Download one file at a time. A scene change can interrupt even a large movie.
async function fillCache(urls, signal, progress, busy) {
  const cache = await storage;
  if (!cache) throw Error('Browser storage is unavailable.');
  const stored = new Set((await cache.keys()).map(request => request.url));
  const missing = urls.filter(url => !stored.has(new URL(url, document.baseURI).href));
  let done = urls.length - missing.length;
  progress(done, urls.length);
  for (const url of missing) {
    while (!signal.aborted) {
      if (activePacks || busy()) {
        await new Promise(resolve => setTimeout(resolve, 300));
        continue;
      }
      if (await cache.match(url)) break;
      if (activePacks || signal.aborted) continue;
      background = new AbortController();
      try {
        const response = await fetch(url, {priority:'low', redirect:'error',
          signal:AbortSignal.any([signal, background.signal])});
        if (response.status !== 200 || response.headers.get('Content-Type')?.includes('text/html'))
          throw Error('Download interrupted.');
        await cache.put(url, response);
        break;
      } catch (error) {
        if (!background.signal.aborted) throw error;
      } finally {
        background = null;
      }
    }
    signal.throwIfAborted();
    progress(++done, urls.length);
  }
}

async function unpack(id, hash, priority='high') {
  const url = packUrl(id, hash);
  const cache = await storage;
  const hit = await cache?.match(url).catch(() => null);
  if (!hit) {
    activePacks++;
    background?.abort();
  }
  try {
    const response = hit || await fetch(url, {priority});
    if (!response.ok) throw Error(`Cannot load ${id}: ${response.status}`);
    const copy = !hit && cache && response.clone();
    const stream = response.body.pipeThrough(new DecompressionStream('gzip'));
    const data = new Uint8Array(await new Response(stream).arrayBuffer());
    if (copy) cache.put(url, copy).catch(() => {});
    return data;
  } finally {
    if (!hit) activePacks--;
  }
}

export async function loadStartup(options, progress) {
  const response = await fetch(root + 'startup.json', {cache:'no-cache'});
  if (!response.ok) throw Error(`Cannot load startup manifest: ${response.status}`);
  const packs = await response.json();
  const size = packs.index[1] + packs['game.wasm'][1] + packs['image.bin'][1] + (packs.menu?.[1] || 0);
  let done = 0;
  async function read(id) {
    const [hash, bytes] = packs[id];
    const data = await unpack(id, hash);
    done += bytes;
    progress(done / size);
    return data;
  }
  // Keep Emscripten's imports paired with the binary across local rebuilds.
  const game = import(`../runtime/Standalone/game.js?v=${packs['game.wasm'][0]}`);
  const [m, image, index, menu] = await Promise.all([
    Promise.all([game, read('game.wasm')])
      .then(([{default:createGame}, wasmBinary]) => createGame({...options, wasmBinary})),
    read('image.bin'), read('index'),
    packs.menu && read('menu').catch(() => null)
  ]);
  m.HEAPU8.set(image, 0x400000);
  const files = JSON.parse(new TextDecoder().decode(index));
  m.movieUrl = name => {
    const hash = packs.movies?.[name]?.[0];
    return `./runtime/Standalone/movies/${name}.mp4` + (hash ? `?v=${hash}` : '');
  };
  m.downloadGame = async (textures, signal, progress) => {
    const urls = ['game.wasm','image.bin','index','menu'].map(id => packUrl(id, packs[id][0]));
    const grouped = new Set(packs.members);
    for (const [scene, [hash, , ids]] of Object.entries(packs.voices || {})) {
      urls.push(packUrl('voices-' + scene, hash));
      ids.forEach(id => grouped.add(id));
    }
    files.forEach(([, , hash], id) => {
      if (!grouped.has(id)) urls.push(packUrl(id, hash));
    });
    urls.push(...textures, ...Object.keys(packs.movies || {}).map(m.movieUrl));
    await fillCache(urls, signal, progress, () => m.robinMoviePlaying);
  };
  const prefetched = new Map();
  if (menu) {
    let offset = 0;
    for (const id of packs.members) {
      const end = offset + files[id][1];
      prefetched.set(id, menu.subarray(offset, end));
      offset = end;
    }
    if (offset !== menu.length) prefetched.clear();
  }

  // Empty entries preserve directory enumeration and guest case resolution.
  // Only the first open needs to suspend WASM; thereafter MEMFS owns the data.
  const pending = new Map();
  files.forEach(([name, size, hash], id) => {
    const data = prefetched.get(id);
    const path = `/game/${name}`;
    m.FS.mkdirTree(path.slice(0, path.lastIndexOf('/')));
    m.FS.writeFile(path, data || new Uint8Array(), {canOwn:true});
    if (!data) pending.set(path.toLowerCase(), {path, size, id, hash});
  });

  m.pendingAssetSize = path => pending.get(path.toLowerCase())?.size ?? -1;
  const scenes = new Set();
  function voices(scene) {
    const group = packs.voices?.[scene];
    if (!group || scenes.has(scene)) return;
    scenes.add(scene);
    const [hash, , ids] = group;
    const data = unpack('voices-' + scene, hash, 'auto').catch(() => null);
    let offset = 0;
    for (const id of ids) {
      const [path, size] = files[id];
      const entry = pending.get('/game/' + path.toLowerCase());
      const start = offset;
      offset += size;
      if (entry && !entry.request) entry.request = data.then(bytes =>
        bytes?.length === offset ? bytes.subarray(start, start + size) : null);
    }
  }
  // Predictions share requests with actual opens, but never block them.
  function predict(paths) {
    const queue = paths.split(/\s+/);
    async function worker() {
      while (queue.length) {
        const entry = pending.get('/game/' + queue.shift());
        if (!entry || entry.request) continue;
        // Only a guest open writes MEMFS. A failed prediction is retryable.
        entry.request = unpack(entry.id, entry.hash, 'auto').catch(() => null);
        await entry.request;
      }
    }
    for (let i = 0; i < 3; i++) worker();
  }
  // Overlap the menu and its music with the Play prompt and intro logos.
  predict('m_mea.bin sounds/mme/__music/muth01a.wav s_mea.bin i_mea_en.hdx');
  m.loadAsset = async (path, audio) => {
    const name = path.toLowerCase();
    const entry = pending.get(name);
    if (!entry) return;
    // Loading cards precede scene selection. Fetch only shared files until
    // the game chooses a specific map, battlefield, castle or music track.
    if (/^\/game\/loading\/l_mg\d+\.bin$/.test(name)) {
      predict(`loading/l_mga_en.hdx sounds/i_mga.snd metagame/i_mga_t.bin
        metagame/s_mga.bin metagame/i_mga.bin metagame/i_mga_s.bin metagame/i_mga_en.hdx`);
    } else if (name === '/game/ofb/l_ofa.bin') {
      predict('loading/l_ofa_en.hdx sounds/m_ofa.snd ofb/i_ofb.bin ofb/s_ofa.bin ofb/ofhud_en.hdx');
    } else if (/^\/game\/loading\/l_si\d+\.bin$/.test(name)) {
      predict('loading/l_sia_en.hdx siege/s_sia.bin sounds/m_sia.snd siege/i_sia.bin siege/sihud_en.hdx');
    } else if (name === '/game/fmvhud/m_cs01.bin') {
      predict(`fmvhud/s_cs01.bin fmvhud/cs01_en.hdx fmvhud/cs01_en.sdx
        loading/l_rd41.bin loading/l_rda_en.hdx archery/s_rda.bin sounds/m_rda.snd
        archery/i_rda.bin archery/m_rda.bin`);
    }
    if (name === '/game/archery/s_rda.bin') voices('mrd');
    if (name === '/game/siege/s_sia.bin') voices('msi');
    if (name === '/game/sword/s_swa.bin') voices('msw');
    if (entry.open) return entry.open;
    entry.open = (async () => {
      const data = await entry.request || await unpack(entry.id, entry.hash);
      if (data.length !== entry.size) throw Error(`Wrong size for ${entry.path}`);
      m.FS.writeFile(entry.path, data, {canOwn:true});
      pending.delete(name);
    })();
    const timer = !audio && setTimeout(() => m.loadingScene?.(true), 200);
    try {
      await entry.open;
    } finally {
      entry.open = null;
      if (!audio) {
        clearTimeout(timer);
        m.loadingScene?.(false);
      }
    }
    if (name === '/game/sounds/i_mga.snd') voices('img');
    if (name === '/game/archery/m_rda.bin') {
      predict('archery/i_rda_en.hdx sounds/mrd/__music/mmrd__00.wav');
    }
  };
  return m;
}
