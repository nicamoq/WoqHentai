// CinnaBank (CinnaPay) client SDK v2 — for partner sites such as WoqHentai.
//
// What changed vs v1 (the API-hardening migration):
//   * apiBaseUrl defaults to https://cinnapay.com. The old default,
//     https://cinnabank.vercel.app, now 308-redirects there — and browsers
//     refuse to follow a redirect on a CORS preflight that carries an
//     Authorization header, so every /api call died with a CORS error while
//     direct-to-Firebase login kept working. A legacy base URL passed in
//     config is remapped automatically.
//   * signup() no longer writes users/{uid} or transactions from the client
//     (Firestore rules deny both). It creates the Firebase Auth user, then
//     calls the server-side POST /api/account?action=provision, which
//     creates the profile, the private card doc, and the welcome bonus.
//   * Money calls trust the server, not local state: no client-side balance
//     pre-check (it goes stale), and userData is re-fetched after a
//     successful call so balances always reflect server truth.
//   * Chat / money-request / payment-link helpers were removed: those
//     writes are server-only now (the transfer endpoint flips request and
//     link status transactionally). The full-featured surface, if ever
//     needed again, would go through new server endpoints, not Firestore.

import { initializeApp, getApps, getApp } from "https://www.gstatic.com/firebasejs/12.14.0/firebase-app.js";
import { getFirestore, doc, getDoc, onSnapshot } from "https://www.gstatic.com/firebasejs/12.14.0/firebase-firestore.js";
import { getAuth, signInWithEmailAndPassword, signInWithCustomToken, createUserWithEmailAndPassword, sendPasswordResetEmail, onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/12.14.0/firebase-auth.js";

const DEFAULT_FIREBASE_CONFIG = {
  apiKey:            "AIzaSyCRLhAHtcKU54-utFf_LWUFD2cBO5_Cok4",
  authDomain:        "cinnabank.firebaseapp.com",
  projectId:         "cinnabank",
  storageBucket:     "cinnabank.firebasestorage.app",
  messagingSenderId: "162136260228",
  appId:             "1:162136260228:web:30bd93eca36945811c4cd1",
};

export const CINNAPAY_API_BASE = "https://cinnapay.com";

// Hosts that redirect to CINNAPAY_API_BASE. Never point the SDK at these:
// the 308 kills CORS preflights for POSTs with an Authorization header.
const LEGACY_API_HOSTS = new Set(["cinnabank.vercel.app"]);

function normalizeApiBaseUrl(url) {
  if (url == null || url === "") return ""; // same-origin (e.g. cinnapay.com itself)
  const trimmed = String(url).replace(/\/+$/, "");
  try {
    const parsed = new URL(trimmed);
    if (LEGACY_API_HOSTS.has(parsed.hostname)) {
      console.warn(
        `[CinnaBank SDK] apiBaseUrl "${trimmed}" now permanently redirects to ${CINNAPAY_API_BASE} ` +
        `(308 — breaks CORS preflights). Remapping automatically; update your config.`
      );
      return CINNAPAY_API_BASE;
    }
    return trimmed;
  } catch {
    return trimmed; // relative path like "/api-host"
  }
}

const NAME_RE = /^[a-zA-Z]+(?: [a-zA-Z]+)?$/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Module-level Firebase app/auth/db, lazily built from the first instance's
// config so multiple SDK instances share one app (previous behavior).
let sharedAuth = null;
let sharedDb = null;
function ensureFirebase(firebaseConfig) {
  const app = getApps().length === 0
    ? initializeApp(firebaseConfig || DEFAULT_FIREBASE_CONFIG)
    : getApp();
  if (!sharedAuth) sharedAuth = getAuth(app);
  if (!sharedDb) sharedDb = getFirestore(app);
  return { auth: sharedAuth, db: sharedDb };
}

export class CinnaBank {
  /**
   * @param {object} [config]
   * @param {string} [config.apiBaseUrl] - API origin. Defaults to
   *   "https://cinnapay.com". Pass "" for same-origin calls. The legacy
   *   "https://cinnabank.vercel.app" is auto-remapped (see header).
   * @param {object} [config.firebaseConfig] - Override the bundled
   *   CinnaPay Firebase config (rarely needed).
   */
  constructor(config = {}) {
    this.apiBaseUrl = config.apiBaseUrl === undefined
      ? CINNAPAY_API_BASE
      : normalizeApiBaseUrl(config.apiBaseUrl);
    const { auth, db } = ensureFirebase(config.firebaseConfig);
    this._auth = auth;
    this._db = db;
    this.user = null;       // Firebase Auth user (or null)
    this.userData = null;   // users/{uid} doc data (or null)
    this.isNewUser = false; // true only right after a successful signup()
  }

  // ── Internal helpers ──────────────────────────────────────────────────

  /** Authenticated POST to the CinnaPay API. Throws Error w/ .status on HTTP errors. */
  async _api(path, body = {}) {
    if (!this.user) throw new Error("No user authenticated.");
    const token = await this.user.getIdToken();
    let response;
    try {
      response = await fetch(`${this.apiBaseUrl}${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
      });
    } catch (e) {
      // A fetch TypeError here almost always means CORS or a dead/redirecting
      // host — surface that instead of the browser's opaque "Failed to fetch".
      throw new Error(
        `Network error calling CinnaPay API (${path}). Check apiBaseUrl ("${this.apiBaseUrl || location.origin}") ` +
        `and that this site's origin (${location.origin}) is in the server CORS allowlist. Original: ${e.message}`
      );
    }
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      const err = new Error(typeof result.error === "string" ? result.error : `Request failed (${response.status})`);
      err.status = response.status;
      throw err;
    }
    return result;
  }

  /**
   * Fetch any user's public profile doc ({ uid, name, balance, ... }) or
   * null if it doesn't exist. Handy for confirm screens ("Paying Woku").
   * Note the doc includes balance — only display fields your UI needs.
   */
  async getUserProfile(uid) {
    if (!uid) return null;
    const snap = await getDoc(doc(this._db, "users", uid));
    return snap.exists() ? { uid, ...snap.data() } : null;
  }

  /** Re-read users/{uid} from Firestore and refresh this.userData. */
  async refreshProfile() {
    if (!this.user) throw new Error("No user authenticated.");
    const snap = await getDoc(doc(this._db, "users", this.user.uid));
    this.userData = snap.exists() ? snap.data() : null;
    return this.userData;
  }

  /**
   * Server-side provisioning with retries (mirrors the main web app's
   * src/lib/account.ts: a lost response shouldn't strand a fresh signup).
   * Idempotent server-side — the welcome bonus is granted at most once.
   */
  async _provision(name) {
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await this._api("/api/account?action=provision", { name });
      } catch (e) {
        lastErr = e;
        if (attempt < 2) await sleep(800 * (attempt + 1));
      }
    }
    throw lastErr;
  }

  // ── Authentication ────────────────────────────────────────────────────

  /**
   * Listen to auth state; callback(user, userData) fires on login/logout and
   * on every profile-doc change (balance, name, skin...). userData is null
   * when signed out OR when the Auth account has no profile yet (see
   * completeSignup). Returns an unsubscribe function.
   */
  onAuthStateChanged(callback) {
    let unsubscribeSnapshot = null;

    const unsubscribeAuth = onAuthStateChanged(this._auth, (user) => {
      if (unsubscribeSnapshot) {
        unsubscribeSnapshot();
        unsubscribeSnapshot = null;
      }
      if (user) {
        this.user = user;
        unsubscribeSnapshot = onSnapshot(doc(this._db, "users", user.uid), (snap) => {
          this.userData = snap.exists() ? snap.data() : null;
          callback(this.user, this.userData);
        }, (error) => {
          console.error("CinnaBank SDK: Error listening to user profile:", error);
        });
      } else {
        this.user = null;
        this.userData = null;
        callback(null, null);
      }
    });

    return () => {
      if (unsubscribeSnapshot) unsubscribeSnapshot();
      unsubscribeAuth();
    };
  }

  /**
   * Sign in to an existing CinnaPay account.
   * If the Auth account exists but has no profile (e.g. a signup interrupted
   * by the old client-side flow), rejects with err.code === "profile-missing"
   * and leaves this.user set so completeSignup(name) can repair it.
   * @returns {Promise<{user, userData}>}
   */
  async login(email, password) {
    const cred = await signInWithEmailAndPassword(this._auth, email, password);
    this.user = cred.user;
    this.isNewUser = false;
    const snap = await getDoc(doc(this._db, "users", cred.user.uid));
    if (!snap.exists()) {
      const err = new Error(
        "Signed in, but this account has no CinnaPay profile yet (an earlier signup may have been interrupted). " +
        "Call completeSignup(name) to finish creating it."
      );
      err.code = "profile-missing";
      throw err;
    }
    this.userData = snap.data();
    return { user: this.user, userData: this.userData };
  }

  /**
   * Sign in with a CinnaPay custom token — the second half of the OAuth-style
   * authorize flow: the partner opens https://cinnapay.com/authorize in a
   * popup, the user signs in + consents THERE, and the popup postMessages a
   * short-lived custom token back (minted by
   * POST /api/account?action=customtoken). Swap it here for a local session;
   * afterwards payments etc. work exactly like login(). Throws with
   * err.code === "profile-missing" if the account has no profile yet
   * (completeSignup(name) repairs it).
   * @returns {Promise<{user, userData}>}
   */
  async loginWithCustomToken(customToken) {
    if (!customToken) throw new Error("No custom token provided.");
    // Bounded: a stalled auth round-trip must reject, not hang forever.
    const cred = await Promise.race([
      signInWithCustomToken(this._auth, customToken),
      new Promise((_, reject) => setTimeout(
        () => reject(new Error("Sign-in timed out — check your connection and try again")),
        15000
      )),
    ]);
    this.user = cred.user;
    this.isNewUser = false;
    const snap = await getDoc(doc(this._db, "users", cred.user.uid));
    if (!snap.exists()) {
      const err = new Error(
        "Signed in, but this account has no CinnaPay profile yet (an earlier signup may have been interrupted). " +
        "Call completeSignup(name) to finish creating it."
      );
      err.code = "profile-missing";
      throw err;
    }
    this.userData = snap.data();
    return { user: this.user, userData: this.userData };
  }

  /**
   * Open the CinnaPay authorize popup (`<authBase>/authorize`) and resolve
   * with `{ customToken, isNewUser }` once the user signs in + consents
   * there. Pipe the token into loginWithCustomToken(). Rejects with
   * err.code "cancelled" (user cancelled), "popup-closed", or "timeout".
   * If the popup is blocked, this navigates the current tab to the
   * authorize page instead (full-tab fallback) — the token then returns
   * via consumeAuthorizeFragment() after the redirect back.
   *
   * @param {object} [options]
   * @param {string} [options.label] - Your app's display name on the consent screen.
   * @param {string} [options.returnTo] - Origin to return to (default: location.origin).
   * @param {string} [options.returnPath] - Path on returnTo for the full-tab
   *   redirect (default: "/join.html" on the authorize page).
   * @param {number|string} [options.amount] - Payment shown on the consent
   *   screen ("Pay ₱X & continue") — the one-confirmation flow.
   * @param {string} [options.payee] - Payment recipient display name.
   * @param {string} [options.purpose] - Payment purpose line for consent.
   * @param {string} [options.authBaseUrl] - Authorize origin (default: this.apiBaseUrl).
   * @param {number} [options.timeoutMs] - Overall wait bound (default 5 min).
   * @returns {Promise<{customToken: string, isNewUser: boolean}>}
   */
  openAuthorizePopup(options = {}) {
    const authBase = normalizeApiBaseUrl(
      options.authBaseUrl ?? (this.apiBaseUrl || location.origin)
    );
    let authOrigin = authBase;
    try { authOrigin = new URL(authBase).origin; } catch { /* keep as-is */ }

    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    const state = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

    const qs = new URLSearchParams({
      return_to: options.returnTo || location.origin,
      label: options.label || "this app",
      state,
    });
    if (options.returnPath) qs.set("return_path", options.returnPath);
    if (options.amount != null) qs.set("amount", String(options.amount));
    if (options.payee) qs.set("payee", options.payee);
    if (options.purpose) qs.set("purpose", options.purpose);
    const url = `${authBase}/authorize?${qs.toString()}`;

    return new Promise((resolve, reject) => {
      const popup = window.open(url, "cinnapay-authorize", "popup=yes,width=520,height=680");
      if (!popup) {
        // Popup blocked: full-tab fallback. The authorize page redirects
        // back with the result in the fragment (consumeAuthorizeFragment).
        window.location.href = url;
        return;
      }
      const cleanup = () => {
        window.removeEventListener("message", onMessage);
        clearInterval(poll);
        clearTimeout(timer);
      };
      const onMessage = (event) => {
        if (event.origin !== authOrigin) return;
        const data = event.data || {};
        if (data.type !== "cinnapay:auth" && data.type !== "cinnapay:auth-cancelled") return;
        if (data.state !== state) return;
        cleanup();
        if (data.type === "cinnapay:auth-cancelled") {
          const err = new Error("Authorization cancelled.");
          err.code = "cancelled";
          reject(err);
        } else {
          resolve({ customToken: data.customToken, isNewUser: !!data.isNewUser });
        }
      };
      window.addEventListener("message", onMessage);
      const poll = setInterval(() => {
        if (popup.closed) {
          cleanup();
          const err = new Error("The CinnaPay window was closed before finishing.");
          err.code = "popup-closed";
          reject(err);
        }
      }, 500);
      const timer = setTimeout(() => {
        cleanup();
        const err = new Error("Authorization timed out — check your connection and try again.");
        err.code = "timeout";
        reject(err);
      }, options.timeoutMs ?? 300000);
    });
  }

  /**
   * Consume a full-tab authorize return: reads `#cp_token=…` /
   * `#cp_error=cancelled` from the URL fragment (written by the authorize
   * page's redirect fallback), clears it from the address bar, and returns
   * `{ customToken, isNewUser }`, `{ error }`, or null when the fragment
   * isn't an authorize return. Call once on page load.
   */
  consumeAuthorizeFragment() {
    if (!location.hash || !location.hash.includes("cp_")) return null;
    const params = new URLSearchParams(location.hash.slice(1));
    history.replaceState(null, "", location.pathname + location.search);
    if (params.get("cp_error")) return { error: params.get("cp_error") };
    const token = params.get("cp_token");
    return token ? { customToken: token, isNewUser: params.get("cp_new") === "1" } : null;
  }

  /**
   * Create a CinnaPay account: Firebase Auth signup, then server-side
   * provisioning (₱1,000 welcome bonus, account/card numbers generated by
   * the server — clients can no longer write the profile doc directly).
   * If provisioning fails after the Auth user was created, rejects with
   * err.code === "provision-failed" and leaves this.user signed in so the
   * caller can retry via completeSignup(name).
   * @returns {Promise<{user, userData}>}
   */
  async signup(name, email, password) {
    if (!NAME_RE.test(name)) {
      throw new Error('Name can only contain letters and a single space between words (e.g., "Woq Chan"). No numbers or special characters.');
    }
    const cred = await createUserWithEmailAndPassword(this._auth, email, password);
    this.user = cred.user;
    try {
      await this._provision(name);
    } catch (e) {
      const err = new Error(
        `Account created, but profile setup failed (${e.message}). ` +
        `Sign-in still works — call completeSignup("${name}") to finish; the welcome bonus is granted once, by the server.`
      );
      err.code = "provision-failed";
      err.cause = e;
      throw err;
    }
    this.isNewUser = true;
    await this.refreshProfile();
    return { user: this.user, userData: this.userData };
  }

  /**
   * Finish/repair a signup whose profile was never provisioned (interrupted
   * signup, or an account orphaned by the pre-hardening client-side flow).
   * Safe to call for healthy accounts too — provisioning is idempotent.
   * @returns {Promise<{user, userData}>}
   */
  async completeSignup(name) {
    if (!this.user) throw new Error("No user authenticated. Log in first, then call completeSignup(name).");
    if (!NAME_RE.test(name)) {
      throw new Error('Name can only contain letters and a single space between words (e.g., "Woq Chan"). No numbers or special characters.');
    }
    const result = await this._provision(name);
    this.isNewUser = result.provisioned !== false;
    await this.refreshProfile();
    return { user: this.user, userData: this.userData };
  }

  /** Send a password-reset email for an existing account. */
  async resetPassword(email) {
    const to = String(email || "").trim();
    if (!to) throw new Error("Enter your email address first.");
    await sendPasswordResetEmail(this._auth, to);
    return true;
  }

  async logout() {
    await signOut(this._auth);
    this.user = null;
    this.userData = null;
    this.isNewUser = false;
  }

  // ── Payments & money (all server-authoritative) ───────────────────────

  /**
   * Transfer money to another CinnaPay user via POST /api/transfer.
   * The server checks funds and moves both balances in one transaction;
   * this.userData is refreshed from Firestore afterwards. Any extra fields
   * in `options` (chatId, requestId, linkId...) are passed through — when
   * present, the server also settles that request/link in the same
   * transaction (clients may not write those docs anymore).
   * @returns {Promise<object>} server response ({ success, message })
   */
  async processPayment(receiverUid, amount, note = "", options = {}) {
    if (!this.user) throw new Error("No user authenticated.");
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
      throw new Error("Amount must be a positive number.");
    }
    const result = await this._api("/api/transfer", { receiverUid, amount, note, ...options });
    await this.refreshProfile().catch(() => {});
    return result;
  }

  /**
   * Take a loan (30% interest; ₱500–₱50,000) or repay one, via POST /api/loan.
   * @param {"take"|"pay"} action
   */
  async _handleLoan(action, amount) {
    const result = await this._api("/api/loan", { action, amount });
    await this.refreshProfile().catch(() => {});
    return result;
  }

  async takeLoan(amount) {
    return this._handleLoan("take", amount);
  }

  async payLoan(amount) {
    return this._handleLoan("pay", amount);
  }

  /**
   * Play a server-authoritative casino game via POST /api/play.
   * `extra` is passed through for game-specific options the server accepts
   * (count for batch rolls, risk/rows for plinko, target for limbo, picks
   * for keno...). The server rolls and settles; results come back in the
   * response and this.userData is refreshed.
   */
  async playGame(game, bet, choice, extra = {}) {
    const result = await this._api("/api/play", { game, bet, choice, ...extra });
    await this.refreshProfile().catch(() => {});
    return result;
  }

  /**
   * Buy a card skin via POST /api/store (server applies VAT + service fee
   * and checks ownership/balance).
   */
  async purchaseSkin(skinId) {
    const result = await this._api("/api/store", { skinId });
    await this.refreshProfile().catch(() => {});
    return result;
  }
}

// Forward-compatible alias — the class was historically named CinnaBank and
// partner code imports that name; new code may use CinnaPay.
export const CinnaPay = CinnaBank;
