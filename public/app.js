'use strict';

/* =========================================================
   Punchcard: offline time tracking for two bosses.
   Hours live in this phone's browser storage. The optional
   texting server (Cloudflare Worker) sends texts through
   Twilio and passes along your bosses' replies.
   ========================================================= */

const APP_VERSION = '2.0.0';
const TOKEN_KEY = 'punchcard.token';
const SEND_DELAY = 10000; // clock-out texts wait 10s so you can undo
const STORE_KEY = 'shiftTracker.v1';
const DEFAULT_RATE = 15;
const COLORS = ['#30d158', '#0a84ff', '#ff9f0a', '#bf5af2', '#ff375f', '#5ac8fa', '#ffcc00', '#8e8e93'];
const MIN = 60000;
const HOUR = 3600000;

const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

/* ---------- Storage ---------- */
function defaultState() {
  return {
    version: 1,
    hideInstallHint: false,
    lastBackupAt: null,
    bosses: [
      { id: uid(), name: 'Boss 1', phone: '', rate: DEFAULT_RATE, color: COLORS[0], configured: false, autoText: true },
      { id: uid(), name: 'Boss 2', phone: '', rate: DEFAULT_RATE, color: COLORS[1], configured: false, autoText: true },
    ],
    // shift: { id, bossId, start, end|null, breakMs, breakStart|null, note, rate, exportId|null, paidAt|null }
    shifts: [],
    // export (a "send hours" text): { id, bossId, sentAt, shiftIds, paidAt|null }
    exports: [],
    // texts waiting to go out through the server: { id, bossId, to, body, at, sendAfter, error }
    outbox: [],
    // replies from bosses, loaded from the server: { id, bossId, name, from, body, paid, at }
    inbox: [],
    // reply ids you've dealt with that the server hasn't been told about yet
    ackQueue: [],
    pushOn: false,
  };
}

function loadState() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE_KEY));
    if (s && Array.isArray(s.bosses) && Array.isArray(s.shifts)) {
      const merged = Object.assign(defaultState(), s);
      merged.bosses.forEach((b) => { if (b.autoText === undefined) b.autoText = true; });
      return merged;
    }
  } catch (e) { /* fall through */ }
  return defaultState();
}

let state = loadState();

function save() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(state));
  } catch (e) {
    toast('Could not save. Is your phone storage full?');
  }
}

// Ask the browser not to clear our data when space is low.
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

/* ---------- Lookups ---------- */
const bossById = (id) => state.bosses.find((b) => b.id === id);
const shiftById = (id) => state.shifts.find((s) => s.id === id);
const activeShift = () => state.shifts.find((s) => s.end == null);
const bossShifts = (id) => state.shifts.filter((s) => s.bossId === id).sort((a, b) => b.start - a.start);

/* ---------- Time and money math ---------- */
function breakTotal(s, now = Date.now()) {
  return (s.breakMs || 0) + (s.breakStart ? Math.max(0, now - s.breakStart) : 0);
}
// Exact time worked, to the millisecond (used for the live timer).
function liveWorked(s, now = Date.now()) {
  const end = s.end != null ? s.end : now;
  return Math.max(0, end - s.start - breakTotal(s, end));
}
// Time worked in whole minutes (used for pay and totals).
function worked(s, now) {
  return Math.floor(liveWorked(s, now) / MIN) * MIN;
}
function earned(s, now) {
  return (worked(s, now) / HOUR) * (Number(s.rate) || 0);
}
const sumWorked = (list) => list.reduce((a, s) => a + worked(s), 0);
const sumEarned = (list) => list.reduce((a, s) => a + earned(s), 0);

function status(s) {
  if (s.end == null) return 'active';
  if (s.paidAt) return 'paid';
  if (s.exportId) return 'sent';
  return 'unsent';
}
const STATUS_LABEL = { active: 'Working', unsent: 'Not sent', sent: 'Waiting', paid: 'Paid' };

// Texts that were sent and still have unpaid shifts in them.
function pendingExports(bossId) {
  const unsentTexts = new Set((state.outbox || []).map((m) => m.exportId).filter(Boolean));
  return state.exports
    .filter((x) => x.bossId === bossId && !x.paidAt && !unsentTexts.has(x.id))
    .map((x) => {
      const shifts = state.shifts
        .filter((s) => s.exportId === x.id && !s.paidAt && s.end != null)
        .sort((a, b) => a.start - b.start);
      return { ...x, shifts, amount: sumEarned(shifts), ms: sumWorked(shifts) };
    })
    .filter((x) => x.shifts.length)
    .sort((a, b) => a.sentAt - b.sentAt);
}

/* ---------- Formatting ---------- */
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (n) => String(n).padStart(2, '0');
const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

const fmtMoney = (n) => money.format(Math.round((Number(n) || 0) * 100) / 100);
const fmtRate = (n) => {
  const v = Number(n) || 0;
  return '$' + (Number.isInteger(v) ? v : v.toFixed(2));
};
function fmtDur(ms) {
  const m = Math.floor(ms / MIN);
  const h = Math.floor(m / 60);
  if (!h) return `${m}m`;
  return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
}
function fmtHrs(ms) {
  const h = Math.round((ms / HOUR) * 100) / 100;
  return `${h} ${h === 1 ? 'hr' : 'hrs'}`;
}
const fmtHShort = (ms) => `${Math.round((ms / HOUR) * 10) / 10}h`;
function fmtClock(ms) {
  const t = Math.floor(ms / 1000);
  return `${Math.floor(t / 3600)}:${pad(Math.floor((t % 3600) / 60))}:${pad(t % 60)}`;
}
function fmtTime(ts) {
  const d = new Date(ts);
  const h = d.getHours();
  return `${h % 12 || 12}:${pad(d.getMinutes())}${h < 12 ? 'am' : 'pm'}`;
}
const fmtDay = (ts) => { const d = new Date(ts); return `${DAYS[d.getDay()]} ${d.getMonth() + 1}/${d.getDate()}`; };
const fmtMonthDay = (ts) => { const d = new Date(ts); return `${MONTHS[d.getMonth()]} ${d.getDate()}`; };
const sameDay = (a, b) => new Date(a).toDateString() === new Date(b).toDateString();
const fmtRange = (a, b) => (sameDay(a, b) ? fmtMonthDay(a) : `${fmtMonthDay(a)} – ${fmtMonthDay(b)}`);

/* ---------- Dates ---------- */
function startOfWeek(ts = Date.now()) { // weeks start Monday
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d.getTime();
}
function addDays(ts, n) { const d = new Date(ts); d.setDate(d.getDate() + n); return d.getTime(); }
function atTime(ts, h, m) { const d = new Date(ts); d.setHours(h, m, 0, 0); return d.getTime(); }
const toDateInput = (ts) => { const d = new Date(ts); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const toTimeInput = (ts) => { const d = new Date(ts); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
function fromInputs(date, time) {
  const [y, mo, d] = date.split('-').map(Number);
  const [h, mi] = (time || '00:00').split(':').map(Number);
  return new Date(y, mo - 1, d, h, mi).getTime();
}

/* ---------- Helpers ---------- */
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const initial = (name) => (String(name).trim()[0] || '?').toUpperCase();
const avatar = (b, cls = '') => `<div class="avatar ${cls}" style="--c:${b.color}">${esc(initial(b.name))}</div>`;
const firstName = (name) => String(name).trim().split(/\s+/)[0] || 'there';
const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = window.navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;

const I = {
  back: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>',
  chev: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18l6-6-6-6"/></svg>',
  gear: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>',
  pencil: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>',
  plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
  msg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.4 8.4 0 0 1-9 8.4 9 9 0 0 1-3.8-.8L3 21l1.9-5.2A8.4 8.4 0 1 1 21 11.5z"/></svg>',
  share: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"/><path d="M16 6l-4-4-4 4M12 2v13"/></svg>',
  copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>',
  coffee: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 8h1a4 4 0 0 1 0 8h-1"/><path d="M3 8h14v9a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4z"/><path d="M6 2v2M10 2v2M14 2v2"/></svg>',
  play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 4.5v15l13-7.5z"/></svg>',
  stop: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="5" width="14" height="14" rx="2.5"/></svg>',
  send: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 2L11 13"/><path d="M22 2l-7 20-4-9-9-4z"/></svg>',
  bell: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/></svg>',
};

/* ---------- Router ---------- */
const app = document.getElementById('app');

function route() {
  const [name, id] = location.hash.replace(/^#\/?/, '').split('/');
  return { name: name || 'home', id };
}
const go = (hash) => { location.hash = hash; };

function render() {
  const r = route();
  const boss = r.id ? bossById(r.id) : null;
  let html;
  if (r.name === 'boss' && boss) html = viewBoss(boss);
  else if (r.name === 'export' && boss) html = viewExport(boss);
  else if (r.name === 'settings') html = viewSettings();
  else if (r.name === 'help') html = viewHelp();
  else html = viewHome();

  if (boss) document.documentElement.style.setProperty('--c', boss.color);
  else document.documentElement.style.removeProperty('--c');
  app.innerHTML = html;
  tick();
}

window.addEventListener('hashchange', () => {
  closeSheet();
  render();
  window.scrollTo(0, 0);
});

/* ---------- Views ---------- */
function topbar(backTo, backLabel, rightHtml = '') {
  return `<div class="topbar">
    ${backTo ? `<button class="back" data-action="nav" data-to="${backTo}">${I.back}${esc(backLabel)}</button>` : '<div></div>'}
    ${rightHtml}
  </div>`;
}

function paymentBanner(b, x) {
  return `<div class="banner" style="--c:var(--orange)">
    <div class="grow">
      <div class="t">Did ${esc(firstName(b.name))} pay you?</div>
      <div class="s">${fmtMoney(x.amount)} for ${fmtRange(x.shifts[0].start, x.shifts[x.shifts.length - 1].start)} · texted ${fmtMonthDay(x.sentAt)}</div>
    </div>
    <button class="btn sm primary" style="--c:var(--green)" data-action="markExportPaid" data-id="${x.id}">Yes, paid</button>
  </div>`;
}

function viewHome() {
  const act = activeShift();
  let h = topbar(null, '', `<button class="icon-btn" data-action="nav" data-to="#/settings" aria-label="Settings">${I.gear}</button>`);
  h += '<h1>Punchcard</h1>';

  if (isIOS && !isStandalone && !state.hideInstallHint) {
    h += `<div class="banner welcome">
      <div class="t">Install this app first</div>
      <div class="s" style="margin:4px 0 12px">In Safari, tap the <b>Share</b> button, then <b>Add to Home Screen</b>. Open it from your home screen before you log any hours, because the home screen app keeps its own saved data.</div>
      <button class="btn sm ghost" style="align-self:flex-start;padding:0" data-action="hideInstallHint">Got it</button>
    </div>`;
  }

  const unconfigured = state.bosses.find((b) => !b.configured);
  if (unconfigured) {
    h += `<div class="banner welcome">
      <div class="t">Welcome! Set up your bosses</div>
      <div class="s" style="margin:4px 0 12px">Add each boss's name, phone number, and hourly rate (it starts at ${fmtRate(DEFAULT_RATE)}/hr).</div>
      <button class="btn sm primary" style="align-self:flex-start" data-action="editBoss" data-id="${unconfigured.id}">Set up ${esc(unconfigured.name)}</button>
    </div>`;
  }

  if (act) {
    const b = bossById(act.bossId);
    h += `<button class="banner" style="--c:${b.color}" data-action="nav" data-to="#/boss/${b.id}">
      ${avatar(b)}
      <div class="grow">
        <div class="t">${act.breakStart ? 'On break' : 'Clocked in'} · ${esc(b.name)}</div>
        <div class="s num" data-live="clock" data-shift="${act.id}"></div>
      </div>
      <span class="chev" style="color:var(--muted)">${I.chev}</span>
    </button>`;
  }

  h += inboxBanners();
  h += outboxBanners();
  for (const b of state.bosses) {
    if (hasPaidReply(b.id)) continue;
    for (const x of pendingExports(b.id)) h += paymentBanner(b, x);
  }

  h += state.bosses.map(bossCard).join('');
  h += '<div class="foot">Works offline · your hours stay on this phone</div>';
  return h;
}

function bossCard(b) {
  const list = bossShifts(b.id);
  const wk = list.filter((s) => s.start >= startOfWeek());
  const owed = sumEarned(list.filter((s) => s.end != null && !s.paidAt));
  const act = list.find((s) => s.end == null);
  return `<button class="boss-card" style="--c:${b.color}" data-action="nav" data-to="#/boss/${b.id}">
    <div class="row1">
      ${avatar(b)}
      <div><div class="name">${esc(b.name)}</div><div class="sub">${fmtRate(b.rate)}/hr</div></div>
      <span class="chev">${I.chev}</span>
    </div>
    ${act ? `<div class="live-dot">${act.breakStart ? 'On break' : 'Clocked in'} · <span class="num" data-live="clock" data-shift="${act.id}"></span></div>` : ''}
    <div class="stats">
      <div class="stat"><div class="v num">${fmtHShort(sumWorked(wk))}</div><div class="l">This week</div></div>
      <div class="stat"><div class="v num">${fmtMoney(sumEarned(wk))}</div><div class="l">Made this wk</div></div>
      <div class="stat owed"><div class="v num">${fmtMoney(owed)}</div><div class="l">Owes you</div></div>
    </div>
  </button>`;
}

function viewBoss(b) {
  const list = bossShifts(b.id);
  const act = activeShift();
  const mine = act && act.bossId === b.id ? act : null;
  const other = act && act.bossId !== b.id ? bossById(act.bossId) : null;
  const done = list.filter((s) => s.end != null);
  const unpaid = done.filter((s) => !s.paidAt);
  const unsent = unpaid.filter((s) => !s.exportId);
  const wk = list.filter((s) => s.start >= startOfWeek());

  let h = topbar('#/', 'Bosses', `<button class="icon-btn" data-action="editBoss" data-id="${b.id}" aria-label="Edit boss">${I.pencil}</button>`);
  h += `<div class="profile-head">
    ${avatar(b, 'lg')}
    <div>
      <h1>${esc(b.name)}</h1>
      <div class="sub">${fmtRate(b.rate)}/hr${b.phone ? ' · ' + esc(b.phone) : ' · <span style="color:var(--orange)">no phone number yet</span>'}</div>
    </div>
  </div>`;

  // Clock card
  if (mine) {
    const onBreak = !!mine.breakStart;
    h += `<div class="card clock-wrap">
      <div class="status-pill ${onBreak ? 'break' : ''}">${onBreak ? 'On break' : 'Working'}</div>
      <div class="timer" data-live="clock" data-shift="${mine.id}"></div>
      <div class="timer-sub">
        <span data-live="earned" data-shift="${mine.id}"></span> so far · started ${fmtTime(mine.start)}
        ${onBreak ? `<br><span style="color:var(--orange)">Break: <span class="num" data-live="break" data-shift="${mine.id}"></span></span>` : ''}
        ${!onBreak && mine.breakMs ? `<br>${fmtDur(mine.breakMs)} of breaks` : ''}
      </div>
      <div class="doing">${mine.note ? esc(mine.note) : '<span class="sub">What are you working on?</span>'}
        <button data-action="editShift" data-id="${mine.id}">${mine.note ? 'Edit' : 'Add'}</button></div>
      <div class="btn-row">
        <button class="btn orange" data-action="toggleBreak">${onBreak ? I.play + 'End break' : I.coffee + 'Break'}</button>
        <button class="btn red" data-action="clockOut">${I.stop}Clock out</button>
      </div>
    </div>`;
  } else {
    h += `<div class="card clock-wrap">
      <button class="clock-btn" data-action="clockIn" data-id="${b.id}" ${other ? 'disabled' : ''}>Clock In<small>${fmtRate(b.rate)}/hr</small></button>
      <div class="clock-hint">${other ? `You're clocked in for ${esc(other.name)}. Clock out there first.` : 'Tap to start your shift'}</div>
    </div>`;
  }

  h += inboxBanners(b.id);
  h += outboxBanners(b.id);
  if (!hasPaidReply(b.id)) for (const x of pendingExports(b.id)) h += paymentBanner(b, x);

  // Stats
  h += `<div class="stats-grid">
    <div class="card owed"><div class="l">Owes you</div><div class="v num">${fmtMoney(sumEarned(unpaid))}</div><div class="s">${fmtHrs(sumWorked(unpaid))} unpaid</div></div>
    <div class="card"><div class="l">This week</div><div class="v num">${fmtHrs(sumWorked(wk))}</div><div class="s">${fmtMoney(sumEarned(wk))} made</div></div>
    <div class="card"><div class="l">Not sent yet</div><div class="v num">${fmtMoney(sumEarned(unsent))}</div><div class="s">${unsent.length} shift${unsent.length === 1 ? '' : 's'}</div></div>
    <div class="card"><div class="l">All time</div><div class="v num">${fmtMoney(sumEarned(done))}</div><div class="s">${fmtHrs(sumWorked(done))}</div></div>
  </div>`;

  h += `<div class="stack" style="margin-top:14px">
    <button class="btn primary" data-action="startExport" data-id="${b.id}">${I.msg}Text my hours to ${esc(firstName(b.name))}</button>
    <button class="btn" data-action="addShift" data-id="${b.id}">${I.plus}Add a shift by hand</button>
  </div>`;

  h += historyHtml(list);
  return h;
}

function historyHtml(list) {
  if (!list.length) {
    return '<h2>History</h2><div class="card"><div class="empty">No shifts yet. Tap Clock In to start tracking.</div></div>';
  }
  const thisWk = startOfWeek();
  const groups = new Map();
  for (const s of list) {
    const k = startOfWeek(s.start);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(s);
  }
  let h = '';
  for (const [k, items] of groups) {
    const label = k === thisWk ? 'This week' : k === addDays(thisWk, -7) ? 'Last week' : fmtRange(k, addDays(k, 6));
    h += `<h2>${label} · ${fmtHrs(sumWorked(items))} · ${fmtMoney(sumEarned(items))}</h2>
      <div class="card tight">${items.map(shiftItem).join('')}</div>`;
  }
  return h;
}

function shiftItem(s) {
  const d = new Date(s.start);
  const st = status(s);
  const br = breakTotal(s);
  const sub = [s.note ? esc(s.note) : '', br >= MIN ? `${fmtDur(br)} break` : ''].filter(Boolean).join(' · ') || '<i>No notes</i>';
  return `<button class="list-item" data-action="editShift" data-id="${s.id}">
    <div class="date-tile"><div class="d">${DAYS[d.getDay()]}</div><div class="n">${d.getDate()}</div></div>
    <div class="grow">
      <div class="t">${fmtTime(s.start)} – ${s.end != null ? fmtTime(s.end) : 'now'}</div>
      <div class="s">${sub}</div>
    </div>
    <div class="r">
      <div class="t">${st === 'active' ? `<span data-live="earned" data-shift="${s.id}"></span>` : fmtMoney(earned(s))}</div>
      <div class="sub" style="font-size:13px">${st === 'active' ? '' : fmtDur(worked(s))}</div>
      <span class="pill ${st}">${STATUS_LABEL[st]}</span>
    </div>
  </button>`;
}

/* ---------- Export ("text my hours") ---------- */
let exportUI = null;
function resetExportUI(bossId) {
  const wk = startOfWeek();
  exportUI = {
    bossId,
    range: 'unsent',
    from: toDateInput(addDays(wk, -7)),
    to: toDateInput(Date.now()),
    excluded: new Set(),
    text: '',
    edited: false,
  };
}

function exportCandidates(b) {
  const done = state.shifts.filter((s) => s.bossId === b.id && s.end != null);
  const wk = startOfWeek();
  let list;
  switch (exportUI.range) {
    case 'unpaid': list = done.filter((s) => !s.paidAt); break;
    case 'week': list = done.filter((s) => s.start >= wk); break;
    case 'lastweek': list = done.filter((s) => s.start >= addDays(wk, -7) && s.start < wk); break;
    case 'custom': {
      const from = fromInputs(exportUI.from);
      const to = addDays(fromInputs(exportUI.to), 1);
      list = done.filter((s) => s.start >= from && s.start < to);
      break;
    }
    default: list = done.filter((s) => !s.exportId && !s.paidAt);
  }
  return list.sort((a, c) => a.start - c.start);
}

function shiftLines(s) {
  const br = breakTotal(s);
  let line = `${fmtDay(s.start)}: ${fmtTime(s.start)}–${fmtTime(s.end)}`;
  if (br >= MIN) line += ` (${fmtDur(br)} break)`;
  line += ` = ${fmtDur(worked(s))}, ${fmtMoney(earned(s))}`;
  const out = [line];
  if (s.note && s.note.trim()) out.push(`   - ${s.note.trim().replace(/\s*\n\s*/g, '; ')}`);
  return out;
}

// Short text sent automatically when you clock out.
// `list` = shifts not sent yet (usually just the one you finished).
function buildClockOutMessage(b, list) {
  const lines = [`Hi ${firstName(b.name)}! I just clocked out.`, ''];
  for (const s of list) lines.push(...shiftLines(s));
  const earlier = state.shifts.filter((x) => x.bossId === b.id && x.end != null && !x.paidAt && x.exportId);
  const nowAmt = sumEarned(list);
  const earlierAmt = sumEarned(earlier);
  if (list.length > 1 || earlierAmt > 0) lines.push('');
  if (list.length > 1) lines.push(`Total: ${fmtDur(sumWorked(list))} = ${fmtMoney(nowAmt)}`);
  if (earlierAmt > 0) lines.push(`Plus ${fmtMoney(earlierAmt)} from before = ${fmtMoney(nowAmt + earlierAmt)} total owed`);
  lines.push('', "Reply PAID once you've paid. Thanks!");
  return lines.join('\n');
}

function buildMessage(b, list) {
  if (!list.length) return '';
  const lines = [`Hi ${firstName(b.name)}! Here are my hours for ${fmtRange(list[0].start, list[list.length - 1].start)}:`, ''];
  for (const s of list) lines.push(...shiftLines(s));
  const total = sumWorked(list);
  const rates = [...new Set(list.map((s) => Number(s.rate)))];
  lines.push('');
  const decimal = total % HOUR ? ` (${fmtHrs(total)})` : '';
  lines.push(`Total: ${fmtDur(total)}${decimal}${rates.length === 1 ? ` at ${fmtRate(rates[0])}/hr` : ''} = ${fmtMoney(sumEarned(list))}`);
  lines.push('');
  lines.push("Reply PAID once you've sent it. Thanks!");
  return lines.join('\n');
}

function viewExport(b) {
  if (!exportUI || exportUI.bossId !== b.id) resetExportUI(b.id);
  const all = exportCandidates(b);
  const chosen = all.filter((s) => !exportUI.excluded.has(s.id));
  if (!exportUI.edited) exportUI.text = buildMessage(b, chosen);

  const chips = [['unsent', 'Not sent yet'], ['week', 'This week'], ['lastweek', 'Last week'], ['unpaid', 'All unpaid'], ['custom', 'Pick dates']]
    .map(([k, l]) => `<button class="chip ${exportUI.range === k ? 'on' : ''}" data-action="exportRange" data-range="${k}">${l}</button>`)
    .join('');

  let h = topbar(`#/boss/${b.id}`, b.name);
  h += `<h1 style="margin-bottom:6px">Text my hours</h1><div class="sub" style="margin:0 4px 16px">to ${esc(b.name)}${b.phone ? ' · ' + esc(b.phone) : ''}</div>`;
  h += `<div class="chips">${chips}</div>`;

  if (exportUI.range === 'custom') {
    h += `<div class="field-row" style="margin-top:12px">
      <label class="field"><span>From</span><input class="input" type="date" value="${exportUI.from}" data-change="exportFrom"></label>
      <label class="field"><span>To</span><input class="input" type="date" value="${exportUI.to}" data-change="exportTo"></label>
    </div>`;
  }

  h += '<h2>Shifts to include</h2>';
  if (!all.length) {
    h += `<div class="card"><div class="empty">${exportUI.range === 'unsent' ? "You don't have any shifts you haven't sent yet. 🎉<br>Pick another range above to send older ones again." : 'No finished shifts in this range.'}</div></div>`;
  } else {
    h += `<div class="card tight">${all.map((s) => {
      const st = status(s);
      return `<label class="check-item">
        <input type="checkbox" ${exportUI.excluded.has(s.id) ? '' : 'checked'} data-change="exportToggle" data-id="${s.id}">
        <div class="grow">
          <div class="t">${fmtDay(s.start)} · ${fmtTime(s.start)}–${fmtTime(s.end)}</div>
          <div class="s">${fmtDur(worked(s))} · ${fmtMoney(earned(s))}${s.note ? ' · ' + esc(s.note) : ''}</div>
        </div>
        ${st !== 'unsent' ? `<span class="pill ${st}">${STATUS_LABEL[st]}</span>` : ''}
      </label>`;
    }).join('')}</div>`;
    h += `<div class="total-bar"><span class="sub">${chosen.length} shift${chosen.length === 1 ? '' : 's'} · ${fmtHrs(sumWorked(chosen))}</span><span class="v num">${fmtMoney(sumEarned(chosen))}</span></div>`;
  }

  if (chosen.length) {
    if (!b.phone) {
      h += `<h2>${esc(firstName(b.name))}'s phone number</h2>
        <input class="input" type="tel" inputmode="tel" placeholder="(555) 123-4567" data-change="exportPhone" autocomplete="off">
        <div class="hint" style="margin-top:6px">Saved for next time. You can also leave it blank and pick the contact in Messages.</div>`;
    }
    h += `<h2>Message ${exportUI.edited ? '· <button style="color:var(--c);font-size:13px;text-transform:uppercase;font-weight:600" data-action="exportResetText">Reset</button>' : ''}</h2>
      <textarea class="input big" id="msgText" rows="12">${esc(exportUI.text)}</textarea>
      <div class="hint" style="margin-top:8px">You can edit the text before sending.</div>
      <div class="stack">
        ${connected()
          ? `<button class="btn primary" data-action="exportServer">${I.send}Send to ${esc(firstName(b.name))}</button>
             <button class="btn" data-action="exportSms">${I.msg}Send from my number instead</button>`
          : `<button class="btn primary" data-action="exportSms">${I.msg}Open in Messages</button>`}
        <div class="btn-row" style="margin-top:10px">
          <button class="btn" data-action="exportShare">${I.share}Share…</button>
          <button class="btn" data-action="exportCopy">${I.copy}Copy</button>
        </div>
      </div>
      <div class="hint" style="margin-top:14px">${connected()
        ? `<b>Send</b> texts ${esc(firstName(b.name))} right away from your Punchcard number. When they reply PAID, you'll get a notification.`
        : 'Want one-tap sending? Turn on <b>Auto-texting</b> in Settings.'} After you send, these shifts show as <b>Waiting</b> until you mark them paid.</div>`;
  }
  return h;
}

function exportChosen(b) {
  return exportCandidates(b).filter((s) => !exportUI.excluded.has(s.id));
}

function markSent(b, list) {
  const x = { id: uid(), bossId: b.id, sentAt: Date.now(), shiftIds: list.map((s) => s.id), paidAt: null };
  const before = list.map((s) => [s, s.exportId]);
  for (const s of list) if (!s.paidAt) s.exportId = x.id;
  state.exports.push(x);
  pruneExports();
  save();
  const undo = () => {
    for (const [s, prev] of before) s.exportId = prev;
    state.exports = state.exports.filter((e) => e.id !== x.id);
    save();
    render();
  };
  undo.exportId = x.id;
  return undo;
}

// Un-mark shifts that were tied to a text that never went out.
function unmarkExport(exportId) {
  if (!exportId) return;
  for (const s of state.shifts) if (s.exportId === exportId && !s.paidAt) s.exportId = null;
  pruneExports();
}

// Drop sent-text records that no longer have any shifts pointing at them.
function pruneExports() {
  const used = new Set(state.shifts.map((s) => s.exportId).filter(Boolean));
  state.exports = state.exports.filter((x) => used.has(x.id));
}

function afterSent(b, list, undo) {
  go(`#/boss/${b.id}`);
  setTimeout(() => toast(`Marked ${list.length} shift${list.length === 1 ? '' : 's'} as sent`, 'Undo', undo), 300);
}

/* ---------- Texting server ---------- */
let token = localStorage.getItem(TOKEN_KEY);
let serverInfo = null; // { texting, push, from } once loaded
const connected = () => !!token;

async function api(path, { method = 'GET', body } = {}) {
  let res;
  try {
    res = await fetch('/api' + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store',
    });
  } catch (e) {
    throw Object.assign(new Error("You're offline"), { offline: true });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && path !== '/login') setToken(null);
    throw Object.assign(new Error(data.error || `Server error ${res.status}`), { status: res.status });
  }
  return data;
}

function setToken(t) {
  token = t || null;
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
  if (!token) serverInfo = null;
  // The notification handler (sw.js) can't read localStorage, so give it a copy.
  if ('caches' in window) {
    caches.open('punchcard-auth')
      .then((c) => (token ? c.put('/__token', new Response(token)) : c.delete('/__token')))
      .catch(() => {});
  }
}

async function loadServerInfo() {
  if (!token) return;
  try { serverInfo = await api('/status'); } catch (e) { /* offline */ }
}

// The server needs boss names + numbers to know who replied.
async function syncBosses() {
  if (!token) return;
  try {
    await api('/bosses', { method: 'POST', body: { bosses: state.bosses.map(({ id, name, phone }) => ({ id, name, phone })) } });
  } catch (e) { /* will retry next time */ }
}

function normPhone(p) {
  const raw = String(p || '').trim();
  const digits = raw.replace(/\D/g, '');
  if (!digits) return '';
  if (raw.startsWith('+')) return '+' + digits;
  if (digits.length === 10) return '+1' + digits;
  return '+' + digits;
}

function queueText(b, body, { delay = 0, exportId = null } = {}) {
  const now = Date.now();
  const msg = { id: uid(), bossId: b.id, to: b.phone, body, at: now, sendAfter: now + delay, exportId, error: null };
  state.outbox.push(msg);
  save();
  flushOutbox();
  return msg;
}

function dropQueued(id, { unmark = true } = {}) {
  const msg = state.outbox.find((m) => m.id === id);
  if (!msg) return false;
  state.outbox = state.outbox.filter((m) => m.id !== id);
  if (unmark) unmarkExport(msg.exportId);
  save();
  return true;
}

let flushing = false;
let flushTimer = null;
async function flushOutbox() {
  if (flushing || !token) return;
  flushing = true;
  clearTimeout(flushTimer);
  let changed = false;
  try {
    for (const msg of [...state.outbox]) {
      if (msg.sendAfter > Date.now()) continue;
      if (!state.outbox.includes(msg)) continue; // cancelled meanwhile
      try {
        await api('/send', { method: 'POST', body: { id: msg.id, to: msg.to, body: msg.body } });
        state.outbox = state.outbox.filter((m) => m.id !== msg.id);
        changed = true;
        const b = bossById(msg.bossId);
        toast(`Texted ${b ? firstName(b.name) : 'your boss'} ✓`);
      } catch (e) {
        if (e.offline) break;
        msg.error = e.message;
        changed = true;
      }
    }
  } finally {
    flushing = false;
    if (changed) { save(); renderSoft(); }
    const next = state.outbox.filter((m) => !m.error && m.sendAfter > Date.now()).map((m) => m.sendAfter);
    if (next.length) flushTimer = setTimeout(flushOutbox, Math.min(...next) - Date.now() + 50);
  }
}

async function syncInbox() {
  if (!token) return;
  try {
    if (state.ackQueue.length) {
      await api('/inbox/ack', { method: 'POST', body: { ids: state.ackQueue } });
      state.ackQueue = [];
      save();
    }
    const { inbox } = await api('/inbox');
    const next = (inbox || []).filter((m) => !state.ackQueue.includes(m.id));
    if (JSON.stringify(next) !== JSON.stringify(state.inbox)) {
      state.inbox = next;
      save();
      renderSoft();
    }
  } catch (e) { /* offline */ }
}

function ackInbox(ids) {
  state.inbox = state.inbox.filter((m) => !ids.includes(m.id));
  state.ackQueue.push(...ids);
  save();
  render();
  syncInbox();
}

const bossForMsg = (m) => bossById(m.bossId) || state.bosses.find((b) => b.phone && normPhone(b.phone) === m.from);

// What a "PAID" reply should mark as paid: shifts already sent, or else everything unpaid.
function paidTarget(b) {
  const done = state.shifts.filter((s) => s.bossId === b.id && s.end != null && !s.paidAt);
  const waiting = done.filter((s) => s.exportId);
  return waiting.length ? waiting : done;
}

function inboxBanners(bossId) {
  return state.inbox
    .filter((m) => !bossId || (bossForMsg(m) || {}).id === bossId)
    .map((m) => {
      const b = bossForMsg(m);
      const name = b ? firstName(b.name) : m.name;
      if (m.paid) {
        const owed = b ? paidTarget(b) : [];
        return `<div class="banner" style="--c:var(--green)">
          <div class="grow">
            <div class="t">💵 ${esc(name)} says you got paid</div>
            <div class="s">“${esc(m.body)}”${owed.length ? ` · mark ${fmtMoney(sumEarned(owed))} as paid?` : ''}</div>
          </div>
          <div class="banner-btns">
            ${owed.length ? `<button class="btn sm primary" data-action="confirmInboxPaid" data-id="${m.id}">Yes, paid</button>` : ''}
            <button class="btn sm" data-action="ackInbox" data-id="${m.id}">${owed.length ? 'Not yet' : 'OK'}</button>
          </div>
        </div>`;
      }
      return `<div class="banner" style="--c:${b ? b.color : 'var(--blue)'}">
        <div class="grow"><div class="t">💬 ${esc(name)} replied</div><div class="s">“${esc(m.body)}”</div></div>
        <button class="btn sm" data-action="ackInbox" data-id="${m.id}">OK</button>
      </div>`;
    })
    .join('');
}

function outboxBanners(bossId) {
  return state.outbox
    .filter((m) => !bossId || m.bossId === bossId)
    .map((m) => {
      const b = bossById(m.bossId);
      const name = esc(b ? firstName(b.name) : 'your boss');
      if (m.error) {
        return `<div class="banner" style="--c:var(--red)">
          <div class="grow"><div class="t">Text to ${name} didn't send</div><div class="s">${esc(m.error)}</div></div>
          <div class="banner-btns">
            <button class="btn sm primary" data-action="retryText" data-id="${m.id}">Retry</button>
            <button class="btn sm" data-action="deleteText" data-id="${m.id}">Delete</button>
          </div>
        </div>`;
      }
      const waiting = m.sendAfter > Date.now();
      const label = waiting ? `Texting ${name} in a few seconds…` : navigator.onLine ? `Sending text to ${name}…` : `Text to ${name} will send when you're back online`;
      return `<div class="banner" style="--c:var(--blue)">
        <div class="grow"><div class="t">${label}</div></div>
        ${waiting || !navigator.onLine ? `<button class="btn sm" data-action="deleteText" data-id="${m.id}">Cancel</button>` : ''}
      </div>`;
    })
    .join('');
}

const hasPaidReply = (bossId) => state.inbox.some((m) => m.paid && (bossForMsg(m) || {}).id === bossId);

function b64uToBytes(s) {
  const padded = s + '='.repeat((4 - (s.length % 4)) % 4);
  const bin = atob(padded.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function serverSettingsHtml() {
  if (!connected()) {
    return `<h2>Auto-texting</h2><div class="card">
      <div class="sub" style="margin-bottom:12px">Sign in to your Punchcard server to text bosses with one tap, text them automatically when you clock out, and get a notification when they reply PAID.</div>
      <form data-form="login">
        <input class="input" type="password" name="password" placeholder="Server password" autocomplete="current-password" required>
        <button class="btn primary" style="margin-top:10px" type="submit">Sign in</button>
      </form>
    </div>`;
  }
  const s = serverInfo;
  const texting = !s ? 'Checking…' : s.texting ? `Ready · texts come from ${esc(s.from)}` : '<span style="color:var(--orange)">Not set up yet. Add your Twilio keys to the server.</span>';
  return `<h2>Auto-texting</h2><div class="card">
    <div class="sub" style="margin-bottom:12px"><b style="color:var(--text)">Signed in ✓</b><br>Texting: ${texting}<br>Notifications: ${state.pushOn ? 'On' : 'Off'}</div>
    <div class="stack">
      ${state.pushOn
        ? '<button class="btn" data-action="testPush">Send a test notification</button>'
        : `<button class="btn primary" style="--c:var(--blue)" data-action="enablePush">${I.bell}Turn on notifications</button>`}
      <button class="btn danger" data-action="signOut">Sign out</button>
    </div>
  </div>`;
}

// Re-render without yanking away something you're in the middle of.
function renderSoft() {
  if (sheetRoot.innerHTML) return;
  if (document.activeElement && document.activeElement.id === 'msgText') return;
  render();
}

/* ---------- Settings ---------- */
function viewSettings() {
  let h = topbar('#/', 'Bosses');
  h += '<h1>Settings</h1>';
  h += '<h2>Your bosses</h2><div class="card tight">';
  h += state.bosses.map((b) => `<button class="list-item" data-action="editBoss" data-id="${b.id}">
      ${avatar(b)}
      <div class="grow"><div class="t">${esc(b.name)}</div><div class="s">${b.phone ? esc(b.phone) : 'No phone number'} · ${fmtRate(b.rate)}/hr</div></div>
      <span style="color:var(--muted)">${I.chev}</span>
    </button>`).join('');
  h += '</div>';

  h += serverSettingsHtml();
  h += `<div class="card tight" style="margin-top:12px">
    <button class="list-item" data-action="nav" data-to="#/help">
      <div class="avatar" style="--c:var(--orange)">${I.bell}</div>
      <div class="grow"><div class="t">How PAID replies work</div><div class="s">And how to get pinged for texts from your own number</div></div>
      <span style="color:var(--muted)">${I.chev}</span>
    </button></div>`;

  h += `<h2>Backup</h2><div class="card">
    <div class="sub" style="margin-bottom:12px">Your hours are only saved on this phone. Save a backup file now and then (to Files or iCloud Drive) so you don't lose them if your phone is lost or reset.<br><br>Last backup: <b>${state.lastBackupAt ? fmtMonthDay(state.lastBackupAt) + ', ' + new Date(state.lastBackupAt).getFullYear() : 'never'}</b></div>
    <div class="stack">
      <button class="btn primary" style="--c:var(--blue)" data-action="backup">Save backup file</button>
      <label class="btn">Restore from backup<input type="file" accept="application/json,.json" data-change="restore" hidden></label>
    </div>
  </div>`;

  h += `<h2>Danger zone</h2><button class="btn danger" data-action="eraseAll">Erase all data</button>`;
  h += `<div class="foot">Punchcard v${APP_VERSION} · works offline</div>`;
  return h;
}

function viewHelp() {
  const names = state.bosses.map((b) => esc(firstName(b.name)));
  const b0 = names[0] || 'Mike';
  let h = topbar('#/settings', 'Settings');
  h += '<h1 style="font-size:30px">Get pinged when you\'re paid</h1>';
  h += `<h2>Texts sent with Punchcard's Send button</h2>
  <div class="card" style="--c:var(--green)">
    <p style="margin:0">These come from your Punchcard number and end with <span class="code-ish">Reply PAID once you've paid</span>. When ${b0} replies, Punchcard gets the reply, your phone gets a notification, and you'll see <b>"${b0} says you got paid"</b> in the app. Tap <b>Yes, paid</b> to mark those shifts paid. Any other reply shows up in the app too, so you never miss one.</p>
    <p style="margin-bottom:0">${connected() ? (state.pushOn ? 'Notifications are <b>on</b>. ✓' : 'Turn on notifications in <b>Settings → Auto-texting</b>.') : 'Sign in under <b>Settings → Auto-texting</b> to use this.'}</p>
  </div>
  <h2>Texts sent from your own number</h2>
  <div class="card" style="--c:var(--orange)">
    <p style="margin-top:0">If you use <b>Send from my number</b>, the reply goes to your own Messages app, which Punchcard can't read. The free <b>Shortcuts</b> app can watch for it instead.</p>
    <p style="margin-bottom:0">Set it up once for each boss:</p>
  </div>
  <div class="card" style="--c:var(--orange)">
    <ol class="steps">
      <li>Open the <b>Shortcuts</b> app and tap <b>Automation</b> at the bottom.</li>
      <li>Tap <b>+</b> (or <b>New Automation</b>) and choose <b>Message</b>.</li>
      <li>Tap <b>Sender</b> and pick <b>${b0}</b>. Tap <b>Message Contains</b> and type <span class="code-ish">paid</span>.</li>
      <li>Choose <b>Run Immediately</b>, then tap <b>Next</b>.</li>
      <li>Tap <b>New Blank Automation</b>, then <b>Add Action</b>. Search for <b>Show Notification</b> and tap it.</li>
      <li>Change the notification text to <span class="code-ish">${b0} says you got paid 💵 Open Punchcard to confirm</span>, then tap <b>Done</b>.</li>
      <li>Do the same thing for ${names[1] ? `<b>${names[1]}</b>` : 'your other boss'}.</li>
    </ol>
  </div>
  <div class="card">
    <p style="margin:0"><b>When the notification shows up:</b> open Punchcard. You'll see <b>"Did ${b0} pay you?"</b> at the top. Tap <b>Yes, paid</b> and those shifts get marked paid. You always confirm it yourself, so a text like "haven't paid yet" can't mark anything paid by mistake.</p>
  </div>`;
  return h;
}

/* ---------- Bottom sheets ---------- */
const sheetRoot = document.getElementById('sheet-root');

function openSheet(title, body, color) {
  sheetRoot.innerHTML = `<div class="sheet-backdrop" data-action="closeSheetBg">
    <div class="sheet" style="${color ? `--c:${color}` : ''}">
      <div class="grab"></div>
      <div class="sheet-head"><h3>${title}</h3><button type="button" data-action="closeSheet">Cancel</button></div>
      ${body}
    </div>
  </div>`;
}
function closeSheet() { sheetRoot.innerHTML = ''; }

function clockInSheet(b) {
  openSheet(`Clock in for ${esc(b.name)}`, `<form data-form="clockIn" data-boss="${b.id}">
    <label class="field"><span>What are you doing? (optional)</span>
      <textarea class="input" name="note" rows="2" placeholder="e.g. Mowing and edging the front yard"></textarea></label>
    <label class="field"><span>Hourly rate for this shift</span>
      <div class="money-input"><input class="input" type="number" inputmode="decimal" step="0.01" min="0" name="rate" value="${b.rate}"></div></label>
    <button class="btn primary" type="submit">${I.play}Start shift</button>
  </form>`, b.color);
}

function shiftSheet(s, bossId) {
  const isNew = !s;
  const b = bossById(s ? s.bossId : bossId);
  const active = !!s && s.end == null;
  const today = Date.now();
  const start = s ? s.start : atTime(today, 9, 0);
  const end = s && s.end != null ? s.end : atTime(today, 17, 0);
  const brMin = s ? Math.round((active ? s.breakMs || 0 : breakTotal(s)) / MIN) : 0;
  const st = s ? status(s) : 'unsent';

  let body = `<form data-form="saveShift" data-id="${s ? s.id : ''}" data-boss="${b.id}">
    <label class="field"><span>Date</span><input class="input" type="date" name="date" value="${toDateInput(start)}" required></label>
    <div class="field-row">
      <label class="field"><span>Start</span><input class="input" type="time" name="start" value="${toTimeInput(start)}" required></label>
      ${active
        ? '<label class="field"><span>End</span><input class="input" value="Still working" disabled></label>'
        : `<label class="field"><span>End</span><input class="input" type="time" name="end" value="${toTimeInput(end)}" required></label>`}
    </div>
    <div class="field-row">
      <label class="field"><span>${active ? 'Breaks so far (min)' : 'Unpaid break (min)'}</span>
        <input class="input" type="number" inputmode="numeric" min="0" step="1" name="breakMin" value="${brMin}"></label>
      <label class="field"><span>Hourly rate</span>
        <div class="money-input"><input class="input" type="number" inputmode="decimal" step="0.01" min="0" name="rate" value="${s ? s.rate : b.rate}" required></div></label>
    </div>
    <label class="field"><span>What you did</span>
      <textarea class="input" name="note" rows="2" placeholder="e.g. Fence repair, hauled brush">${esc(s ? s.note : '')}</textarea></label>
    <button class="btn primary" type="submit">${isNew ? 'Add shift' : 'Save'}</button>`;

  if (!isNew) {
    body += '<div class="stack" style="margin-top:10px">';
    if (!active) {
      body += st === 'paid'
        ? `<button type="button" class="btn" data-action="setPaid" data-id="${s.id}" data-val="0">Mark as not paid</button>`
        : `<button type="button" class="btn" style="color:var(--green)" data-action="setPaid" data-id="${s.id}" data-val="1">${I.check}Mark as paid</button>`;
    }
    body += `<button type="button" class="btn danger" data-action="deleteShift" data-id="${s.id}">Delete shift</button></div>`;
    if (!active) {
      const label = { unsent: 'Not sent to your boss yet', sent: 'Sent, waiting on payment', paid: `Paid ${fmtMonthDay(s.paidAt)}` }[st];
      body += `<div class="hint" style="margin-top:12px;text-align:center">${label}</div>`;
    }
  }
  body += '</form>';
  openSheet(isNew ? 'Add shift' : active ? 'Current shift' : 'Edit shift', body, b.color);
}

function bossSheet(b) {
  openSheet(b.configured ? 'Edit boss' : `Set up ${esc(b.name)}`, `<form data-form="saveBoss" data-id="${b.id}">
    <label class="field"><span>Name</span><input class="input" name="name" value="${b.configured ? esc(b.name) : ''}" placeholder="e.g. Mike" required autocomplete="off"></label>
    <label class="field"><span>Phone number (for texting your hours)</span><input class="input" type="tel" inputmode="tel" name="phone" value="${esc(b.phone)}" placeholder="(555) 123-4567" autocomplete="off"></label>
    <label class="field"><span>Usual hourly rate</span>
      <div class="money-input"><input class="input" type="number" inputmode="decimal" step="0.01" min="0" name="rate" value="${b.rate}" required></div></label>
    <div class="hint">New shifts start at this rate. To change the rate for one shift, tap that shift.</div>
    <div class="card tight" style="background:var(--card-2);margin-bottom:14px">
      <label class="check-item">
        <input type="checkbox" name="autoText" ${b.autoText ? 'checked' : ''}>
        <div class="grow"><div class="t">Text them when I clock out</div>
        <div class="s">${connected() ? 'Sends a summary of the shift automatically' : 'Needs Auto-texting (Settings)'}</div></div>
      </label>
    </div>
    <div class="field"><span>Color</span>
      <div class="swatches">${COLORS.map((c) => `<button type="button" class="swatch ${c === b.color ? 'on' : ''}" style="--sw:${c}" data-action="pickColor" data-color="${c}" aria-label="Color ${c}"></button>`).join('')}</div>
      <input type="hidden" name="color" value="${b.color}">
    </div>
    <button class="btn primary" type="submit" style="margin-top:8px">Save</button>
  </form>`, b.color);
}

/* ---------- Toast ---------- */
const toastRoot = document.getElementById('toast-root');
let toastTimer;
function toast(msg, actionLabel, actionFn, ms = 5000) {
  toastRoot.innerHTML = `<div class="toast"><span>${esc(msg)}</span>${actionLabel ? `<button type="button">${esc(actionLabel)}</button>` : ''}</div>`;
  if (actionLabel) {
    toastRoot.querySelector('button').onclick = () => { toastRoot.innerHTML = ''; actionFn(); };
  }
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastRoot.innerHTML = ''; }, ms);
}

/* ---------- Click actions ---------- */
const actions = {
  nav: (el) => go(el.dataset.to),
  closeSheet: () => closeSheet(),
  closeSheetBg: () => closeSheet(),
  hideInstallHint: () => { state.hideInstallHint = true; save(); render(); },

  clockIn: (el) => {
    if (activeShift()) return;
    clockInSheet(bossById(el.dataset.id));
  },

  toggleBreak: () => {
    const s = activeShift();
    if (!s) return;
    const now = Date.now();
    if (s.breakStart) {
      s.breakMs = (s.breakMs || 0) + (now - s.breakStart);
      s.breakStart = null;
    } else {
      s.breakStart = now;
    }
    save();
    render();
  },

  clockOut: () => {
    const s = activeShift();
    if (!s) return;
    const prev = { end: s.end, breakMs: s.breakMs, breakStart: s.breakStart };
    const now = Date.now();
    if (s.breakStart) {
      s.breakMs = (s.breakMs || 0) + (now - s.breakStart);
      s.breakStart = null;
    }
    s.end = now;

    // Auto-text the boss (after a short delay, so Undo can still stop it).
    const b = bossById(s.bossId);
    let msg = null;
    let undoSent = null;
    if (connected() && b.autoText && b.phone) {
      const unsent = state.shifts
        .filter((x) => x.bossId === b.id && x.end != null && !x.paidAt && !x.exportId)
        .sort((a, c) => a.start - c.start);
      const body = buildClockOutMessage(b, unsent);
      undoSent = markSent(b, unsent);
      msg = queueText(b, body, { delay: SEND_DELAY, exportId: undoSent.exportId });
    }
    save();
    render();
    toast(`Shift saved: ${fmtDur(worked(s))} · ${fmtMoney(earned(s))}${msg ? ` · texting ${firstName(b.name)}` : ''}`, 'Undo', () => {
      const stopped = msg ? dropQueued(msg.id) : false;
      if (undoSent && stopped) undoSent();
      Object.assign(s, prev);
      save();
      render();
      if (msg && !stopped) toast('Shift reopened, but the text already went out');
    }, msg ? SEND_DELAY : 5000);
  },

  exportServer: () => {
    const b = bossById(exportUI.bossId);
    const list = exportChosen(b);
    if (!list.length) return;
    if (!b.phone) { toast(`Add ${firstName(b.name)}'s phone number first`); return; }
    const text = document.getElementById('msgText').value;
    const undo = markSent(b, list);
    queueText(b, text, { exportId: undo.exportId });
    go(`#/boss/${b.id}`);
  },

  retryText: (el) => {
    const msg = state.outbox.find((m) => m.id === el.dataset.id);
    if (!msg) return;
    msg.error = null;
    msg.sendAfter = 0;
    const b = bossById(msg.bossId);
    if (b && b.phone) msg.to = b.phone; // pick up a fixed number
    save();
    render();
    flushOutbox();
  },

  deleteText: (el) => {
    dropQueued(el.dataset.id);
    render();
    toast('Text cancelled');
  },

  ackInbox: (el) => ackInbox([el.dataset.id]),

  confirmInboxPaid: (el) => {
    const m = state.inbox.find((x) => x.id === el.dataset.id);
    const b = m && bossForMsg(m);
    if (!b) return;
    const list = paidTarget(b);
    const now = Date.now();
    list.forEach((s) => { s.paidAt = now; });
    const touched = state.exports.filter((x) => x.bossId === b.id && !x.paidAt);
    touched.forEach((x) => {
      if (!state.shifts.some((s) => s.exportId === x.id && !s.paidAt)) x.paidAt = now;
    });
    // Clear every PAID reply from this boss, not just this one.
    const ids = state.inbox.filter((x) => x.paid && (bossForMsg(x) || {}).id === b.id).map((x) => x.id);
    ackInbox(ids);
    toast(`Marked ${fmtMoney(sumEarned(list))} as paid 🎉`);
  },

  enablePush: async () => {
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
      toast(isIOS && !isStandalone ? 'Open Punchcard from your home screen first, then try again' : "Notifications aren't supported here");
      return;
    }
    try {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') {
        toast('Notifications are blocked. Turn them on in iPhone Settings → Notifications → Punchcard');
        return;
      }
      const { key } = await api('/push/key');
      if (!key) { toast("The server's notification key isn't set up"); return; }
      const reg = await navigator.serviceWorker.ready;
      let sub = await reg.pushManager.getSubscription();
      if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uToBytes(key) });
      await api('/push/subscribe', { method: 'POST', body: sub.toJSON() });
      state.pushOn = true;
      save();
      render();
      toast('Notifications on ✓');
    } catch (e) {
      toast("Couldn't turn on notifications: " + e.message);
    }
  },

  testPush: async () => {
    try {
      const r = await api('/push/test', { method: 'POST' });
      toast(r.sent ? 'Test sent. It should pop up in a few seconds.' : 'No phone is signed up for notifications. Tap Turn on notifications again.');
      if (!r.sent && !r.devices) { state.pushOn = false; save(); render(); }
    } catch (e) {
      toast(e.message);
    }
  },

  signOut: () => {
    if (!confirm('Sign out of auto-texting on this phone? Your hours stay saved.')) return;
    setToken(null);
    state.pushOn = false;
    save();
    render();
  },

  editShift: (el) => shiftSheet(shiftById(el.dataset.id)),
  addShift: (el) => shiftSheet(null, el.dataset.id),

  setPaid: (el) => {
    const s = shiftById(el.dataset.id);
    s.paidAt = el.dataset.val === '1' ? Date.now() : null;
    if (!s.paidAt && s.exportId) {
      const x = state.exports.find((e) => e.id === s.exportId);
      if (x) x.paidAt = null;
    }
    save();
    closeSheet();
    render();
    toast(s.paidAt ? 'Marked as paid' : 'Marked as not paid');
  },

  deleteShift: (el) => {
    const s = shiftById(el.dataset.id);
    if (!s) return;
    const idx = state.shifts.indexOf(s);
    state.shifts.splice(idx, 1);
    save();
    closeSheet();
    render();
    toast('Shift deleted', 'Undo', () => {
      state.shifts.splice(idx, 0, s);
      save();
      render();
    });
  },

  editBoss: (el) => bossSheet(bossById(el.dataset.id)),

  pickColor: (el) => {
    const form = el.closest('form');
    form.querySelectorAll('.swatch').forEach((x) => x.classList.toggle('on', x === el));
    form.elements.color.value = el.dataset.color;
    el.closest('.sheet').style.setProperty('--c', el.dataset.color);
  },

  markExportPaid: (el) => {
    const x = state.exports.find((e) => e.id === el.dataset.id);
    if (!x) return;
    const now = Date.now();
    const list = state.shifts.filter((s) => s.exportId === x.id && !s.paidAt);
    const amount = sumEarned(list);
    list.forEach((s) => { s.paidAt = now; });
    x.paidAt = now;
    save();
    render();
    toast(`Marked ${fmtMoney(amount)} as paid 🎉`, 'Undo', () => {
      list.forEach((s) => { s.paidAt = null; });
      x.paidAt = null;
      save();
      render();
    });
  },

  startExport: (el) => {
    resetExportUI(el.dataset.id);
    go(`#/export/${el.dataset.id}`);
  },
  exportRange: (el) => {
    exportUI.range = el.dataset.range;
    exportUI.excluded.clear();
    exportUI.edited = false;
    render();
  },
  exportResetText: () => { exportUI.edited = false; render(); },

  exportSms: () => {
    const b = bossById(exportUI.bossId);
    const list = exportChosen(b);
    if (!list.length) return;
    const text = document.getElementById('msgText').value;
    const phone = (b.phone || '').replace(/[^\d+]/g, '');
    const link = `sms:${phone}${isIOS ? '&' : '?'}body=${encodeURIComponent(text)}`;
    const undo = markSent(b, list);
    window.location.href = link;
    setTimeout(() => afterSent(b, list, undo), 600);
  },

  exportShare: async () => {
    const b = bossById(exportUI.bossId);
    const list = exportChosen(b);
    const text = document.getElementById('msgText').value;
    if (!navigator.share) { toast("Sharing isn't available here. Use Copy instead."); return; }
    try {
      await navigator.share({ text });
      afterSent(b, list, markSent(b, list));
    } catch (e) { /* cancelled */ }
  },

  exportCopy: async () => {
    const b = bossById(exportUI.bossId);
    const list = exportChosen(b);
    const ta = document.getElementById('msgText');
    try {
      await navigator.clipboard.writeText(ta.value);
    } catch (e) {
      ta.select();
      document.execCommand('copy');
    }
    toast('Copied! Mark these shifts as sent?', 'Mark sent', () => afterSent(b, list, markSent(b, list)), 8000);
  },

  backup: async () => {
    const data = JSON.stringify({ app: 'shift-tracker', savedAt: Date.now(), state }, null, 2);
    const name = `punchcard-backup-${toDateInput(Date.now())}.json`;
    const file = new File([data], name, { type: 'application/json' });
    const done = () => { state.lastBackupAt = Date.now(); save(); render(); toast('Backup saved'); };
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: 'Punchcard backup' }); done(); } catch (e) { /* cancelled */ }
      return;
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(file);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    done();
  },

  eraseAll: () => {
    if (!confirm('Erase ALL bosses, shifts and payment history from this phone?')) return;
    if (!confirm('Are you sure? This cannot be undone unless you have a backup file.')) return;
    state = defaultState();
    save();
    go('#/');
    render();
    toast('All data erased');
  },
};

/* ---------- Form submits ---------- */
const forms = {
  clockIn: (f, data) => {
    if (activeShift()) { closeSheet(); return; }
    const b = bossById(f.dataset.boss);
    const rate = parseFloat(data.get('rate'));
    state.shifts.push({
      id: uid(),
      bossId: b.id,
      start: Date.now(),
      end: null,
      breakMs: 0,
      breakStart: null,
      note: String(data.get('note') || '').trim(),
      rate: Number.isFinite(rate) && rate >= 0 ? rate : b.rate,
      exportId: null,
      paidAt: null,
    });
    save();
    closeSheet();
    render();
    toast(`Clocked in for ${b.name}`);
  },

  saveShift: (f, data) => {
    const b = bossById(f.dataset.boss);
    const existing = f.dataset.id ? shiftById(f.dataset.id) : null;
    const active = existing && existing.end == null;
    const date = data.get('date');
    const start = fromInputs(date, data.get('start'));
    let end = null;
    if (!active) {
      end = fromInputs(date, data.get('end'));
      if (end <= start) end = addDays(end, 1); // went past midnight
    }
    const breakMs = Math.max(0, parseInt(data.get('breakMin'), 10) || 0) * MIN;
    const rate = parseFloat(data.get('rate'));
    const now = Date.now();

    if (active && start > now) return toast("Start time can't be in the future");
    if (!active && breakMs >= end - start) return toast('Break is longer than the shift');
    if (!Number.isFinite(rate) || rate < 0) return toast('Enter an hourly rate');

    const fields = { start, breakMs, rate, note: String(data.get('note') || '').trim() };
    if (existing) {
      Object.assign(existing, fields);
      if (!active) { existing.end = end; existing.breakStart = null; }
    } else {
      state.shifts.push({ id: uid(), bossId: b.id, end, breakStart: null, exportId: null, paidAt: null, ...fields });
    }
    save();
    closeSheet();
    render();
    toast(existing ? 'Shift updated' : 'Shift added');
  },

  saveBoss: (f, data) => {
    const b = bossById(f.dataset.id);
    const rate = parseFloat(data.get('rate'));
    b.name = String(data.get('name') || '').trim() || b.name;
    b.phone = String(data.get('phone') || '').trim();
    b.rate = Number.isFinite(rate) && rate >= 0 ? rate : DEFAULT_RATE;
    b.color = data.get('color') || b.color;
    b.autoText = data.get('autoText') === 'on';
    b.configured = true;
    save();
    closeSheet();
    render();
    toast('Saved');
    syncBosses();
  },

  login: async (f, data) => {
    const btn = f.querySelector('button[type="submit"]');
    btn.disabled = true;
    try {
      const { token: t } = await api('/login', { method: 'POST', body: { password: data.get('password') } });
      setToken(t);
      await loadServerInfo();
      syncBosses();
      syncInbox();
      flushOutbox();
      render();
      toast('Signed in ✓');
    } catch (e) {
      btn.disabled = false;
      toast(e.offline ? "Can't reach the server. Are you online?" : e.message);
    }
  },
};

/* ---------- Change handlers ---------- */
const changes = {
  exportToggle: (el) => {
    if (el.checked) exportUI.excluded.delete(el.dataset.id);
    else exportUI.excluded.add(el.dataset.id);
    exportUI.edited = false;
    render();
  },
  exportFrom: (el) => { if (el.value) { exportUI.from = el.value; exportUI.edited = false; render(); } },
  exportTo: (el) => { if (el.value) { exportUI.to = el.value; exportUI.edited = false; render(); } },
  exportPhone: (el) => {
    const b = bossById(exportUI.bossId);
    b.phone = el.value.trim();
    save();
  },
  restore: (el) => {
    const file = el.files && el.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(reader.result);
        const s = parsed.state || parsed;
        if (!Array.isArray(s.bosses) || !Array.isArray(s.shifts)) throw new Error('bad file');
        const when = parsed.savedAt ? ` from ${fmtMonthDay(parsed.savedAt)}` : '';
        if (!confirm(`Replace everything on this phone with the backup${when}? (${s.shifts.length} shifts)`)) return;
        state = Object.assign(defaultState(), s);
        save();
        render();
        toast('Backup restored');
      } catch (e) {
        toast("That file isn't a Punchcard backup");
      }
    };
    reader.readAsText(file);
    el.value = '';
  },
};

/* ---------- Event wiring ---------- */
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-action]');
  if (!el) return;
  if (el.dataset.action === 'closeSheetBg' && e.target !== el) return;
  const fn = actions[el.dataset.action];
  if (!fn) return;
  e.preventDefault();
  fn(el, e);
});

document.addEventListener('submit', (e) => {
  const f = e.target.closest('form[data-form]');
  if (!f) return;
  e.preventDefault();
  forms[f.dataset.form](f, new FormData(f));
});

document.addEventListener('change', (e) => {
  const el = e.target.closest('[data-change]');
  if (el && changes[el.dataset.change]) changes[el.dataset.change](el);
});

document.addEventListener('input', (e) => {
  if (e.target.id === 'msgText' && exportUI) {
    exportUI.text = e.target.value;
    exportUI.edited = true;
  }
});

/* ---------- Live timer ---------- */
function tick() {
  const now = Date.now();
  document.querySelectorAll('[data-live]').forEach((el) => {
    const s = shiftById(el.dataset.shift);
    if (!s || s.end != null) return;
    if (el.dataset.live === 'clock') el.textContent = fmtClock(liveWorked(s, now));
    else if (el.dataset.live === 'earned') el.textContent = fmtMoney((liveWorked(s, now) / HOUR) * s.rate);
    else if (el.dataset.live === 'break' && s.breakStart) el.textContent = fmtClock(now - s.breakStart);
  });
}
setInterval(tick, 1000);

// Refresh totals when you come back to the app (e.g. a new week started).
// Also send queued texts and check for boss replies.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (!sheetRoot.innerHTML && route().name !== 'export') render();
  flushOutbox();
  syncInbox();
});
window.addEventListener('online', () => { flushOutbox(); syncInbox(); renderSoft(); });
window.addEventListener('offline', () => renderSoft());
// While the app is open, check for replies every minute.
setInterval(() => { if (document.visibilityState === 'visible') syncInbox(); }, 60000);

/* ---------- Offline support ---------- */
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
  // Tapping a notification while the app is open: refresh replies.
  navigator.serviceWorker.addEventListener('message', (e) => { if (e.data === 'inbox') syncInbox(); });
}

render();
if (token) {
  setToken(token); // refresh the copy the notification handler uses
  loadServerInfo().then(renderSoft);
  syncBosses();
  syncInbox();
  flushOutbox();
}
