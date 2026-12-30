// Durable local storage in IndexedDB. Every media chunk, event and image is
// written as soon as it exists, so an interrupted recording can be recovered.
//
// sessions: manifest records (keyPath id), plus review edits and transcript
// events:   {seq, session, type, t, ...}
// chunks:   {seq, session, kind: "video"|"audio", n, t, blob}
// files:    {session, path, blob}  (screenshots, keyframes)

const DB_NAME = "auditor";
const DB_VERSION = 1;
let dbPromise = null;

export function openDb(idb = globalThis.indexedDB) {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = idb.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore("sessions", { keyPath: "id" });
      db.createObjectStore("events", { keyPath: "seq", autoIncrement: true }).createIndex("session", "session");
      db.createObjectStore("chunks", { keyPath: "seq", autoIncrement: true }).createIndex("session", "session");
      db.createObjectStore("files", { keyPath: ["session", "path"] }).createIndex("session", "session");
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => { db.close(); dbPromise = null; };
      resolve(db);
    };
    req.onerror = () => { dbPromise = null; reject(req.error); };
  });
  return dbPromise;
}

function done(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error("transaction aborted"));
  });
}

function reqP(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function write(store, fn) {
  const db = await openDb();
  const tx = db.transaction(store, "readwrite", { durability: "strict" });
  const res = fn(tx.objectStore(store));
  await done(tx);
  return res;
}

async function read(store, fn) {
  const db = await openDb();
  const tx = db.transaction(store, "readonly");
  return reqP(fn(tx.objectStore(store)));
}

export const putSession = (s) => write("sessions", (st) => st.put(s));
export const getSession = (id) => read("sessions", (st) => st.get(id));
export async function listSessions() {
  const all = await read("sessions", (st) => st.getAll());
  return all.sort((a, b) => String(b.created_utc).localeCompare(String(a.created_utc)));
}

// Read-modify-write in one transaction so concurrent updates do not clobber.
export async function updateSession(id, fn) {
  const db = await openDb();
  const tx = db.transaction("sessions", "readwrite", { durability: "strict" });
  const st = tx.objectStore("sessions");
  let result;
  const cur = await reqP(st.get(id));
  if (cur) {
    result = fn(cur) || cur;
    st.put(result);
  }
  await done(tx);
  return result;
}

export const addEvent = (session, event) => write("events", (st) => st.add({ ...event, session }));
export async function getEvents(session) {
  const rows = await read("events", (st) => st.index("session").getAll(session));
  rows.sort((a, b) => a.seq - b.seq);
  return rows.map(({ seq, session: _s, ...e }) => e);
}

export const addChunk = (session, kind, n, t, blob) =>
  write("chunks", (st) => st.add({ session, kind, n, t, blob }));
export async function getChunks(session, kind) {
  const rows = await read("chunks", (st) => st.index("session").getAll(session));
  return rows.filter((r) => r.kind === kind).sort((a, b) => a.n - b.n || a.seq - b.seq);
}

export const putFile = (session, path, blob) => write("files", (st) => st.put({ session, path, blob }));
export async function getFile(session, path) {
  const row = await read("files", (st) => st.get([session, path]));
  return row ? row.blob : null;
}
export async function listFiles(session) {
  return read("files", (st) => st.index("session").getAllKeys(session)).then((keys) => keys.map((k) => k[1]));
}

export async function deleteSession(id) {
  const db = await openDb();
  const tx = db.transaction(["sessions", "events", "chunks", "files"], "readwrite");
  tx.objectStore("sessions").delete(id);
  for (const name of ["events", "chunks", "files"]) {
    const idx = tx.objectStore(name).index("session");
    const keys = await reqP(idx.getAllKeys(id));
    for (const k of keys) tx.objectStore(name).delete(k);
  }
  await done(tx);
}

// Turn an interrupted session (recorder gone while recording/paused) into a
// reviewable one. Chunks and events already on disk are kept as they are.
export async function recoverSession(id) {
  const [events, video, audio] = await Promise.all([getEvents(id), getChunks(id, "video"), getChunks(id, "audio")]);
  const lastT = Math.max(0, ...events.map((e) => Number(e.t) || 0), ...video.map((c) => c.t || 0), ...audio.map((c) => c.t || 0));
  return updateSession(id, (s) => {
    s.recovered = { previous_state: s.state, video_chunks: video.length, audio_chunks: audio.length,
                    events: events.length, at_utc: new Date().toISOString() };
    s.duration = Math.round(Math.max(Number(s.duration) || 0, lastT) * 1000) / 1000;
    s.state = "recovered";
    (s.errors ||= []).push({ kind: "recovered", message: "Recording was interrupted; saved data was recovered.", t: s.duration });
    return s;
  });
}
