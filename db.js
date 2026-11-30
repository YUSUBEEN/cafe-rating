// 아이폰 안(IndexedDB)에 저장하는 아주 작은 저장소.
// cafes: { id(카카오 장소ID), name, address, lat, lng, url, phone, category, createdAt }
// menus: { id, cafeId, name, createdAt }
// logs : { id, menuId, cafeId, rating(0.5~5), memo, date('YYYY-MM-DD'), createdAt }
const DB = (() => {
  const NAME = 'cafe-rating';
  const STORES = ['cafes', 'menus', 'logs'];
  let dbp = null;

  function open() {
    if (dbp) return dbp;
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open(NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        db.createObjectStore('cafes', { keyPath: 'id' });
        db.createObjectStore('menus', { keyPath: 'id' }).createIndex('cafeId', 'cafeId');
        const logs = db.createObjectStore('logs', { keyPath: 'id' });
        logs.createIndex('menuId', 'menuId');
        logs.createIndex('cafeId', 'cafeId');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbp;
  }

  const done = t => new Promise((resolve, reject) => {
    t.oncomplete = () => resolve();
    t.onerror = t.onabort = () => reject(t.error);
  });

  async function getAll(store) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const req = db.transaction(store).objectStore(store).getAll();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function put(store, obj) {
    const t = (await open()).transaction(store, 'readwrite');
    t.objectStore(store).put(obj);
    return done(t);
  }

  // ops: [{ store, del: key } | { store, put: obj }] 를 한 번에 처리
  async function batch(ops) {
    const names = [...new Set(ops.map(o => o.store))];
    if (!names.length) return;
    const t = (await open()).transaction(names, 'readwrite');
    for (const o of ops) {
      const s = t.objectStore(o.store);
      if ('del' in o) s.delete(o.del); else s.put(o.put);
    }
    return done(t);
  }

  async function replaceAll(dump) {
    const t = (await open()).transaction(STORES, 'readwrite');
    for (const n of STORES) {
      const s = t.objectStore(n);
      s.clear();
      (dump[n] || []).forEach(o => s.put(o));
    }
    return done(t);
  }

  return { STORES, getAll, put, batch, replaceAll };
})();
