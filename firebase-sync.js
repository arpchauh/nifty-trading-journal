import { initializeApp } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js";
import {
  getAuth, GoogleAuthProvider, setPersistence, browserLocalPersistence,
  signInWithPopup, onAuthStateChanged, signOut
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js";
import {
  getFirestore, doc, getDoc, getDocs, setDoc, collection, serverTimestamp
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";

const $ = id => document.getElementById(id);
const status = message => {
  if ($("cloudStatus")) $("cloudStatus").textContent = message;
};
const configured = Boolean(firebaseConfig?.apiKey && firebaseConfig?.projectId);
let auth = null, db = null, user = null, timer = null, busy = false;
const dirtyTrades = new Set();
const deletedTrades = new Set();

function journalData() { return window.NJJournal.getData(); }
function tradeRef(id) { return doc(db, "users", user.uid, "trades", id); }
function metaRef() { return doc(db, "users", user.uid, "meta", "journal"); }
function clone(v) { return JSON.parse(JSON.stringify(v)); }

function oldTrade(t, month, dayIndex, tradeNo, date) {
  const result = t.result || "Open";
  if (result === "Not taken") return null;
  if (!t.entry && !t.qty && !t.notes && !["Target", "SL", "Closed"].includes(result)) return null;
  return {
    id: `legacy-${month}-${dayIndex}-${tradeNo}`, date: date || "", legacyMonth: month,
    market: t.market || t.assetClass || "Index", symbol: t.symbol || "NIFTY",
    product: t.product || t.tradeType || "Options", direction: t.direction || "Buy",
    strategy: t.strategy || "", entry: t.entry ?? "", qty: t.qty ?? "",
    slPrice: t.slPrice ?? "", targetPrice: t.targetPrice ?? "", exitPrice: t.exitPrice ?? "",
    result: result === "Pending" ? "Open" : result, optionType: t.optionType || "CE",
    strike: t.strike || "", expiry: t.expiry || "", notes: t.notes || "",
    legacyImageKey: `${month}|${dayIndex}|${tradeNo}`, createdAt: Date.now(), updatedAt: Date.now()
  };
}
function convertLegacyMonths(months) {
  const result = [];
  for (const [month, record] of Object.entries(months || {})) {
    (record?.days || []).forEach((day, dayIndex) => {
      if (Array.isArray(day?.trades)) {
        day.trades.forEach((t, ti) => {
          const trade = oldTrade(t, month, dayIndex + 1, ti + 1, day.tradingDate);
          if (trade) result.push(trade);
        });
      } else {
        for (let n = 1; n <= 2; n++) {
          const t = {
            entry: day?.[`entry${n}`] ?? "", qty: day?.[`qty${n}`] ?? "",
            slPrice: day?.[`slPrice${n}`] ?? "", targetPrice: day?.[`targetPrice${n}`] ?? "",
            exitPrice: day?.[`exitPrice${n}`] ?? "", result: day?.[`result${n}`] || (n === 1 ? "Pending" : "Not taken"),
            market: day?.[`assetClass${n}`], symbol: day?.[`symbol${n}`], product: day?.[`tradeType${n}`],
            direction: day?.[`direction${n}`], strategy: day?.[`strategy${n}`],
            optionType: day?.[`optionType${n}`], strike: day?.[`strike${n}`],
            expiry: day?.[`expiry${n}`], notes: day?.[`notes${n}`]
          };
          const trade = oldTrade(t, month, dayIndex + 1, n, day?.tradingDate);
          if (trade) result.push(trade);
        }
      }
    });
  }
  return result;
}
async function readCloudTrades() {
  const snap = await getDocs(collection(db, "users", user.uid, "trades"));
  const records = new Map();
  snap.forEach(item => records.set(item.id, { id: item.id, ...item.data() }));
  return records;
}
async function readLegacyMonths() {
  const snap = await getDocs(collection(db, "users", user.uid, "months"));
  const months = {};
  snap.forEach(item => {
    const value = item.data();
    if (value?.record) months[item.id] = value.record;
  });
  return convertLegacyMonths(months);
}
async function readOldSingleDoc() {
  const oldSnap = await getDoc(doc(db, "users", user.uid, "journal", "main"));
  const journal = oldSnap.exists() ? oldSnap.data()?.journal : null;
  return journal?.months ? convertLegacyMonths(journal.months) : [];
}
async function writeTrade(trade) {
  await setDoc(tradeRef(trade.id), {
    trade: clone(trade), deleted: false, updatedAtMs: Number(trade.updatedAt) || Date.now(),
    schemaVersion: 3, updatedAt: serverTimestamp()
  });
}
async function writeTombstone(id) {
  await setDoc(tradeRef(id), {
    deleted: true, updatedAtMs: Date.now(), schemaVersion: 3, updatedAt: serverTimestamp()
  });
}
function setButtons(signedIn) {
  if ($("cloudLogin")) $("cloudLogin").hidden = signedIn;
  if ($("cloudLogout")) $("cloudLogout").hidden = !signedIn;
  if ($("cloudSyncNow")) $("cloudSyncNow").disabled = !signedIn;
}
async function initialMerge() {
  const local = clone(journalData());
  const cloud = await readCloudTrades();
  // Always inspect the old monthly collection. This also recovers older months
  // if a previous migration wrote only some of the per-trade documents.
  let legacy = await readLegacyMonths();
  if (!legacy.length) legacy = await readOldSingleDoc();
  const localMap = new Map((local.trades || []).map(t => [t.id, t]));
  for (const t of legacy) if (!localMap.has(t.id)) localMap.set(t.id, t);
  const merged = new Map();
  const ids = new Set([...localMap.keys(), ...cloud.keys(), ...(local.deletedIds || [])]);
  const uploads = [];
  for (const id of ids) {
    const l = localMap.get(id);
    const r = cloud.get(id);
    const localDeleted = (local.deletedIds || []).includes(id);
    const remoteDeleted = Boolean(r?.deleted);
    const lt = Number(l?.updatedAt) || 0;
    const rt = Number(r?.updatedAtMs) || 0;
    if (localDeleted && (!r || rt <= lt || !l)) {
      uploads.push({ deleted: id });
      continue;
    }
    if (remoteDeleted && rt >= lt) continue;
    if (l && (!r || lt >= rt)) {
      merged.set(id, l);
      if (!r || lt > rt) uploads.push({ trade: l });
    } else if (r?.trade && !remoteDeleted) {
      merged.set(id, r.trade);
    }
  }
  const next = {
    ...local, trades: [...merged.values()],
    deletedIds: [...new Set(local.deletedIds || [])]
  };
  window.NJJournal.replaceData(next);
  for (const item of uploads) {
    if (item.trade) await writeTrade(item.trade);
    else await writeTombstone(item.deleted);
  }
  await setDoc(metaRef(), { schemaVersion: 3, migratedAt: serverTimestamp() }, { merge: true });
  dirtyTrades.clear(); deletedTrades.clear();
}
function scheduleSync() {
  if (!user || !navigator.onLine) return;
  clearTimeout(timer);
  timer = setTimeout(() => syncNow(false), 1100);
}
async function syncNow(manual = false) {
  if (!user) { if (manual) status("Sign in with Google to sync your journal."); return; }
  if (!navigator.onLine) { status("Offline · Changes remain saved on this device and will sync when online."); return; }
  if (busy) return;
  busy = true;
  try {
    if (manual) {
      status("Checking cloud journal for updates…");
      await initialMerge();
    }
    const current = journalData();
    const byId = new Map(current.trades.map(t => [t.id, t]));
    const ids = [...dirtyTrades];
    const deletes = [...deletedTrades];
    for (const id of ids) {
      const trade = byId.get(id);
      if (trade) await writeTrade(trade);
    }
    for (const id of deletes) await writeTombstone(id);
    dirtyTrades.clear(); deletedTrades.clear();
    await setDoc(metaRef(), { schemaVersion: 3, lastSyncedAt: serverTimestamp() }, { merge: true });
    status("Cloud synced · " + (user.email || "Google account") + " · " + new Date().toLocaleTimeString());
  } catch (error) {
    console.error("Firestore sync failed", error);
    status("Cloud sync failed: " + (error.message || error.code || "Unknown error") + " · Local data is retained.");
  } finally {
    busy = false;
  }
}

if (!configured) {
  status("Firebase configuration missing · Local journal is still available");
  if ($("cloudLogin")) $("cloudLogin").disabled = true;
} else {
  const app = initializeApp(firebaseConfig);
  auth = getAuth(app);
  db = getFirestore(app);
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: "select_account" });

  $("cloudLogin")?.addEventListener("click", async () => {
    try {
      await setPersistence(auth, browserLocalPersistence);
      await signInWithPopup(auth, provider);
    } catch (error) {
      console.error("Google sign-in failed", error);
      status("Google sign-in failed: " + (error.message || error.code));
    }
  });
  $("cloudLogout")?.addEventListener("click", async () => {
    try { await signOut(auth); status("Signed out · Local journal remains available."); }
    catch (error) { status("Sign-out failed: " + (error.message || error.code)); }
  });
  $("cloudSyncNow")?.addEventListener("click", () => syncNow(true));

  onAuthStateChanged(auth, async currentUser => {
    user = currentUser;
    setButtons(Boolean(user));
    if (!user) { status("Local journal active · Sign in with Google to sync across devices."); return; }
    status("Signed in · Connecting to Firestore…");
    try {
      await initialMerge();
      status("Cloud connected · " + (user.email || "Google account"));
    } catch (error) {
      console.error("Initial Firestore merge failed", error);
      status("Cloud connection issue: " + (error.message || error.code) + " · Local data is retained.");
    }
  });

  window.addEventListener("journal-local-save", event => {
    const detail = event.detail || {};
    if (detail.tradeId) dirtyTrades.add(detail.tradeId);
    if (detail.deletedId) deletedTrades.add(detail.deletedId);
    if (Array.isArray(detail.deletedIds)) detail.deletedIds.forEach(id => deletedTrades.add(id));
    scheduleSync();
  });
  window.addEventListener("online", scheduleSync);
}
