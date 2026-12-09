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
let auth = null, db = null, user = null, timer = null;
let busy = false, pending = false, merging = false, authErrorMessage = "";
let dirty = false;

const clone = value => JSON.parse(JSON.stringify(value ?? null));
const tradeCollection = () => collection(db, "users", user.uid, "trades");
const tradeRef = id => doc(db, "users", user.uid, "trades", String(id));
const metaRef = () => doc(db, "users", user.uid, "meta", "state");
const localSnapshot = () => clone(window.NJJournal.getData());

function oldToTrade(t, month, day, index, date, legacyImageKey) {
  const result = t.result || "Open";
  if (result === "Not taken") return null;
  if (!t.entry && !t.qty && !t.notes && !["Target", "SL", "Closed"].includes(result)) return null;
  return {
    id: "legacy-" + month + "-" + day + "-" + index,
    date: date || "", legacyMonth: month,
    market: t.market || t.assetClass || "Index", symbol: t.symbol || "NIFTY",
    product: t.product || t.tradeType || "Options", direction: t.direction || "Buy",
    strategy: t.strategy || "", entry: t.entry ?? "", qty: t.qty ?? "",
    slPrice: t.slPrice ?? "", targetPrice: t.targetPrice ?? "", exitPrice: t.exitPrice ?? "",
    result: result === "Pending" ? "Open" : result,
    optionType: t.optionType || "CE", strike: t.strike || "", expiry: t.expiry || "",
    notes: t.notes || "", legacyImageKey, createdAt: Date.now(), updatedAt: Date.now()
  };
}

// Convert the earlier monthly/day-based cloud format into the current flat trade array.
function convertLegacyMonth(month, rec) {
  const converted = [];
  (rec?.days || []).forEach((day, dayIndex) => {
    if (Array.isArray(day.trades)) {
      day.trades.forEach((trade, tradeIndex) => {
        const item = oldToTrade(trade, month, dayIndex + 1, tradeIndex + 1,
          day.tradingDate, `${month}|${dayIndex + 1}|${tradeIndex + 1}`);
        if (item) converted.push(item);
      });
    } else {
      for (let n = 1; n <= 2; n++) {
        const trade = {
          entry: day[`entry${n}`] ?? "", qty: day[`qty${n}`] ?? "",
          slPrice: day[`slPrice${n}`] ?? "", targetPrice: day[`targetPrice${n}`] ?? "",
          exitPrice: day[`exitPrice${n}`] ?? "",
          result: day[`result${n}`] ?? (n === 1 ? "Pending" : "Not taken"),
          market: day[`assetClass${n}`], symbol: day[`symbol${n}`],
          product: day[`tradeType${n}`], direction: day[`direction${n}`],
          strategy: day[`strategy${n}`], optionType: day[`optionType${n}`],
          strike: day[`strike${n}`], expiry: day[`expiry${n}`], notes: day[`notes${n}`]
        };
        const item = oldToTrade(trade, month, dayIndex + 1, n, day.tradingDate,
          `${month}|${dayIndex + 1}|${n}`);
        if (item) converted.push(item);
      }
    }
  });
  return converted;
}

function newer(a, b) {
  return Number(a?.updatedAt || a?.createdAt || 0) >= Number(b?.updatedAt || b?.createdAt || 0) ? a : b;
}
function mergeTrades(localTrades, cloudTrades, deletedIds) {
  const deleted = new Set(deletedIds || []);
  const map = new Map();
  for (const trade of cloudTrades || []) if (trade?.id && !deleted.has(trade.id)) map.set(trade.id, trade);
  for (const trade of localTrades || []) {
    if (!trade?.id || deleted.has(trade.id)) continue;
    map.set(trade.id, map.has(trade.id) ? newer(map.get(trade.id), trade) : trade);
  }
  return [...map.values()];
}
function mergeWithdrawals(localItems, cloudItems) {
  const map = new Map();
  for (const item of [...(cloudItems || []), ...(localItems || [])]) if (item?.id) map.set(item.id, item);
  return [...map.values()].sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0));
}
async function readCloudState() {
  const [tradeSnap, metaSnap, monthSnap, legacySnap] = await Promise.all([
    getDocs(tradeCollection()), getDoc(metaRef()),
    getDocs(collection(db, "users", user.uid, "months")),
    getDoc(doc(db, "users", user.uid, "journal", "main"))
  ]);
  const meta = metaSnap.exists() ? metaSnap.data() : {};
  const trades = [];
  tradeSnap.forEach(s => trades.push({ ...s.data(), id: s.id }));
  // Preserve records from the prior monthly cloud schema during one-way migration.
  monthSnap.forEach(s => {
    const record = s.data()?.record;
    if (record) trades.push(...convertLegacyMonth(s.id, record));
  });
  const legacyJournal = legacySnap.exists() ? legacySnap.data()?.journal : null;
  if (legacyJournal?.months && !monthSnap.size) {
    for (const [month, record] of Object.entries(legacyJournal.months)) trades.push(...convertLegacyMonth(month, record));
  }
  return { meta, trades };
}
async function writeCloudState(state) {
  // Each trade is independently stored; existing trade IDs remain stable.
  for (const trade of state.trades) {
    if (!trade?.id) continue;
    const { id, ...record } = trade;
    await setDoc(tradeRef(id), { ...record, updatedAt: Number(record.updatedAt || Date.now()), schemaVersion: 3 });
  }
  await setDoc(metaRef(), {
    activeMonth: state.activeMonth || "",
    latestMonth: state.latestMonth || state.activeMonth || "",
    settings: state.settings || {},
    withdrawals: state.withdrawals || [],
    deletedIds: state.deletedIds || [],
    schemaVersion: 3,
    updatedAt: serverTimestamp()
  }, { merge: true });
}
async function mergeFromCloud() {
  merging = true;
  try {
    const local = localSnapshot();
    const cloud = await readCloudState();
    const deletedIds = [...new Set([...(cloud.meta.deletedIds || []), ...(local.deletedIds || [])])];
    const trades = mergeTrades(local.trades, cloud.trades, deletedIds);
    const withdrawals = mergeWithdrawals(local.withdrawals, cloud.meta.withdrawals);
    const activeMonth = local.activeMonth || cloud.meta.activeMonth || "";
    const merged = {
      ...local, trades, withdrawals, deletedIds, activeMonth,
      latestMonth: [local.latestMonth, cloud.meta.latestMonth, ...trades.map(t => (t.date || t.legacyMonth || "").slice(0, 7))]
        .filter(Boolean).sort().at(-1) || activeMonth,
      settings: { ...(cloud.meta.settings || {}), ...(local.settings || {}) }
    };
    window.NJJournal.setData(merged);
    dirty = true;
    await writeCloudState(merged);
    dirty = false;
  } finally { merging = false; }
}
function scheduleSync() {
  if (!user || !navigator.onLine || merging) return;
  dirty = true;
  clearTimeout(timer);
  timer = setTimeout(() => syncNow(false), 1200);
}
async function syncNow(manual) {
  if (!user) { if (manual) status("Sign in with Google to sync · Local saving is active"); return; }
  if (!navigator.onLine) { status("Offline · Journal is saved locally and will sync when online"); return; }
  if (busy) { pending = true; return; }
  busy = true; pending = false;
  try {
    status("Syncing individual trades and withdrawals…");
    const local = localSnapshot();
    const cloud = await readCloudState();
    const deletedIds = [...new Set([...(cloud.meta.deletedIds || []), ...(local.deletedIds || [])])];
    const trades = mergeTrades(local.trades, cloud.trades, deletedIds);
    const withdrawals = mergeWithdrawals(local.withdrawals, cloud.meta.withdrawals);
    const merged = {
      ...local, trades, withdrawals, deletedIds,
      settings: { ...(cloud.meta.settings || {}), ...(local.settings || {}) },
      activeMonth: local.activeMonth || cloud.meta.activeMonth || "",
      latestMonth: [local.latestMonth, cloud.meta.latestMonth, ...trades.map(t => (t.date || t.legacyMonth || "").slice(0, 7))]
        .filter(Boolean).sort().at(-1) || local.activeMonth || ""
    };
    merging = true;
    window.NJJournal.setData(merged);
    merging = false;
    await writeCloudState(merged);
    dirty = false;
    status("Synced · " + new Date().toLocaleTimeString() + " · Individual trades and withdrawals saved");
  } catch (error) {
    merging = false;
    console.error("Cloud sync failed", error);
    status("Sync failed: " + (error.message || error.code || "Unknown error") + " · Local data remains on this device");
  } finally {
    busy = false;
    if (pending || dirty) { pending = false; scheduleSync(); }
  }
}
function setCloudButtons(signedIn) {
  if ($("cloudLogin")) $("cloudLogin").hidden = signedIn;
  if ($("cloudLogout")) { $("cloudLogout").hidden = !signedIn; $("cloudLogout").disabled = !signedIn; }
  if ($("cloudSyncNow")) $("cloudSyncNow").disabled = !signedIn;
}

if (!configured) {
  status("Firebase configuration missing · Local journal remains available");
  if ($("cloudLogin")) $("cloudLogin").disabled = true;
  if ($("cloudSyncNow")) $("cloudSyncNow").disabled = true;
} else {
  const app = initializeApp(firebaseConfig);
  auth = getAuth(app); db = getFirestore(app);
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: "select_account" });

  if ($("cloudLogin")) $("cloudLogin").addEventListener("click", async () => {
    authErrorMessage = "";
    try {
      await setPersistence(auth, browserLocalPersistence);
      await signInWithPopup(auth, provider);
    } catch (error) {
      console.error("Google sign-in failed", error);
      authErrorMessage = `Google sign-in failed [${error.code || "unknown"}]: ${error.message || "No error message returned"}`;
      status(authErrorMessage);
    }
  });
  if ($("cloudLogout")) $("cloudLogout").addEventListener("click", async () => {
    try { await signOut(auth); status("Signed out · Local journal remains on this device"); }
    catch (error) { status("Sign-out failed: " + (error.message || error.code)); }
  });
  if ($("cloudSyncNow")) $("cloudSyncNow").addEventListener("click", () => syncNow(true));

  onAuthStateChanged(auth, async currentUser => {
    user = currentUser;
    setCloudButtons(Boolean(user));
    if (!user) { status(authErrorMessage || "Not signed in · Local/offline journal active. Sign in to sync across devices."); return; }
    status("Signed in as " + (user.email || user.displayName || "Google account") + " · Checking cloud records…");
    try {
      await mergeFromCloud();
      status("Cloud connected · " + (user.email || "Google account"));
      await syncNow(false);
    } catch (error) {
      console.error("Initial cloud merge failed", error);
      status("Cloud merge issue: " + (error.message || error.code) + " · Local data remains safe");
    }
  });
  window.addEventListener("journal-local-save", () => { if (!merging && user) scheduleSync(); });
  window.addEventListener("online", scheduleSync);
}
