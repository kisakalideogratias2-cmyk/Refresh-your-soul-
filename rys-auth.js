/* WINGA-CONNECT — real authentication (Supabase Auth: email + password).
 * Load AFTER config.js and BEFORE supabase-sync.js. Only the public anon key is used here. */
(function () {
  "use strict";
  var C = window.RYS_CONFIG || {};
  var URLB = String(C.SUPABASE_URL || "").replace(/\/$/, "");
  var KEY = C.SUPABASE_ANON_KEY || C.SUPABASE_PUBLISHABLE_KEY || "";
  var SK = "rys_sb_session";
  var LS = window.localStorage;
  function rd() { try { return JSON.parse(LS.getItem(SK) || "null"); } catch (e) { return null; } }
  function wr(s) { try { if (s) LS.setItem(SK, JSON.stringify(s)); else LS.removeItem(SK); } catch (e) {} }
  function lang() { return document.documentElement.lang === "en" ? "en" : "sw"; }
  function H(tok) { var h = { "apikey": KEY, "Content-Type": "application/json" }; if (tok) h["Authorization"] = "Bearer " + tok; return h; }
  function api(path, opt) {
    return fetch(URLB + "/auth/v1" + path, opt).then(function (r) {
      return r.text().then(function (tx) {
        var j = {}; try { j = tx ? JSON.parse(tx) : {}; } catch (e) {}
        if (!r.ok) { var e = new Error(j.msg || j.error_description || j.message || ("HTTP " + r.status)); e.code = j.error_code || j.code || r.status; throw e; }
        return j;
      });
    });
  }
  var MSG = {
    bad: ["Wrong email or password.", "Barua pepe au nenosiri si sahihi."],
    unconfirmed: ["Please confirm your email first. Check your inbox.", "Thibitisha barua pepe yako kwanza. Angalia inbox yako."],
    weak: ["Password must be at least 8 characters.", "Nenosiri liwe na angalau herufi 8."],
    net: ["Network problem. Try again.", "Tatizo la mtandao. Jaribu tena."],
    rate: ["Too many attempts. Wait a moment and try again.", "Majaribio mengi. Subiri kidogo kisha ujaribu tena."],
    exists: ["This email is already registered. Sign in instead.", "Barua pepe hii imeshasajiliwa. Ingia badala yake."]
  };
  function say(k) { return MSG[k][lang() === "en" ? 0 : 1]; }
  function friendly(e) {
    var m = String(e && e.message || "").toLowerCase();
    if (/invalid login|invalid credentials/.test(m)) return say("bad");
    if (/not confirmed/.test(m)) return say("unconfirmed");
    if (/password/.test(m) && /(least|short|weak|characters)/.test(m)) return say("weak");
    if (/already|registered/.test(m)) return say("exists");
    if (/rate|too many|seconds/.test(m) || e.code === 429 || e.code === "over_email_send_rate_limit") return say("rate");
    if (/failed to fetch|network/.test(m)) return say("net");
    return e && e.message ? e.message : say("net");
  }
  function store(j) {
    if (!j || !j.access_token) return null;
    var s = { access_token: j.access_token, refresh_token: j.refresh_token, expires_at: j.expires_at || (Math.floor(Date.now() / 1000) + (j.expires_in || 3600)), user: j.user || (rd() || {}).user };
    wr(s); return s;
  }
  function session() { return rd(); }
  function token() { var s = rd(); if (!s) return ""; if (s.expires_at * 1000 < Date.now() + 5000) { refresh(); return ""; } return s.access_token; }
  var refreshing = null;
  function refresh() {
    var s = rd(); if (!s || !s.refresh_token) return Promise.resolve(null);
    if (refreshing) return refreshing;
    refreshing = api("/token?grant_type=refresh_token", { method: "POST", headers: H(), body: JSON.stringify({ refresh_token: s.refresh_token }) })
      .then(function (j) { return store(j); })
      .catch(function (e) { if (!/failed to fetch|network/i.test(e.message)) { wr(null); try { LS.removeItem("rys_user"); } catch (x) {} } return null; })
      .then(function (r) { refreshing = null; return r; });
    return refreshing;
  }
  function user() { var s = rd(); return s && s.user ? s.user : null; }
  function isSuper() {
    var u = user(), e = String(C.SUPER_ADMIN_EMAIL || "").trim().toLowerCase();
    return !!(u && e && String(u.email || "").toLowerCase() === e && u.email_confirmed_at);
  }
  /* asks the server (not just local storage) whether the signed-in user is the super admin */
  function verifySuper() {
    var s = rd(); if (!s) return Promise.resolve(false);
    var go = function (tok) { return api("/user", { headers: H(tok) }); };
    var p = s.expires_at * 1000 < Date.now() + 5000 ? refresh().then(function (n) { return n ? go(n.access_token) : null; }) : go(s.access_token);
    return p.then(function (u) {
      var e = String(C.SUPER_ADMIN_EMAIL || "").trim().toLowerCase();
      return !!(u && e && String(u.email || "").toLowerCase() === e && u.email_confirmed_at);
    }).catch(function () { return false; });
  }
  function setLocalUser(u, extra) {
    var md = (u && u.user_metadata) || {}, ex = extra || {};
    var name = ex.name || md.name || String(u.email).split("@")[0], town = ex.town != null ? ex.town : (md.town || "");
    var cur = { name: name, email: String(u.email).toLowerCase(), town: town };
    try { LS.setItem("rys_user", JSON.stringify(cur)); } catch (e) {}
    return cur;
  }
  function signUp(email, password, meta) {
    if (!password || password.length < 8) return Promise.reject(new Error(say("weak")));
    return api("/signup", { method: "POST", headers: H(), body: JSON.stringify({ email: email, password: password, data: meta || {} }) })
      .then(function (j) {
        if (j.access_token) { var s = store(j); return { session: s, user: s.user, needsConfirm: false }; }
        /* Supabase returns an obfuscated user without identities when the email already exists */
        if (j.user && j.user.identities && j.user.identities.length === 0) throw new Error(say("exists"));
        if (j.identities && j.identities.length === 0) throw new Error(say("exists"));
        return { session: null, user: j.user || j, needsConfirm: true };
      }).catch(function (e) { throw new Error(friendly(e)); });
  }
  function signIn(email, password) {
    return api("/token?grant_type=password", { method: "POST", headers: H(), body: JSON.stringify({ email: email, password: password }) })
      .then(function (j) { return store(j); }).catch(function (e) { throw new Error(friendly(e)); });
  }
  function signOut() {
    var s = rd(); wr(null); try { LS.removeItem("rys_user"); } catch (e) {}
    if (s && s.access_token) { try { fetch(URLB + "/auth/v1/logout", { method: "POST", headers: H(s.access_token) }).catch(function () {}); } catch (e) {} }
  }
  function recover(email) {
    return api("/recover", { method: "POST", headers: H(), body: JSON.stringify({ email: email }) }).catch(function (e) { throw new Error(friendly(e)); });
  }
  function updatePassword(pw) {
    var s = rd(); if (!s) return Promise.reject(new Error(say("bad")));
    if (!pw || pw.length < 8) return Promise.reject(new Error(say("weak")));
    return api("/user", { method: "PUT", headers: H(token() || s.access_token), body: JSON.stringify({ password: pw }) }).catch(function (e) { throw new Error(friendly(e)); });
  }
  /* returning from a confirmation / password-reset email: tokens arrive in the URL hash */
  (function fromHash() {
    var h = String(location.hash || "");
    if (h.indexOf("access_token=") < 0) return;
    var p = {}; h.replace(/^#/, "").split("&").forEach(function (kv) { var a = kv.split("="); p[a[0]] = decodeURIComponent(a[1] || ""); });
    if (!p.access_token) return;
    var exp = Math.floor(Date.now() / 1000) + (parseInt(p.expires_in, 10) || 3600);
    api("/user", { headers: H(p.access_token) }).then(function (u) {
      wr({ access_token: p.access_token, refresh_token: p.refresh_token, expires_at: exp, user: u });
      setLocalUser(u);
      window.RYS_RECOVERY = p.type === "recovery";
      try { history.replaceState(null, "", location.pathname + location.search); } catch (e) {}
      location.reload();
    }).catch(function () {});
  })();
  /* keep local "rys_user" consistent with the real session (old demo accounts are signed out) */
  (function sync() {
    var s = rd(), cur = null; try { cur = JSON.parse(LS.getItem("rys_user") || "null"); } catch (e) {}
    if (!s || !s.user) { if (cur) LS.removeItem("rys_user"); return; }
    if (!cur || String(cur.email).toLowerCase() !== String(s.user.email).toLowerCase()) setLocalUser(s.user);
  })();
  setInterval(function () { var s = rd(); if (s && s.expires_at * 1000 < Date.now() + 5 * 60000) refresh(); }, 60000);
  if (rd() && rd().expires_at * 1000 < Date.now() + 60000) refresh();
  window.RYS_AUTH = { signUp: signUp, signIn: signIn, signOut: signOut, recover: recover, updatePassword: updatePassword, token: token, session: session, user: user,
    isSuper: isSuper, verifySuper: verifySuper, setLocalUser: setLocalUser, refresh: refresh };
})();
