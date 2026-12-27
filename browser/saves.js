// Game files, not emulator snapshots. The runtime's root/app stores stay in RAM.
const format = 'robin-hood-dotc-saves';
const filename = /^(Game\d{2}|Input)\.sav$/i;
const limit = 4 * 1024 * 1024;

export function validateSave(value) {
  if (value?.format !== format || value.version !== 1 || !Array.isArray(value.files)
      || value.files.length > 101) throw Error('Not a Robin Hood save export (version 1)');
  const names = new Set();
  let size = 0;
  for (const file of value.files) {
    if (!file || typeof file.name !== 'string' || !filename.test(file.name)
        || names.has(file.name.toLowerCase()) || typeof file.data !== 'string')
      throw Error('Invalid or duplicate save filename/data');
    size += file.data.length;
    if (size > limit) throw Error('Save export is too large');
    if (file.data.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(file.data))
      throw Error('Invalid base64 save data');
    names.add(file.name.toLowerCase());
  }
  return value;
}

export function installSaves(win, { temporary = false, status = () => {}, standalone } = {}) {
  let db, release, timer, previous, closed = false;
  const originalStart = win.start;
  const app = new URL(win.location.href).searchParams.get('app');
  const directory = standalone ? '/game/GAMESAVE' : `/root/app/${app}.zip/home/username/.wine/drive_c/files/GAMESAVE`;
  const fs = () => standalone?.FS ?? win.eval('FS');
  const exists = path => fs().analyzePath(path).exists;
  function snapshot() {
    const F = fs();
    const files = exists(directory) ? F.readdir(directory).filter(n => filename.test(n)).sort().map(name => {
      const bytes = F.readFile(`${directory}/${name}`);
      let binary = '';
      for (const byte of bytes) binary += String.fromCharCode(byte);
      return { name, data: btoa(binary) };
    }) : [];
    return { format, version: 1, files };
  }
  function apply(value) {
    const F = fs();
    F.mkdirTree(directory);
    for (const name of F.readdir(directory).filter(n => filename.test(n))) F.unlink(`${directory}/${name}`);
    for (const file of value.files) {
      F.writeFile(`${directory}/${file.name}`, Uint8Array.from(atob(file.data), c => c.charCodeAt(0)));
    }
  }
  function transaction(mode, action) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction('saves', mode);
      const request = action(tx.objectStore('saves'));
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = tx.onabort = () => reject(tx.error || Error('Save storage transaction failed'));
    });
  }
  function describe(value) {
    const slots = value.files.filter(f => /^Game/i.test(f.name)).length;
    status(temporary ? `Temporary saves: ${slots} slot(s). Nothing is written to browser storage.`
      : `Browser saves stored: ${slots} slot(s). Use the game's Save Game first; export for a backup.`, value);
  }
  let queue = Promise.resolve();
  function flush() {
    queue = queue.catch(() => {}).then(async () => {
      await ready;
      if (closed) return;
      const F = fs();
      // Do not capture a game file while the guest still has it open for writing.
      if (F.streams.some(s => s?.path?.startsWith(directory + '/') && (s.flags & 3) !== 0))
        throw Error('The game is still writing a save; try again shortly');
      const value = snapshot(), serialized = JSON.stringify(value);
      if (serialized !== previous) {
        if (!temporary) await transaction('readwrite', store => store.put(value, 'campaign'));
        previous = serialized;
        describe(value);
      }
      return value;
    });
    return queue;
  }
  const ready = (async () => {
    if (!temporary) {
      if (!navigator.locks) throw Error('This browser needs Web Locks for safe save storage');
      await new Promise((resolve, reject) => {
        navigator.locks.request('robin-hood-dotc-saves', { ifAvailable: true }, async lock => {
          if (!lock) { reject(Error('Another game tab owns browser saves. Close it, then reload this tab.')); return; }
          await new Promise(done => { release = done; resolve(); });
        }).catch(reject);
      });
      db = await new Promise((resolve, reject) => {
        const request = indexedDB.open(format, 1);
        request.onupgradeneeded = () => request.result.createObjectStore('saves');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    }
    // Archive/root setup must finish before creating overrides for the guest.
    while (!closed && (win.document.querySelector('#startbtn')?.disabled
        || win.document.querySelector('#startbtn')?.style.display === 'none'))
      await new Promise(resolve => win.setTimeout(resolve, 100));
    if (closed) return;
    const value = temporary ? snapshot() : await transaction('readonly', store => store.get('campaign'));
    // Establish one native spelling before Wine's case-insensitive path lookup
    // handles either GAMESAVE/GameNN.sav or GameSave/Input.sav.
    apply(validateSave(value || snapshot()));
    previous = JSON.stringify(snapshot());
    describe(snapshot());
    timer = win.setInterval(() => flush().catch(error => status(`Saves not stored: ${error.message}`)), 1000);
  })();
  ready.catch(error => { status(`Saves unavailable: ${error.message}`); release?.(); });
  win.start = async () => { await ready; if (!closed) return originalStart(); };
  const close = () => { closed = true; win.clearInterval(timer); db?.close(); release?.(); };
  const warnPending = event => {
    if (!temporary && !closed && previous !== undefined && JSON.stringify(snapshot()) !== previous) {
      event.preventDefault();
      event.returnValue = '';
    }
  };
  win.addEventListener('beforeunload', warnPending);
  win.addEventListener('pagehide', close, { once: true });
  return {
    ready, temporary, flush, close,
    export: async () => { const value = await flush(); if (!value) throw Error('Emulator closed'); return value; },
    import: async value => {
      validateSave(value); // Reject the entire input before changing anything.
      await ready;
      if (closed || (standalone ? standalone.running : win.eval('isRunning'))) throw Error('Restart the game and import before pressing Start');
      apply(value);
      await flush();
    }
  };
}
