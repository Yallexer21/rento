'use strict';
// Аккаунты игроков: ник + пароль (хранится только хэш scrypt), монеты, инвентарь, надетые предметы.
// Хранилище: облачная база Supabase (если заданы SUPABASE_URL и SUPABASE_KEY) или файл data/accounts.json.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CASES = JSON.parse(fs.readFileSync(path.join(__dirname, 'config', 'cases.json'), 'utf8'));
// пробелы и переносы строк, случайно вставленные вместе с ключом, убираем
const SB_URL = String(process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
const SB_KEY = String(process.env.SUPABASE_KEY || '').replace(/\s+/g, '');
// новые ключи Supabase (sb_secret_…) передаются только в заголовке apikey, старые (JWT) — ещё и как Bearer
function sbHeaders(extra = {}) {
  const h = Object.assign({ apikey: SB_KEY }, extra);
  if (!SB_KEY.startsWith('sb_')) h.Authorization = `Bearer ${SB_KEY}`;
  return h;
}
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const FILE = path.join(DATA_DIR, 'accounts.json');

const cache = new Map();      // ник (в нижнем регистре) -> аккаунт
const sessions = new Map();   // токен сессии -> ник
let fileLoaded = false;

function key(nick) { return String(nick || '').trim().toLowerCase(); }
function hashPass(pass, salt) { return crypto.scryptSync(String(pass), salt, 32).toString('hex'); }

// ---------- хранилище ----------
function loadFile() {
  if (fileLoaded) return;
  fileLoaded = true;
  try {
    const all = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    for (const a of all) { cache.set(key(a.nick), a); for (const s of a.sessions || []) sessions.set(s, key(a.nick)); }
  } catch (e) { /* файла ещё нет */ }
}
let saveTimer = null;
function saveFileSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(FILE + '.tmp', JSON.stringify([...cache.values()]));
      fs.renameSync(FILE + '.tmp', FILE);
    } catch (e) { console.error('accounts save', e.message); }
  }, 300);
}
async function sbGet(k) {
  const r = await fetch(`${SB_URL}/rest/v1/accounts?nick=eq.${encodeURIComponent(k)}&select=data`, { headers: sbHeaders() });
  if (!r.ok) throw new Error('База недоступна (' + r.status + ')');
  const rows = await r.json();
  return rows.length ? rows[0].data : null;
}
async function sbGetBySession(tok) {
  const r = await fetch(`${SB_URL}/rest/v1/accounts?sessions=cs.${encodeURIComponent(JSON.stringify([tok]))}&select=data`, { headers: sbHeaders() });
  if (!r.ok) return null;
  const rows = await r.json();
  return rows.length ? rows[0].data : null;
}
const sbQueue = new Map();
function sbPut(acc) {
  // последовательная запись по нику (без гонок)
  const k = key(acc.nick);
  const prev = sbQueue.get(k) || Promise.resolve();
  const next = prev.then(() => fetch(`${SB_URL}/rest/v1/accounts`, {
    method: 'POST',
    headers: sbHeaders({ 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates' }),
    body: JSON.stringify([{ nick: k, sessions: acc.sessions || [], google_id: acc.googleId || null, data: acc }]),
  }).then(r => { if (!r.ok) r.text().then(t => console.error('supabase save', r.status, t)); }).catch(e => console.error('supabase save', e.message)));
  sbQueue.set(k, next);
}
async function getAcc(nick) {
  const k = key(nick);
  if (cache.has(k)) return cache.get(k);
  if (SB_URL) { const a = await sbGet(k); if (a) { cache.set(k, a); for (const s of a.sessions || []) sessions.set(s, k); } return a; }
  loadFile();
  return cache.get(k) || null;
}
function save(acc) {
  cache.set(key(acc.nick), acc);
  if (SB_URL) sbPut(acc); else saveFileSoon();
}

// ---------- аккаунт ----------
function freshAcc(nick, pass) {
  const salt = crypto.randomBytes(12).toString('hex');
  return { nick: String(nick).trim(), salt, hash: hashPass(pass, salt), coins: 200, gems: 0, inv: {}, sessions: [],
    equip: { token: 'pawn', skin: 'lacquer', dice: 'ivory', trail: 'none', frame: 'none', title: 'none', nick: 'none', house: 'classic', pet: 'none' },
    stats: { games: 0, wins: 0, opened: 0 }, lastDaily: '' , created: Date.now() };
}
function newSession(acc) {
  const tok = crypto.randomBytes(24).toString('hex');
  acc.sessions = [tok, ...(acc.sessions || [])].slice(0, 5);
  sessions.set(tok, key(acc.nick));
  return tok;
}
async function register(nick, pass) {
  nick = String(nick || '').trim();
  if (!/^[A-Za-zА-Яа-яЁё0-9_]{3,16}$/.test(nick)) throw new Error('Ник: 3–16 букв, цифр или _');
  pass = String(pass || '').trim();   // телефонная клавиатура любит добавлять пробел в конце
  if (pass.length < 4) throw new Error('Пароль — минимум 4 символа');
  if (!SB_URL) loadFile();
  if (await getAcc(nick)) throw new Error('Такой ник уже занят');
  const acc = freshAcc(nick, pass);
  const tok = newSession(acc);
  save(acc);
  return { acc, tok };
}
async function login(nick, pass) {
  const acc = await getAcc(nick);
  if (!acc) throw new Error(`Аккаунт «${String(nick || '').trim()}» не найден. Если ты регистрировался раньше — сервер мог сбросить аккаунты при обновлении, зарегистрируйся заново`);
  const raw = String(pass || '');
  if (hashPass(raw.trim(), acc.salt) !== acc.hash && hashPass(raw, acc.salt) !== acc.hash) throw new Error('Неверный пароль (проверь большие/маленькие буквы и раскладку)');
  const tok = newSession(acc);
  save(acc);
  return { acc, tok };
}
async function bySession(tok) {
  tok = String(tok || '');
  if (!tok) return null;
  if (!SB_URL) loadFile();
  const k = sessions.get(tok);
  if (k) return getAcc(k);
  if (SB_URL) { const a = await sbGetBySession(tok); if (a) { cache.set(key(a.nick), a); sessions.set(tok, key(a.nick)); } return a; }
  return null;
}
function logout(acc, tok) {
  acc.sessions = (acc.sessions || []).filter(s => s !== tok);
  sessions.delete(tok);
  save(acc);
}

// ---------- предметы ----------
function owns(acc, item) {
  if (CASES.free.includes(item)) return true;
  return !!(acc && acc.inv && acc.inv[item] > 0);
}
function canUse(acc, slot, value) {
  return owns(acc, `${slot}:${value}`);
}
function equip(acc, slot, value) {
  if (!['token', 'skin', 'dice', 'trail', 'frame', 'title', 'nick', 'house', 'pet'].includes(slot)) throw new Error('Нет такого слота');
  if (!canUse(acc, slot, value)) throw new Error('Этого предмета нет в инвентаре');
  acc.equip[slot] = value;
  save(acc);
}
// Дневной бонус
function daily(acc) {
  const today = new Date().toISOString().slice(0, 10);
  if (acc.lastDaily === today) return 0;
  acc.lastDaily = today;
  acc.coins += CASES.rewards.daily;
  save(acc);
  return CASES.rewards.daily;
}
// Открыть кейс: шанс редкости как в CS2, затем случайный предмет этой редкости из кейса
function rollItem(caseId, rng = Math.random) {
  const cs = CASES.cases[caseId];
  const byR = {};
  for (const it of cs.items) { const r = CASES.items[it].rarity; (byR[r] = byR[r] || []).push(it); }
  const avail = Object.keys(CASES.rarities).filter(r => byR[r]);
  const total = avail.reduce((s, r) => s + CASES.rarities[r].chance, 0);
  let x = rng() * total, rar = avail[avail.length - 1];
  for (const r of avail) { x -= CASES.rarities[r].chance; if (x < 0) { rar = r; break; } }
  const pool = byR[rar];
  return pool[Math.floor(rng() * pool.length)];
}
function openCase(acc, caseId) {
  const cs = CASES.cases[caseId];
  if (!cs) throw new Error('Нет такого кейса');
  if (acc.coins < cs.price) throw new Error(`Не хватает монет: нужно ${cs.price}`);
  acc.coins -= cs.price;
  const item = rollItem(caseId);
  let refund = 0;
  if (owns(acc, item)) refund = Math.round(cs.price * CASES.rewards.dupRefund);
  else acc.inv[item] = 1;
  acc.coins += refund;
  acc.stats.opened = (acc.stats.opened || 0) + 1;
  save(acc);
  return { item, refund };
}
// Награда за партию: место 1..n
function reward(acc, place, botsOnly, won, factor = 1) {
  const tbl = CASES.rewards.place;
  let c = tbl[Math.min(place - 1, tbl.length - 1)];
  if (botsOnly) c = Math.round(c * CASES.rewards.botsOnlyFactor);
  c = Math.max(0, Math.round(c * factor));
  acc.coins += c;
  acc.stats.games = (acc.stats.games || 0) + 1;
  if (won) {
    acc.stats.wins = (acc.stats.wins || 0) + 1;
    const G = CASES.gems || {};
    if (factor > 0) acc.gems = (acc.gems || 0) + (botsOnly ? (G.winBots ?? 0) : (G.win ?? 1));
  }
  save(acc);
  return c;
}
// защита от фарма: сколько раз сегодня награждали за игру с теми же соперниками
function farmCount(acc, key) {
  const day = new Date().toISOString().slice(0, 10);
  if (!acc.farm || acc.farm.day !== day) acc.farm = { day, pairs: {} };
  acc.farm.pairs[key] = (acc.farm.pairs[key] || 0) + 1;
  return acc.farm.pairs[key];
}
function pub(acc) {
  return { nick: acc.nick, coins: acc.coins, gems: acc.gems || 0, inv: Object.keys(acc.inv || {}), equip: Object.assign({}, acc.equip, { hero: selHero(acc) }), stats: acc.stats, ach: Object.keys(acc.ach || {}), trophies: trophies(acc), heroes: heroesOf(acc) };
}
// Шансы кейса (для экрана «шансы»)
function caseOdds(caseId) {
  const cs = CASES.cases[caseId];
  const byR = {};
  for (const it of cs.items) { const r = CASES.items[it].rarity; byR[r] = (byR[r] || 0) + 1; }
  const avail = Object.keys(CASES.rarities).filter(r => byR[r]);
  const total = avail.reduce((s, r) => s + CASES.rarities[r].chance, 0);
  const out = {};
  for (const it of cs.items) { const r = CASES.items[it].rarity; out[it] = CASES.rarities[r].chance / total / byR[r] * 100; }
  return out;
}

// ---------- вход через Google (Supabase Auth) ----------
// Проверяем токен у Supabase и находим/создаём аккаунт, привязанный к Google
async function verifyGoogleToken(accessToken) {
  if (!SB_URL) throw new Error('Вход через Google не настроен на сервере');
  const r = await fetch(`${SB_URL}/auth/v1/user`, { headers: { apikey: SB_KEY, Authorization: `Bearer ${accessToken}` } });
  if (!r.ok) throw new Error('Google-вход не подтвердился (' + r.status + ')');
  return r.json();
}
async function byGoogleId(gid) {
  for (const a of cache.values()) if (a.googleId === gid) return a;
  if (SB_URL) {
    const r = await fetch(`${SB_URL}/rest/v1/accounts?google_id=eq.${encodeURIComponent(gid)}&select=data`, { headers: sbHeaders() });
    if (r.ok) { const rows = await r.json(); if (rows.length) { const a = rows[0].data; cache.set(key(a.nick), a); return a; } }
    return null;
  }
  loadFile();
  for (const a of cache.values()) if (a.googleId === gid) return a;
  return null;
}
async function googleLogin(user) {
  let acc = await byGoogleId(user.id);
  if (!acc) {
    // ник — из имени в Google (только буквы/цифры), при совпадении добавляем номер
    const meta = user.user_metadata || {};
    let base = String(meta.full_name || meta.name || (user.email || 'Игрок').split('@')[0]).replace(/[^A-Za-zА-Яа-яЁё0-9_]/g, '').slice(0, 16);   // как у обычных ников: до 16 символов
    if (base.length < 3) base = 'Игрок';
    let nick = base;
    for (let i = 0; i < 50 && await getAcc(nick); i++) nick = base.slice(0, 13) + Math.floor(100 + Math.random() * 900);
    acc = freshAcc(nick, crypto.randomBytes(16).toString('hex'));
    acc.googleId = user.id;
  }
  const tok = newSession(acc);
  save(acc);
  return { acc, tok };
}

// ---------- достижения: за каждое — монеты ----------
const ACH = [
  { id: 'win1', name: 'Первая победа', desc: 'Выиграй партию', coins: 20, test: a => (a.stats.wins || 0) >= 1 },
  { id: 'win5', name: 'Чемпион', desc: 'Выиграй 5 партий', coins: 50, test: a => (a.stats.wins || 0) >= 5 },
  { id: 'win20', name: 'Легенда стола', desc: 'Выиграй 20 партий', coins: 150, test: a => (a.stats.wins || 0) >= 20 },
  { id: 'games10', name: 'Завсегдатай', desc: 'Сыграй 10 партий', coins: 30, test: a => (a.stats.games || 0) >= 10 },
  { id: 'games50', name: 'Настольщик', desc: 'Сыграй 50 партий', coins: 100, test: a => (a.stats.games || 0) >= 50 },
  { id: 'cases10', name: 'Кейсовод', desc: 'Открой 10 кейсов', coins: 40, test: a => (a.stats.opened || 0) >= 10 },
  { id: 'items20', name: 'Коллекционер', desc: 'Собери 20 предметов', coins: 60, test: a => Object.keys(a.inv || {}).length >= 20 },
  { id: 'magnate', name: 'Магнат', desc: 'Закончи партию с 10+ полями', coins: 30, test: (a, c) => c && c.fields >= 10 },
  { id: 'hotel', name: 'Отельер', desc: 'Закончи партию с отелем', coins: 30, test: (a, c) => c && c.hotels >= 1 },
  { id: 'rich', name: 'Богач', desc: 'Закончи партию с 5000+ денег', coins: 40, test: (a, c) => c && c.money >= 5000 },
  { id: 'walker', name: 'Гуляка', desc: 'Собери 20 монеток в прогулке', coins: 20, test: a => (a.stats.walkTotal || 0) >= 20 },
];
// Проверить достижения: новые — отмечаем, даём монеты, возвращаем список
function checkAch(acc, ctx) {
  acc.ach = acc.ach || {};
  acc.stats = acc.stats || {};
  const got = [];
  for (const x of ACH) {
    if (acc.ach[x.id]) continue;
    let ok = false;
    try { ok = !!x.test(acc, ctx); } catch (e) { ok = false; }
    if (ok) { const gg = (CASES.gems || {}).ach || 0; acc.ach[x.id] = Date.now(); acc.coins += x.coins; acc.gems = (acc.gems || 0) + gg; got.push({ id: x.id, name: x.name, coins: x.coins, gems: gg }); }
  }
  if (got.length) save(acc);
  return got;
}
function achList(acc) {
  const a = (acc && acc.ach) || {};
  return ACH.map(x => ({ id: x.id, name: x.name, desc: x.desc, coins: x.coins, done: !!a[x.id] }));
}
// Таблица лидеров: все аккаунты по победам (для своей компании это и есть «рейтинг друзей»)
async function leaderboard() {
  let all = [];
  if (SB_URL) {
    try {
      const r = await fetch(`${SB_URL}/rest/v1/accounts?select=data&limit=1000`, { headers: sbHeaders() });
      if (r.ok) all = (await r.json()).map(x => x.data).filter(Boolean);
    } catch (e) { all = []; }
  }
  if (!all.length) all = [...cache.values()];
  return all.map(a => ({ nick: a.nick, wins: (a.stats && a.stats.wins) || 0, games: (a.stats && a.stats.games) || 0, ach: Object.keys(a.ach || {}).length, trophies: Object.values(a.heroes || {}).reduce((s, h) => s + (h.tr || 0), 0), hero: (a.equip && a.equip.hero) || 'banker' }))
    .filter(x => x.games > 0).sort((x, y) => y.trophies - x.trophies || y.wins - x.wins || y.games - x.games).slice(0, 30);
}
// ---------- история партий ----------
function addHistory(acc, h) {
  acc.history = acc.history || [];
  acc.history.unshift(Object.assign({ at: Date.now() }, h));
  acc.history = acc.history.slice(0, 20);
  save(acc);
}
// ---------- ежедневные задания: 3 в день, одинаковые у всех ----------
const QUESTS = [
  { id: 'play2', name: 'Сыграй 2 партии', goal: 2, key: 'games' },
  { id: 'win1', name: 'Выиграй партию', goal: 1, key: 'wins' },
  { id: 'buy5', name: 'Купи 5 полей', goal: 5, key: 'bought' },
  { id: 'rent1000', name: 'Собери 1000 аренды', goal: 1000, key: 'rentGot' },
  { id: 'build5', name: 'Построй 5 домов', goal: 5, key: 'built' },
  { id: 'case1', name: 'Открой кейс', goal: 1, key: 'cases' },
  { id: 'walk5', name: 'Собери 5 монеток в прогулке', goal: 5, key: 'walk' },
];
const QUEST_COINS = 25, QUEST_BONUS = 50;
function todayQuests() {
  const d = new Date().toISOString().slice(0, 10);
  let h = 0; for (const ch of d) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const pool = QUESTS.slice(), out = [];
  while (out.length < 3) { out.push(pool.splice(h % pool.length, 1)[0]); h = (h * 1103515245 + 12345) >>> 0; }
  return { date: d, list: out };
}
function questState(acc) {
  const tq = todayQuests();
  if (!acc.daily || acc.daily.date !== tq.date) acc.daily = { date: tq.date, prog: {}, done: {}, bonus: false };
  return tq;
}
// Засчитать прогресс: add = { games: 1, bought: 3, ... }. Возвращает выполненные задания (с монетами)
function questProgress(acc, add) {
  const tq = questState(acc);
  const got = [];
  for (const q of tq.list) {
    if (acc.daily.done[q.id] || !add[q.key]) continue;
    acc.daily.prog[q.id] = Math.min(q.goal, (acc.daily.prog[q.id] || 0) + add[q.key]);
    if (acc.daily.prog[q.id] >= q.goal) { acc.daily.done[q.id] = true; acc.coins += QUEST_COINS; got.push({ name: 'Задание: ' + q.name, coins: QUEST_COINS }); }
  }
  if (!acc.daily.bonus && tq.list.every(q => acc.daily.done[q.id])) { const gg = (CASES.gems || {}).questBonus || 0; acc.daily.bonus = true; acc.coins += QUEST_BONUS; acc.gems = (acc.gems || 0) + gg; got.push({ name: 'Все задания дня!', coins: QUEST_BONUS, gems: gg }); }
  save(acc);
  return got;
}
function questsView(acc) {
  const tq = todayQuests();
  const st = acc && acc.daily && acc.daily.date === tq.date ? acc.daily : { prog: {}, done: {}, bonus: false };
  return { list: tq.list.map(q => ({ id: q.id, name: q.name, goal: q.goal, prog: st.prog[q.id] || 0, done: !!st.done[q.id], coins: QUEST_COINS })), bonus: QUEST_BONUS, bonusDone: !!st.bonus };
}

// ---------- МАГАЗИН И ГЕМЫ ----------
function rarityOf(item) { return (CASES.items[item] || {}).rarity || 'mil'; }
function isSellable(item) { return !!CASES.items[item] && !CASES.free.includes(item); }
// Витрина дня: одинаковая у всех, меняется в полночь (UTC). Прямая покупка за монеты — без рулетки.
function showcase(day = new Date().toISOString().slice(0, 10)) {
  const G = CASES.gems || {};
  let seed = 0;
  for (const ch of day) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
  const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 4294967296; };
  const pool = Object.keys(CASES.items).filter(isSellable);
  const want = ['mil', 'res', 'cls', rnd() < 0.25 ? 'cov' : 'res'];
  const out = [];
  for (const r of want.slice(0, G.showcaseSize || 4)) {
    const cand = pool.filter(i => rarityOf(i) === r && !out.includes(i));
    if (cand.length) out.push(cand[Math.floor(rnd() * cand.length)]);
  }
  return out.map(i => ({ item: i, price: (G.showcase || {})[rarityOf(i)] || 100 }));
}
function shopView(acc) {
  const G = CASES.gems || {};
  return { showcase: showcase(), buy: G.buy || {}, sell: G.sell || {}, coinsPerGem: G.coinsPerGem || 60, gems: acc.gems || 0, coins: acc.coins };
}
function shopBuy(acc, item, cur) {
  if (cur === 'gems') throw new Error('За гемы пока ничего не продаётся');
  if (!isSellable(item)) throw new Error('Этот предмет не продаётся');
  if (owns(acc, item)) throw new Error('Этот предмет у тебя уже есть');
  const G = CASES.gems || {};
  if (cur === 'gems') {
    const price = (G.buy || {})[rarityOf(item)] || 999;
    if ((acc.gems || 0) < price) throw new Error(`Не хватает гемов: нужно ${price}`);
    acc.gems -= price;
  } else {
    const sc = showcase().find(x => x.item === item);
    if (!sc) throw new Error('Этого предмета сегодня нет на витрине');
    if (acc.coins < sc.price) throw new Error(`Не хватает монет: нужно ${sc.price}`);
    acc.coins -= sc.price;
  }
  acc.inv[item] = 1;
  save(acc);
  return item;
}
// Сдать ненужный предмет — получить гемы (надетый сдать нельзя)
function shopSell(acc, item) {
  throw new Error('Сдавать предметы пока нельзя');
  if (!isSellable(item) || !(acc.inv && acc.inv[item] > 0)) throw new Error('Такого предмета нет');
  const [slot, val] = item.split(':');
  if (acc.equip && acc.equip[slot] === val) throw new Error('Сначала сними этот предмет');
  const g = ((CASES.gems || {}).sell || {})[rarityOf(item)] || 1;
  delete acc.inv[item];
  acc.gems = (acc.gems || 0) + g;
  save(acc);
  return g;
}
// Обмен: гемы → монеты
function shopExchange(acc, n) {
  throw new Error('Обмен гемов пока недоступен');
  n = Math.floor(Number(n) || 0);
  if (n < 1) throw new Error('Сколько гемов обменять?');
  if ((acc.gems || 0) < n) throw new Error('Не хватает гемов');
  const c = n * ((CASES.gems || {}).coinsPerGem || 60);
  acc.gems -= n; acc.coins += c;
  save(acc);
  return c;
}

// ---------- ПЕРСОНАЖИ, ПРОКАЧКА И ТРОФЕИ ----------
// На старте у всех только Монетыч. Остальных можно получить ТОЛЬКО за гемы (редкая валюта).
const HERO_LIST = ['banker', 'builder', 'racer', 'lawyer', 'demolisher', 'thief', 'auctioneer', 'sheriff', 'sleepy', 'magician', 'thunder', 'baron'];
const HERO_GEMS = { builder: 15, racer: 30, lawyer: 30, demolisher: 30, thief: 50, sheriff: 50, sleepy: 50, thunder: 80, auctioneer: 50, magician: 80, baron: 150 };   // цена в гемах
const LV_COST = [0, 0, 80, 150, 250, 400, 600, 900];   // цена перехода на уровень 2..7
// Путь трофеев: монеты, гемы и бесплатные кейсы; на границах лиг — большие награды
const ROAD = [
  { at: 10, coins: 60 }, { at: 25, gems: 1 }, { at: 40, case: 'classic' }, { at: 50, gems: 3, big: true },
  { at: 70, coins: 100 }, { at: 90, case: 'style' }, { at: 110, gems: 2 }, { at: 130, coins: 150 },
  { at: 150, case: 'city', big: true }, { at: 180, gems: 3 }, { at: 210, coins: 200 }, { at: 250, case: 'zoo' },
  { at: 300, gems: 3 }, { at: 350, gems: 6, big: true }, { at: 400, case: 'pets' }, { at: 450, coins: 300 },
  { at: 520, gems: 4 }, { at: 600, case: 'heroes', big: true }, { at: 680, coins: 400 }, { at: 760, gems: 5 },
  { at: 850, case: 'build' }, { at: 950, coins: 500 }, { at: 1000, gems: 10, big: true }, { at: 1150, case: 'spooky' },
  { at: 1300, gems: 6 }, { at: 1500, case: 'heroes', big: true }, { at: 1700, coins: 800 }, { at: 1900, gems: 8 },
  { at: 2200, gems: 20, big: true }, { at: 2500, coins: 1500 },
];
function heroesOf(acc) {
  if (!acc.heroes) acc.heroes = {};
  if (!acc.heroes.banker) acc.heroes.banker = { lv: 1, tr: 0 };
  return acc.heroes;
}
function trophies(acc) { return Object.values(heroesOf(acc)).reduce((s, h) => s + (h.tr || 0), 0); }
function selHero(acc) { const h = (acc.equip && acc.equip.hero) || 'banker'; return heroesOf(acc)[h] ? h : 'banker'; }
function heroSelect(acc, h) {
  if (!heroesOf(acc)[h]) throw new Error('Этот персонаж ещё не открыт');
  acc.equip.hero = h; save(acc);
}
function heroBuy(acc, h) {
  const H = heroesOf(acc);
  if (!HERO_GEMS[h]) throw new Error('Нет такого персонажа');
  if (H[h]) throw new Error('Уже открыт');
  const g = acc.gems || 0;
  if (g < HERO_GEMS[h]) throw new Error(`Не хватает гемов: нужно ${HERO_GEMS[h]}, у тебя ${g}`);
  acc.gems = g - HERO_GEMS[h]; H[h] = { lv: 1, tr: 0 }; acc.equip.hero = h; save(acc);
}
function heroUpgrade(acc, h) {
  const x = heroesOf(acc)[h];
  if (!x) throw new Error('Этот персонаж ещё не открыт');
  if (x.lv >= 7) throw new Error('Уже максимальный уровень');
  const c = LV_COST[x.lv + 1];
  if (acc.coins < c) throw new Error(`Не хватает монет: нужно ${c}`);
  acc.coins -= c; x.lv++; save(acc);
  return x.lv;
}
// Трофеи за место: зависят от числа игроков. С ботами — только плюс и поменьше.
function trophyDelta(place, n, botsOnly) {
  if (botsOnly) return place === 1 ? 3 : (place === 2 && n > 2 ? 1 : 0);
  const tbl = n <= 2 ? [8, -4] : n === 3 ? [9, 3, -3] : n === 4 ? [10, 5, 0, -4] : [10, 6, 3, 0, -2, -4, -5, -6];
  return tbl[Math.min(place - 1, tbl.length - 1)];
}
function addTrophies(acc, hero, delta) {
  const H = heroesOf(acc), x = H[hero] || H.banker;
  const before = trophies(acc);
  x.tr = Math.max(0, (x.tr || 0) + delta);
  const after = trophies(acc);
  acc.road = acc.road || {};
  const got = [];
  for (const r of ROAD) {
    if (after >= r.at && !acc.road[r.at]) {
      acc.road[r.at] = true;
      if (r.coins) { acc.coins += r.coins; got.push({ name: `Путь трофеев: ${r.at}`, coins: r.coins }); }
      if (r.gems) { acc.gems = (acc.gems || 0) + r.gems; got.push({ name: `Путь трофеев: ${r.at}`, gems: r.gems }); }
      if (r.case && CASES.cases[r.case]) {
        const item = rollItem(r.case);
        if (owns(acc, item)) { const v = Math.round(CASES.cases[r.case].price * 0.6); acc.coins += v; got.push({ name: `Путь трофеев: ${CASES.cases[r.case].name}`, coins: v }); }
        else { acc.inv[item] = 1; got.push({ name: `Путь трофеев: ${CASES.cases[r.case].name}`, item }); }
      }
    }
  }
  save(acc);
  return { before, after, got };
}
function heroesView(acc) {
  const H = heroesOf(acc);
  return { list: HERO_LIST.map(h => ({ id: h, owned: !!H[h], lv: H[h] ? H[h].lv : 0, tr: H[h] ? H[h].tr : 0, gems: HERO_GEMS[h] || 0 })),
    sel: selHero(acc), trophies: trophies(acc), lvCost: LV_COST, road: ROAD.map(r => ({ ...r, caseName: r.case && CASES.cases[r.case] ? CASES.cases[r.case].name : undefined, got: !!(acc.road || {})[r.at] })) };
}

// ---------- ДРУЗЬЯ ----------
function fr(acc) { acc.friends = acc.friends || []; acc.freq = acc.freq || []; return acc; }
const same = (a, b) => key(a) === key(b);
async function friendAdd(acc, nick) {
  nick = String(nick || '').trim();
  if (!nick) throw new Error('Напиши ник друга');
  const t = await getAcc(nick);
  if (!t) throw new Error(`Игрок «${nick}» не найден`);
  if (same(t.nick, acc.nick)) throw new Error('Это ты :)');
  fr(acc); fr(t);
  if (acc.friends.some(n => same(n, t.nick))) throw new Error('Вы уже друзья');
  if (acc.freq.some(n => same(n, t.nick))) return friendAccept(acc, t.nick);   // он уже звал — сразу дружим
  if (!t.freq.some(n => same(n, acc.nick))) t.freq.push(acc.nick);
  t.freq = t.freq.slice(-50);
  save(t);
  return { sent: true, nick: t.nick };
}
async function friendAccept(acc, nick) {
  fr(acc);
  const i = acc.freq.findIndex(n => same(n, nick));
  if (i < 0) throw new Error('Заявки нет');
  const n = acc.freq.splice(i, 1)[0];
  const t = await getAcc(n);
  if (!t) { save(acc); throw new Error('Игрок не найден'); }
  fr(t);
  if (!acc.friends.some(x => same(x, t.nick))) acc.friends.push(t.nick);
  if (!t.friends.some(x => same(x, acc.nick))) t.friends.push(acc.nick);
  t.freq = t.freq.filter(x => !same(x, acc.nick));
  save(acc); save(t);
  return { accepted: true, nick: t.nick };
}
function friendDecline(acc, nick) { fr(acc); acc.freq = acc.freq.filter(x => !same(x, nick)); save(acc); }
async function friendRemove(acc, nick) {
  fr(acc);
  acc.friends = acc.friends.filter(x => !same(x, nick));
  save(acc);
  const t = await getAcc(nick);
  if (t) { fr(t); t.friends = t.friends.filter(x => !same(x, acc.nick)); save(t); }
}
module.exports = { fr, friendAdd, friendAccept, friendDecline, friendRemove, getAcc, key, HERO_LIST, heroesOf, trophies, selHero, heroSelect, heroBuy, heroUpgrade, trophyDelta, addTrophies, heroesView, showcase, shopView, shopBuy, shopSell, shopExchange, farmCount, addHistory, questProgress, questsView, ACH, checkAch, achList, leaderboard, CASES, register, login, bySession, logout, owns, canUse, equip, daily, openCase, reward, pub, caseOdds, rollItem, save,
  usingCloud: () => !!SB_URL, verifyGoogleToken, googleLogin, SB_URL };
