// Firebase(Firestore) 저장소. 예전 db.js(IndexedDB)와 같은 모양(getAll/put/batch/replaceAll)이라
// app.js는 저장 방식이 바뀐 걸 모르고 그대로 써요. 구글 로그인도 여기서 맡아요.
// 저장 위치: users/{로그인한 uid}/{cafes|menus|logs}/{id}
// 예전 IndexedDB 버전은 db.indexeddb.js 로 남겨뒀어요.
const DB = (() => {
  const SDK = 'https://www.gstatic.com/firebasejs/10.14.1';
  const STORES = ['cafes', 'menus', 'logs'];
  let fb = null;   // { auth, db, ...함수들 }
  let user = null;

  const col = store => fb.collection(fb.db, 'users', user.uid, store);
  const ref = (store, id) => fb.doc(fb.db, 'users', user.uid, store, String(id));

  // 앱 시작 때 한 번. 이미 로그인돼 있으면 user, 아니면 null 을 돌려줘요.
  async function start(config) {
    const [app, auth, fs] = await Promise.all([
      import(`${SDK}/firebase-app.js`),
      import(`${SDK}/firebase-auth.js`),
      import(`${SDK}/firebase-firestore.js`),
    ]);
    const a = app.initializeApp(config);
    // 오프라인에서도 읽고 쓸 수 있게 기기 안에 캐시해요
    const db = fs.initializeFirestore(a, {
      localCache: fs.persistentLocalCache({ tabManager: fs.persistentMultipleTabManager() }),
    });
    fb = { ...auth, ...fs, auth: auth.getAuth(a), db };
    try { await fb.getRedirectResult(fb.auth); } catch (e) { console.warn('redirect login', e); }
    await fb.auth.authStateReady();
    user = fb.auth.currentUser;
    return user;
  }

  async function signIn() {
    const provider = new fb.GoogleAuthProvider();
    try {
      user = (await fb.signInWithPopup(fb.auth, provider)).user;
    } catch (e) {
      // 팝업이 막히는 환경(일부 홈 화면 앱)에서는 페이지 이동 방식으로 다시 시도
      if (['auth/popup-blocked', 'auth/operation-not-supported-in-this-environment'].includes(e.code)) {
        await fb.signInWithRedirect(fb.auth, provider);
        return new Promise(() => {}); // 페이지가 이동해요
      }
      throw e;
    }
    return user;
  }

  async function signOut() {
    await fb.signOut(fb.auth);
    user = null;
  }

  const who = () => user && { uid: user.uid, name: user.displayName, email: user.email };

  async function getAll(store) {
    const snap = await fb.getDocs(col(store));
    return snap.docs.map(d => d.data());
  }

  // 오프라인이어도 멈추지 않게, 서버 확인을 기다리지 않고 기기 쪽 저장이 끝나면 돌아와요.
  // (인터넷이 돌아오면 알아서 올라가요)
  async function put(store, obj) {
    fb.setDoc(ref(store, obj.id), obj).catch(e => DB.onError?.(e));
  }

  // ops: [{ store, del: key } | { store, put: obj }]
  async function batch(ops) {
    for (let i = 0; i < ops.length; i += 400) {
      const b = fb.writeBatch(fb.db);
      for (const o of ops.slice(i, i + 400)) {
        if ('del' in o) b.delete(ref(o.store, o.del)); else b.set(ref(o.store, o.put.id), o.put);
      }
      b.commit().catch(e => DB.onError?.(e));
    }
  }

  // 백업 가져오기: 통째로 바꾸는 작업이라 인터넷이 연결돼 있어야 해요
  async function replaceAll(dump) {
    const ops = [];
    for (const n of STORES) {
      (await fb.getDocs(col(n))).docs.forEach(d => ops.push(b => b.delete(d.ref)));
      (dump[n] || []).forEach(o => ops.push(b => b.set(ref(n, o.id), o)));
    }
    for (let i = 0; i < ops.length; i += 400) {
      const b = fb.writeBatch(fb.db);
      ops.slice(i, i + 400).forEach(f => f(b));
      await b.commit();
    }
  }

  // 예전에 이 기기 안(IndexedDB)에 쌓아둔 기록이 있으면 꺼내줘요 (없으면 null)
  async function readLegacy() {
    const db = await new Promise(resolve => {
      const req = indexedDB.open('cafe-rating');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    });
    if (!db) return null;
    if (!STORES.every(n => db.objectStoreNames.contains(n))) {
      db.close();
      indexedDB.deleteDatabase('cafe-rating'); // 우리가 방금 만든 빈 껍데기
      return null;
    }
    const dump = {};
    for (const n of STORES) {
      dump[n] = await new Promise((resolve, reject) => {
        const r = db.transaction(n).objectStore(n).getAll();
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
    }
    db.close();
    return dump.logs.length || dump.cafes.length ? dump : null;
  }

  return { STORES, start, signIn, signOut, who, getAll, put, batch, replaceAll, readLegacy, onError: null };
})();
