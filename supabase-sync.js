/* WINGA-CONNECT — Supabase sync layer
 * Loads BEFORE the app scripts. It keeps the app's existing localStorage code working
 * (same rys_* keys) and mirrors the SHARED keys to the Supabase table `rys_items`,
 * so data is shared between devices/users. Device-only keys (session, language, theme…)
 * stay local.
 *
 * Model: each array element / object property becomes one row (coll, id, data).
 * Deletes are tombstones (deleted=true). Remote changes are pulled every few seconds
 * and a "storage" event is fired so the existing UI listeners refresh.
 */
(function () {
  "use strict";
  var C = window.RYS_CONFIG || {};
  var SUPABASE_URL = C.SUPABASE_URL, SUPABASE_KEY = C.SUPABASE_ANON_KEY || C.SUPABASE_PUBLISHABLE_KEY;
  if (!SUPABASE_URL || !SUPABASE_KEY) { console.warn("[sync] config.js missing — running local-only"); return; }
  var TABLE = SUPABASE_URL + "/rest/v1/rys_items";

  /* keys shared between all users/devices */
  var SHARED = ["rys_users", "rys_wingas", "rys_requests", "rys_reports", "rys_threads", "rys_msgs",
    "rys_ratings", "rys_verif", "rys_verified_users", "rys_verified", "rys_cverif", "rys_contacts",
    "rys_media", "rys_mconn", "rys_myprofile", "rys_trends_user", "rys_trend_likes", "rys_trend_views",
    "rys_trend_shares", "rys_votes", "rys_polls", "rys_rsvps", "rys_quiz", "rys_warnings", "rys_muted",
    "rys_banned", "rys_badwords", "rys_pk"];
  var SH = {}; SHARED.forEach(function (k) { SH[k] = 1; });

  var LS = window.localStorage;
  var P = Storage.prototype;
  var nSet = P.setItem, nRem = P.removeItem;
  /* Requests carry the signed-in member's JWT (rys-auth.js). Guests fall back to the anon key and can only read public data. */
  function hdr() {
    var h = { "apikey": SUPABASE_KEY, "Content-Type": "application/json" };
    var tok = (window.RYS_AUTH && window.RYS_AUTH.token && window.RYS_AUTH.token()) || "";
    if (tok) h["Authorization"] = "Bearer " + tok;
    else if (SUPABASE_KEY.indexOf("eyJ") === 0) h["Authorization"] = "Bearer " + SUPABASE_KEY; // legacy JWT key; sb_publishable_ keys use apikey only
    return h;
  }
  function signedIn() { return !!(window.RYS_AUTH && window.RYS_AUTH.token && window.RYS_AUTH.token()); }

  var base = {};        // key -> { id: jsonString } as last synced with the server
  var dirtyKeys = {};   // keys waiting to be pushed
  var cursor = null;    // newest updated_at seen
  var pushing = false, pushTimer = null, ready = false;

  function hash(s) { var h = 5381; for (var i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return (h >>> 0).toString(36); }
  function readKey(k) { try { var v = LS.getItem(k); return v === null ? null : JSON.parse(v); } catch (e) { return null; } }
  function writeKey(k, v) { try { nSet.call(LS, k, JSON.stringify(v)); } catch (e) {} }

  /* value -> {kind, items:{id: json}} */
  function explode(v) {
    var items = {}, kind;
    if (Array.isArray(v)) {
      kind = "a";
      v.forEach(function (x) {
        var j = JSON.stringify(x);
        var id = (x && typeof x === "object" && x.id != null) ? String(x.id) : "~" + hash(j);
        items[id] = j;
      });
    } else if (v && typeof v === "object") {
      kind = "o";
      Object.keys(v).forEach(function (p) { items[p] = JSON.stringify(v[p]); });
    } else if (v === null || v === undefined) {
      kind = null;
    } else { kind = "v"; items["_"] = JSON.stringify(v); }
    return { kind: kind, items: items };
  }

  /* ---------- PUSH ---------- */
  function schedulePush(k) { dirtyKeys[k] = 1; clearTimeout(pushTimer); pushTimer = setTimeout(flush, 500); }

  function flush() {
    if (pushing || !ready) { if (!ready) pushTimer = setTimeout(flush, 800); return; }
    var keys = Object.keys(dirtyKeys); if (!keys.length) return;
    if (!signedIn()) { pushTimer = setTimeout(flush, 5000); return; } /* only signed-in members may write */
    var rows = [], commit = [];
    keys.forEach(function (k) {
      var cur = explode(readKey(k)), b = base[k] || (base[k] = {});
      Object.keys(cur.items).forEach(function (id) {
        if (b[id] !== cur.items[id]) {
          rows.push({ coll: k, id: id, kind: cur.kind, data: JSON.parse(cur.items[id]), deleted: false });
          commit.push([k, id, cur.items[id]]);
        }
      });
      Object.keys(b).forEach(function (id) {
        if (!(id in cur.items)) { rows.push({ coll: k, id: id, kind: null, data: null, deleted: true }); commit.push([k, id, null]); }
      });
    });
    dirtyKeys = {};
    if (!rows.length) return;
    pushing = true;
    var h = Object.assign({ "Prefer": "resolution=merge-duplicates,return=minimal" }, hdr());
    fetch(TABLE + "?on_conflict=coll,id", { method: "POST", headers: h, body: JSON.stringify(rows) })
      .then(function (r) {
        if (!r.ok) throw new Error("push " + r.status);
        commit.forEach(function (c) { var b = base[c[0]] || (base[c[0]] = {}); if (c[2] === null) delete b[c[1]]; else b[c[1]] = c[2]; });
      })
      .catch(function (e) { keys.forEach(function (k) { dirtyKeys[k] = 1; }); console.warn("[sync]", e.message || e); })
      .then(function () { pushing = false; if (Object.keys(dirtyKeys).length) pushTimer = setTimeout(flush, 8000); });
  }

  /* ---------- PULL ---------- */
  function applyRows(rows, force) {
    var touched = {};
    rows.forEach(function (r) {
      var k = r.coll; if (!SH[k]) return;
      if (r.data && r.data.sample === true) return; /* ignore old demo rows */
      var b = base[k] || (base[k] = {});
      var cur = readKey(k);
      var curItems = explode(cur).items;
      var localJ = curItems[r.id];
      var dirty = !force && localJ !== undefined && localJ !== b[r.id]; // unsynced local edit wins
      if (dirty) return;
      if (r.deleted) {
        if (localJ === undefined && !(r.id in b)) return;
        removeItem(k, cur, r.id); delete b[r.id]; touched[k] = 1;
      } else {
        var j = JSON.stringify(r.data);
        if (localJ === j) { b[r.id] = j; return; }
        putItem(k, cur, r, r.kind); b[r.id] = j; touched[k] = 1;
      }
    });
    Object.keys(touched).forEach(function (k) {
      try { window.dispatchEvent(new StorageEvent("storage", { key: k, storageArea: LS })); } catch (e) {}
    });
  }
  function putItem(k, cur, r, kind) {
    var v = r.data;
    if (kind === "a") {
      var a = Array.isArray(cur) ? cur : [], hit = -1;
      for (var i = 0; i < a.length; i++) {
        var x = a[i], id = (x && typeof x === "object" && x.id != null) ? String(x.id) : "~" + hash(JSON.stringify(x));
        if (id === r.id) { hit = i; break; }
      }
      if (hit >= 0) a[hit] = v; else a.push(v);
      writeKey(k, a);
    } else if (kind === "o") {
      var o = (cur && typeof cur === "object" && !Array.isArray(cur)) ? cur : {}; o[r.id] = v; writeKey(k, o);
    } else { writeKey(k, v); }
  }
  function removeItem(k, cur, id) {
    if (Array.isArray(cur)) {
      writeKey(k, cur.filter(function (x) { var i = (x && typeof x === "object" && x.id != null) ? String(x.id) : "~" + hash(JSON.stringify(x)); return i !== id; }));
    } else if (cur && typeof cur === "object") { delete cur[id]; writeKey(k, cur); }
    else if (cur !== null) { try { nRem.call(LS, k); } catch (e) {} }
  }

  function pullPage(offset, force) {
    var q = TABLE + "?select=coll,id,kind,data,deleted,updated_at&order=updated_at.asc,coll.asc,id.asc&limit=1000&offset=" + offset;
    if (cursor && !force) q += "&updated_at=gte." + encodeURIComponent(cursor);
    return fetch(q, { headers: hdr() }).then(function (r) {
      if (!r.ok) throw new Error("pull " + r.status);
      return r.json();
    }).then(function (rows) {
      if (rows.length) { applyRows(rows, !!force); cursor = rows[rows.length - 1].updated_at; }
      if (rows.length === 1000) return pullPage(offset + 1000, force);
    });
  }

  var polling = false;
  function poll() {
    if (polling || pushing) return; polling = true;
    pullPage(0, false).catch(function (e) { console.warn("[sync]", e.message || e); }).then(function () { polling = false; });
  }

  /* ---------- intercept localStorage writes for shared keys ---------- */
  P.setItem = function (k, v) {
    nSet.call(this, k, v);
    if (this === LS && SH[k]) schedulePush(k);
  };
  P.removeItem = function (k) {
    nRem.call(this, k);
    if (this === LS && SH[k]) schedulePush(k);
  };

  /* ---------- boot: pull everything (server wins), then push local-only data ---------- */
  pullPage(0, true).then(function () {
    ready = true;
    SHARED.forEach(function (k) { if (LS.getItem(k) !== null) dirtyKeys[k] = 1; });
    flush();
    setInterval(function () { if (!document.hidden) poll(); }, 3000);
    document.addEventListener("visibilitychange", function () { if (!document.hidden) poll(); });
  }).catch(function (e) {
    console.warn("[sync] offline, running local-only:", e.message || e);
    ready = true; // keep working locally; retry later
    setInterval(function () { if (!document.hidden) { SHARED.forEach(function (k) { if (LS.getItem(k) !== null) dirtyKeys[k] = 1; }); flush(); poll(); } }, 15000);
  });

  window.RYS_SYNC = { flush: flush, poll: poll };
})();
