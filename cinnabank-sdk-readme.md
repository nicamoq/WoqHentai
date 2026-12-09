# CinnaBank / CinnaPay Client SDK v2

Small browser SDK for partner sites (e.g. WoqHentai at woq.js.org) to sign
users in with their CinnaPay account and charge them in simulated pesos.
All money movement is server-authoritative: the SDK authenticates with
Firebase Auth and calls the CinnaPay API (`https://cinnapay.com/api/*`)
with the user's ID token. Balances are never computed or trusted client-side.

## v2 migration notes (breaking)

- **Default API base changed:** `https://cinnabank.vercel.app` →
  `https://cinnapay.com`. The old host now 308-redirects, and browsers refuse
  to follow redirects on CORS preflights carrying `Authorization` — v1
  payments failed with CORS errors while login (direct-to-Firebase) kept
  working. Passing the old URL in config is auto-remapped with a console
  warning; update your config anyway.
- **`signup()` is now server-provisioned.** Firestore rules deny client
  writes to `users/{uid}` and `transactions`. v2 creates the Firebase Auth
  user, then calls `POST /api/account?action=provision`; the server creates
  the profile, the private card doc, and the ₱1,000 welcome bonus.
- **Interrupted signups are repairable:** `signup()` rejecting with
  `err.code === "provision-failed"`, or `login()` rejecting with
  `err.code === "profile-missing"`, leaves `sdk.user` signed in — call
  `completeSignup(name)` to finish. Provisioning is idempotent (the bonus
  is granted at most once).
- **Removed:** chat/messaging helpers, money requests, and payment-link
  helpers. Those docs are server-only now; the transfer endpoint settles a
  `chatId`/`requestId`/`linkId` passed via `processPayment` options in the
  same transaction. There is no supported client-side `markRequestPaid`.

## Installation

ES module, imports Firebase from the CDN. Copy `cinnabank-sdk.js` next to
your page and import it:

```javascript
import { CinnaBank } from './cinnabank-sdk.js'; // or { CinnaPay } (alias)

const cb = new CinnaBank();
// same-origin (hosted on cinnapay.com):  new CinnaBank({ apiBaseUrl: '' })
// local dev:                              new CinnaBank({ apiBaseUrl: 'http://localhost:3000' })
```

State you can read anytime: `cb.user` (Firebase user | null),
`cb.userData` (profile doc | null), `cb.isNewUser` (true right after
`signup()`/`completeSignup()` created the profile), `cb.apiBaseUrl`.

Your origin must be in the server CORS allowlist (`shared/firebase-admin.js`:
woq.js.org, nicamoq.github.io, cinnapay.com, www.cinnapay.com, localhost dev
ports, plus `EXTRA_CORS_ORIGINS` env). CORS is not the security boundary —
every API call still needs a valid Firebase ID token — but preflights from
unlisted origins are rejected.

## API

### `cb.onAuthStateChanged((user, userData) => {})` → unsubscribe

Fires on sign-in/out and on every profile-doc change. `userData` is the
`users/{uid}` doc: `{ uid, name, balance, accountNumber, createdAt, ... }`.
Email and card details live in the owner-only `users/{uid}/private/profile`
doc and are **not** in `userData`.

### `cb.login(email, password)` → `Promise<{ user, userData }>`

### `cb.signup(name, email, password)` → `Promise<{ user, userData }>`

Name must match `/^[a-zA-Z]+(?: [a-zA-Z]+)?$/`. Grants the ₱1,000 welcome
bonus server-side. See migration notes for `provision-failed` recovery.

### `cb.completeSignup(name)` → `Promise<{ user, userData }>`

Finishes a signup whose profile was never provisioned. Requires a signed-in
user (i.e. after `login()` rejected with `profile-missing`).

### `cb.loginWithCustomToken(customToken)` → `Promise<{ user, userData }>`

Second half of the OAuth-style authorize flow. Open
`https://cinnapay.com/authorize?return_to=<your-origin>&label=<YourApp>&state=<nonce>`
in a popup; after the user signs in and consents *on cinnapay.com*, the
popup `postMessage`s `{ type: 'cinnapay:auth', customToken, state }` to
`<your-origin>` — pass that token here. Also handles the full-tab
fallback: the authorize page redirects back to
`<your-origin>/join.html#cp_token=…&cp_state=…`, so read the fragment on
load and call this. Rejects with `err.code === 'profile-missing'` for
interrupted signups (see `completeSignup`).

### `cb.openAuthorizePopup(options)` → `Promise<{ customToken, isNewUser }>`

Opens `<authBase>/authorize` as a popup; the user signs in and consents
**on cinnapay.com**, then this resolves with the custom token (pipe it
into `loginWithCustomToken`). Options: `label`, `returnTo` (default
`location.origin`), `returnPath` (full-tab redirect target path,
default server-side `/join.html`), `amount`/`payee`/`purpose` (turns
consent into the payment confirmation), `authBaseUrl`, `timeoutMs`.
Rejects with `err.code`: `"cancelled"`, `"popup-closed"`, `"timeout"`.
If the popup is blocked it navigates the current tab to the authorize
page instead — see `consumeAuthorizeFragment` for the return trip.

```javascript
const { customToken } = await cb.openAuthorizePopup({
  label: 'MyApp', amount: 1, payee: 'Woku', purpose: 'MyApp entry fee',
});
await cb.loginWithCustomToken(customToken);
```

### `cb.consumeAuthorizeFragment()` → `{ customToken, isNewUser } | { error } | null`

Call once on page load. Parses (and clears) an authorize full-tab
return fragment — `#cp_token=…` or `#cp_error=cancelled`.

### `cb.resetPassword(email)` → `Promise<true>`

Sends a Firebase password-reset email. Throws if no email is given.

### `cb.logout()`

### `cb.getUserProfile(uid)` → `Promise<profile | null>`

Fetch another user's public profile doc (e.g. to show "Paying Woku" on a
confirm screen). Returns `{ uid, name, balance, ... }` or `null`.

### `cb.refreshProfile()` → `Promise<userData>`

Re-reads the profile doc. (Money methods call this for you after success.)

### `cb.processPayment(receiverUid, amount, note, options?)` → `Promise<object>`

Server-authoritative transfer (`POST /api/transfer`). Throws the server's
error (e.g. `"Insufficient funds"`, `"Amount must ..."`) with `err.status`.
`options` fields (`chatId`, `requestId`, `linkId`) pass through; the server
settles the request/link atomically. No local balance pre-check — a stale
cached balance used to false-block valid payments.

### `cb.takeLoan(amount)` / `cb.payLoan(amount)`

`POST /api/loan`. Take: ₱500–₱50,000, 30% interest. Pay: repays up to the
outstanding amount.

### `cb.playGame(game, bet, choice, extra?)`

`POST /api/play` — games: `slots`, `coin`, `dice`, `roulette`, `plinko`,
`limbo`, `keno`, `wheel`. `extra` carries game options (`count`, `risk`,
`rows`, `target`, `picks`...). The server rolls and settles.

### `cb.purchaseSkin(skinId)`

`POST /api/store` — server applies VAT + service fee, checks ownership.

## Errors

All API errors reject with `Error` carrying the server's `error` message
and `err.status` (HTTP code). Network/CORS failures reject with a message
naming the API path, base URL, and your origin. Signup-recovery failures
add `err.code`: `"provision-failed"` / `"profile-missing"`.

## Example (the WoqHentai ₱1 entry fee)

```javascript
import { CinnaBank } from './cinnabank-sdk.js';

const cb = new CinnaBank();
const WOKU_UID = '…'; // merchant/receiver CinnaPay UID
const FEE = 1;

cb.onAuthStateChanged((user, userData) => {
  if (user && userData) showConfirm(userData.balance); // already signed in
});

// Sign in & pay:
const { userData } = await cb.login(email, password);
await cb.processPayment(WOKU_UID, FEE, 'Welcome to ヲク. Here is your link to join: https://t.me/woqlinks');
// cb.userData.balance is now refreshed from the server.

// New user:
await cb.signup(name, email, password);        // server-provisioned, ₱1,000 bonus
await cb.processPayment(WOKU_UID, FEE, '…');
```

Note the delivery trick: the Telegram link rides in the transfer `note`,
so it lands in the payer's CinnaPay transaction history — the success
screen tells the user to look there.
