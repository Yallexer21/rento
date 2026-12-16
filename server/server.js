'use strict';
// Сервер: комнаты + WebSocket. Запуск: node server.js  (порт: переменная PORT, по умолчанию 8080)
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const { Game, GameError } = require('./game');
const { botAction } = require('./bot');

const PORT = Number(process.env.PORT) || 8080;
// Только для записи видео: замедлить ботов и аукционы (TIME_SCALE=8). В обычной игре не нужно.
const TIME_SCALE = Number(process.env.TIME_SCALE) || 1;
const CFG = path.join(__dirname, 'config');
const loadJSON = f => JSON.parse(fs.readFileSync(path.join(CFG, f), 'utf8'));

const rooms = new Map(); // code -> { game, sockets: Set, botTimer, lastActive }

// ---------- карты, режимы, функции ----------
// Карты: config/maps/*.json, режимы: config/modes.json. Читаются заново при создании комнаты.
const FEATURES = [
  { key: 'auctions', name: 'Аукционы' },
  { key: 'trades', name: 'Обмен между игроками' },
  { key: 'fairTrades', name: 'Только честные сделки' },
  { key: 'wheelEnabled', name: 'Колесо фортуны' },
  { key: 'rouletteEnabled', name: 'Русская рулетка' },
  { key: 'casinoEnabled', name: 'Казино (рулетка 0–36)' },
  { key: 'parkingCollectsTaxes', name: 'Копилка налогов на парковке' },
  { key: 'doubleRentForFullSet', name: 'Двойная аренда за группу' },
  { key: 'evenBuild', name: 'Строить равномерно' },
  { key: 'threeDoublesToJail', name: 'Три дубля — в тюрьму' },
  { key: 'noRentWhileInJail', name: 'Нет аренды, пока хозяин в тюрьме' },
  { key: 'teams', name: 'Командная игра (2 команды)' },
  { key: 'heroes', name: 'Персонажи (выкл. — как раньше)' },
  { key: 'combat', name: 'Бои: атаки и ХП' },
  { key: 'multiDice', name: 'Несколько кубиков (1–3 на выбор)' },
  { key: 'speedDie', name: 'Скоростной кубик' },
  { key: 'preOwned', name: 'Купленные земли (2 поля на старте)' },
];
// Выпадающие списки в настройках лобби
const CHOICES = {
  startMoney: { name: 'Деньги на старте', values: [0, 1000, 1500, 2000, 3000, 5000], labels: ['Как в режиме', '1000', '1500', '2000', '3000', '5000'] },
  botLevel: { name: 'Роботы', values: ['easy', 'normal', 'hard'], labels: ['Лёгкие', 'Средние', 'Сложные'] },
  winCapital: { name: 'Выигрыш при капитале', values: [0, 5000, 10000, 20000], labels: ['Нет', '5000', '10000', '20000'] },
  winRent: { name: 'Выигрыш при аренде', values: [0, 1000, 1500, 2000], labels: ['Нет', '1000', '1500', '2000'] },
};
const TURN_TIMERS = [0, 30, 60, 90];

function loadMaps() {
  const dir = path.join(CFG, 'maps');
  const maps = {};
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort()) {
    const m = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    maps[f.replace(/\.json$/, '')] = m;
  }
  return maps;
}
// Проверка карты из редактора: только безопасные типы и разумные числа
const EDIT_TYPES = new Set(['start', 'jail', 'parking', 'gotojail', 'property', 'station', 'chance', 'chest', 'tax', 'wheel', 'casino', 'utility']);
function validateCustomMap(raw) {
  if (!raw || typeof raw !== 'object' || !raw.board || !Array.isArray(raw.board.cells)) throw new GameError('Неверная карта');
  const src = raw.board.cells;
  if (src.length < 16 || src.length > 64 || src.length % 4 !== 0) throw new GameError('На карте должно быть от 16 до 64 клеток (кратно 4)');
  const groups = {};
  for (const [k, g] of Object.entries(raw.board.groups || {}).slice(0, 16)) {
    if (!/^[a-z0-9_]{1,20}$/.test(k)) continue;
    groups[k] = { name: String(g.name || k).slice(0, 24), color: /^#[0-9a-fA-F]{6}$/.test(g.color) ? g.color : '#888888' };
  }
  const str = (v, d) => String(v == null ? d : v).replace(/[<>]/g, '').trim().slice(0, 22) || d;
  const num = (v, lo, hi, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
  const cells = src.map((c, i) => {
    let type = EDIT_TYPES.has(c && c.type) ? c.type : 'chance';
    if (i === 0) type = 'start';
    const out = { type, name: str(c.name, type === 'property' ? 'Земля' : 'Клетка') };
    if (type === 'property') {
      out.group = groups[c.group] ? c.group : Object.keys(groups)[0];
      if (!out.group) { groups.custom = { name: 'Группа', color: '#E0262A' }; out.group = 'custom'; }
      out.price = num(c.price, 20, 2000, 100);
      out.house = num(c.house, 20, 1000, Math.max(50, Math.round(out.price / 100) * 50));
      const r = Array.isArray(c.rent) && c.rent.length === 6 ? c.rent.map((x, k) => num(x, 0, 20000, 0)) : null;
      const b = Math.max(2, Math.round(out.price / 12));
      out.rent = r || [b, b * 5, b * 15, b * 40, b * 55, b * 70];
      if (typeof c.flag === 'string' && /^[a-z_]{2,24}$/.test(c.flag)) out.flag = c.flag;
    } else if (type === 'station' || type === 'utility') out.price = num(c.price, 50, 1000, 200);
    else if (type === 'tax') out.amount = num(c.amount, 10, 1000, 100);
    return out;
  });
  if (!cells.some(c => c.type === 'jail')) throw new GameError('На карте нужна клетка «Тюрьма»');
  return { name: str(raw.name, 'Своя карта'), desc: 'Карта из редактора', board: { currency: '$', groups, cells } };
}
function loadModes() {
  const m = loadJSON('modes.json');
  delete m._info;
  return m;
}

function options(maps, modes) {
  return {
    maps: Object.entries(maps).map(([id, m]) => ({ id, name: m.name, desc: m.desc || '', cells: m.board.cells.length, rings: (m.board.rings || [0]).length })),
    modes: Object.entries(modes).map(([id, m]) => ({ id, name: m.name, desc: m.desc || '' })),
    features: FEATURES,
    turnTimers: TURN_TIMERS,
    choices: CHOICES,
  };
}

// Правила по умолчанию для режима (до переключателей)
function modeRules(modes, modeId) {
  return { ...loadJSON('rules.json'), ...((modes[modeId] || {}).rules || {}) };
}

function defaultFeatures(rules) {
  const f = {};
  for (const x of FEATURES) f[x.key] = rules[x.key] !== false && rules[x.key] !== undefined ? !!rules[x.key] : false;
  f.preOwned = (rules.randomStartProperties || 0) > 0;
  return f;
}

function buildConfig(room) {
  const s = room.settings;
  const map = room.maps[s.map];
  const rules = { ...modeRules(room.modes, s.mode), ...(map.rules || {}) };
  for (const x of FEATURES) if (x.key in s.features) rules[x.key] = !!s.features[x.key];
  rules.roles = false;   // старые роли заменены персонажами
  rules.randomStartProperties = s.features.preOwned ? (rules.randomStartProperties || 2) : 0;
  rules.turnSeconds = s.turnSeconds;
  if (s.startMoney > 0) rules.startMoney = s.startMoney;
  rules.botLevel = s.botLevel || 'normal';
  rules.winCapital = s.winCapital || 0;
  rules.winRent = s.winRent || 0;
  rules.auctionSeconds = (rules.auctionSeconds || 10) * TIME_SCALE;
  // общая колода + особые карты самой карты (раньше карта ЗАМЕНЯЛА колоду — выпадали одни и те же 10–12 карт)
  const base = loadJSON('cards.json'), own = map.cards || {};
  const cards = { ...base, ...own };
  for (const k of ['chance', 'chest']) {
    const seen = new Set();
    cards[k] = [...(own[k] || []), ...(base[k] || [])].filter(c => { const key = c.text; if (seen.has(key)) return false; seen.add(key); return true; });
  }
  return { board: map.board, rules, cards };
}

function applySettings(room) {
  room.game.configure(buildConfig(room));
  room.game.settings = room.settings;
  room.game.options = room.options;
}

function newCode() {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let c;
  do { c = Array.from({ length: 4 }, () => abc[Math.floor(Math.random() * abc.length)]).join(''); } while (rooms.has(c));
  return c;
}

function send(ws, msg) { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); }

const STATIC_KEYS = ['board', 'stratInfo', 'heroInfo', 'weapons', 'roles', 'rules'];
function broadcast(room) {
  room.lastActive = Date.now();
  if (room.game.phase === 'finished' && !room.rewarded) awardRoom(room);
  // неизменные части (поле, описания карт, роли, правила) шлём только когда они поменялись —
  // сообщение после хода становится в 4–5 раз меньше
  const shared = {};
  for (const ws of room.sockets) {
    const v = room.game.view(ws.pid);
    if (!ws._sent || ws._sent.code !== room.code) ws._sent = { code: room.code };
    for (const k of STATIC_KEYS) {
      if (!(k in v)) continue;
      if (!(k in shared)) shared[k] = JSON.stringify(v[k]);
      if (ws._sent[k] === shared[k]) delete v[k];
      else ws._sent[k] = shared[k];
    }
    send(ws, { t: 'state', code: room.code, state: v });
  }
  scheduleBots(room);
}

// Темп ботов: даём людям увидеть кубики, шаги фишки, карточки и колесо
function botDelay(room) {
  const g = room.game;
  const ev = [g.lastCard && g.lastCard.id, g.lastWheel && g.lastWheel.id, g.lastRoulette && g.lastRoulette.id, g.lastCasino && g.lastCasino.id].join('|');
  let d = 1400;
  if (room.lastRoll !== undefined && g.rollId !== room.lastRoll) {
    const sum = (g.dice || []).reduce((a, b) => a + b, 0);
    d = 1300 + sum * 300; // кубики + шаги фишки
  }
  if (room.lastEv !== undefined && ev !== room.lastEv) d += 4500; // карточка / колесо / рулетка
  const wid = g.lastWheel && g.lastWheel.id;
  if (room.lastWheelId !== undefined && wid !== room.lastWheelId) d += 6500; // колесо крутится дольше (физика)
  room.lastWheelId = wid;
  const cid = g.lastCasino && g.lastCasino.id;
  if (room.lastCasinoId !== undefined && cid !== room.lastCasinoId) d += 3000; // шарик казино катится по физике
  room.lastCasinoId = cid;
  const uid = g.lastUlt && g.lastUlt.id;   // заставка ульты + эффект на поле
  if (room.lastUltId !== undefined && uid !== room.lastUltId) d += 2600;
  room.lastUltId = uid;
  const aid = g.lastAttack && g.lastAttack.id;   // выстрел летит и попадает
  if (room.lastAtkId !== undefined && aid !== room.lastAtkId) d += 1600;
  room.lastAtkId = aid;
  const rid = g.lastRoulette && g.lastRoulette.id;
  if (room.lastRouletteId !== undefined && rid !== room.lastRouletteId) d += 6500; // сцена русской рулетки в центре поля
  const sid = g.lastStrat && g.lastStrat.used ? g.lastStrat.id : undefined;   // стратегическая карта на столе
  if (room.lastStratId !== undefined && sid !== undefined && sid !== room.lastStratId) d += 4000;
  room.lastStratId = sid === undefined ? room.lastStratId ?? null : sid;
  room.lastRouletteId = rid;
  // новые платежи игрок↔игрок и сделки — у всех идёт 3D-сцена ~5 сек
  const xs = (g.transfers || []).filter(x => x.id > (room.lastXfer || 0));
  if (room.lastXfer !== undefined && xs.some(x => x.type === 'trade' || (x.from && x.to))) {
    d += 4800 * xs.filter(x => x.type === 'trade' || (x.from && x.to)).length;
  }
  room.lastXfer = g.transfers && g.transfers.length ? g.transfers[g.transfers.length - 1].id : (room.lastXfer || 0);
  // проход по пути: прыжки и остановки на карточке/колесе
  const lm = g.moves && g.moves.length ? g.moves[g.moves.length - 1] : null;
  if (lm && lm.id !== room.lastMove) {
    for (const st of lm.steps) d += st[0] < 0 ? 0 : (st[1] === 'j' ? 1100 : 0);
    room.lastMove = lm.id;
  }
  if (g.phase === 'auction') d = 1600;
  room.lastRoll = g.rollId;
  room.lastEv = ev;
  return d;
}

function scheduleBots(room) {
  if (room.botTimer) return;
  const delay = botDelay(room);
  room.botTimer = setTimeout(() => {
    room.botTimer = null;
    const g = room.game;
    for (const p of g.players) {
      if (!p.bot) continue;
      const a = botAction(g, p.id);
      if (!a) continue;
      try { g.act(p.id, a); } catch (e) { if (!(e instanceof GameError)) console.error(e); continue; }
      broadcast(room);
      return;
    }
  }, delay * TIME_SCALE);
}

const DEV_CODE = String(process.env.DEV_CODE || 'YALL2112').toUpperCase();
const accounts = require('./accounts');

// Надетые предметы аккаунта → фишка игрока в комнате (видно всем)
function applyEquip(room, ws) {
  if (!room || !ws.acc || !ws.pid) return;
  const p = room.game.player(ws.pid);
  if (!p) return;
  const e = ws.acc.equip || {};
  try { room.game.setToken(ws.pid, e.token || 'pawn'); } catch (err) { /* старая фишка */ }
  try { room.game.setSkin(ws.pid, e.skin || 'lacquer'); } catch (err) { /* старый скин */ }
  p.diceSkin = e.dice || 'ivory'; p.trail = e.trail || 'none'; p.frame = e.frame || 'none'; p.title = e.title || 'none'; p.nickStyle = e.nick || 'none'; p.houseSkin = e.house || 'classic'; p.pet = e.pet || 'none';
  p.nick = ws.acc.nick;
  const hh = accounts.selHero(ws.acc);
  try { room.game.setHero(ws.pid, hh, (accounts.heroesOf(ws.acc)[hh] || {}).lv || 1); } catch (err) { /* */ }
  p.trophies = accounts.trophies(ws.acc);
}
function sendAccount(ws, extra = {}) {
  if (ws.acc) send(ws, Object.assign({ t: 'account', acc: accounts.pub(ws.acc), cloud: accounts.usingCloud() }, extra));
}
// Монеты за партию — один раз, всем вошедшим в аккаунт
function awardRoom(room) {
  if (room.rewarded || room.game.phase !== 'finished') return;
  room.rewarded = true;
  const g = room.game;
  const places = g.places();
  const humans = g.players.filter(p => !p.bot).length;
  for (const ws of room.sockets) {
    if (!ws.acc || !ws.pid || !places[ws.pid]) continue;
    const place = places[ws.pid];
    // --- защита от фарма монет (второй телефон, который сразу сдаётся) ---
    const me0 = g.player(ws.pid);
    const R = g.round || 0;
    let k = R >= 12 ? 1 : (R >= 4 ? R / 12 : 0);           // короткая партия — меньше монет, до 4 кругов — ничего
    if (me0 && me0.gaveUp) k = 0;                           // сдался сам — без награды
    const foesH = g.players.filter(p => !p.bot && p.id !== ws.pid);
    if (ws.pid === g.winner && foesH.length && foesH.every(p => p.gaveUp || !p.connected) && R < 25) k *= 0.2;   // все люди сдались/вышли
    const foeNicks = [...room.sockets].filter(s => s !== ws && s.acc && s.pid).map(s => s.acc.nick).sort();
    if (foeNicks.length && accounts.farmCount(ws.acc, foeNicks.join('|')) > 3) k = 0;   // с теми же людьми — максимум 3 награды в день
    const coins = accounts.reward(ws.acc, place, humans <= 1, ws.pid === g.winner && k > 0, k);
    // итоги партии для достижений
    const me = g.player(ws.pid);
    const mine = g.ownedBy(ws.pid);
    const ctx = { fields: mine.length, hotels: mine.filter(i => (g.own[i].houses || 0) >= 5).length, money: me ? me.money : 0 };
    const ach = k > 0 ? accounts.checkAch(ws.acc, ctx) : [];
    const pst = (me && me.st) || {};
    if (k > 0) ach.push(...accounts.questProgress(ws.acc, { games: 1, wins: ws.pid === g.winner ? 1 : 0, bought: pst.bought || 0, rentGot: pst.rentGot || 0, built: pst.built || 0 }));
    const mapInfo = room.maps[room.settings.map] || {};
    accounts.addHistory(ws.acc, { map: mapInfo.name || '', place, of: g.players.length, won: ws.pid === g.winner, coins, rounds: g.round,
      winner: (g.player(g.winner) || {}).name || '', money: me ? me.money : 0, fields: mine.length });
    // трофеи персонажа, которым играл
    let tro = null;
    if (me && me.hero && k > 0) {
      const d = accounts.trophyDelta(place, g.players.length, humans <= 1);
      const r = accounts.addTrophies(ws.acc, me.hero, d);
      tro = { hero: me.hero, delta: d, total: r.after };
      ach.push(...r.got);
    }
    sendAccount(ws, { reward: { coins, place, trophies: tro }, ach });
  }
}
// вход через Google: игра открывает браузер, после входа страница /auth/done передаёт токен сюда,
// а игра раз в пару секунд спрашивает «готово?» по своему коду state
const googlePending = new Map();   // state -> { tok, at }
const PUBLIC_URL = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || 'https://rento-eu.onrender.com';   // Render сам сообщает адрес сервиса
const ACC_MSGS = new Set(['history', 'quests', 'achievements', 'leaderboard', 'get_map', 'google_url', 'google_poll', 'catalog', 'register', 'login', 'auth', 'logout', 'open_case', 'equip', 'shop', 'shop_buy', 'shop_sell', 'shop_exchange', 'account', 'dev_coins', 'heroes', 'hero_select', 'hero_buy', 'hero_upgrade', 'rooms', 'friends', 'friend_add', 'friend_accept', 'friend_decline', 'friend_remove', 'invite']);
// все соединения игрока с этим ником (может быть несколько устройств)
function socketsOf(nick) {
  const k = accounts.key(nick), out = [];
  for (const c of wss.clients) if (c.acc && accounts.key(c.acc.nick) === k && c.readyState === 1) out.push(c);
  return out;
}
// Список друзей: кто в сети, где он (меню / лобби / в игре), его персонаж и трофеи
async function friendsView(acc) {
  accounts.fr(acc);
  const list = [];
  for (const n of acc.friends) {
    const ss = socketsOf(n);
    const fa = (ss[0] && ss[0].acc) || await accounts.getAcc(n).catch(() => null);
    let status = 'offline', code = null;
    if (ss.length) {
      status = 'menu';
      for (const c of ss) {
        const r = c.code && rooms.get(c.code);
        if (r && r.game.player(c.pid)) { status = r.game.phase === 'lobby' ? 'lobby' : 'game'; code = r.code; }
      }
    }
    list.push({ nick: fa ? fa.nick : n, online: ss.length > 0, status, code,
      hero: fa ? accounts.selHero(fa) : 'banker', trophies: fa ? accounts.trophies(fa) : 0 });
  }
  const order = { lobby: 0, menu: 1, game: 2, offline: 3 };
  list.sort((a, b) => order[a.status] - order[b.status] || b.trophies - a.trophies);
  return { t: 'friends', list, requests: acc.freq.slice() };
}
async function handleAccount(ws, msg) {
  const curRoom = () => (ws.code ? rooms.get(ws.code) : null);
  let room = curRoom();
  switch (msg.t) {
    case 'history': {
      send(ws, { t: 'history', list: (ws.acc && ws.acc.history) || [] });
      break;
    }
    case 'quests': {
      send(ws, { t: 'quests', ...accounts.questsView(ws.acc) });
      break;
    }
    case 'achievements': {
      send(ws, { t: 'achievements', list: accounts.achList(ws.acc) });
      break;
    }
    case 'leaderboard': {
      send(ws, { t: 'leaderboard', list: await accounts.leaderboard() });
      break;
    }
    case 'get_map': {
      // шаблоны для редактора карт (только карты с одним кольцом)
      const maps = loadMaps();
      const list = Object.entries(maps).filter(([, m]) => !(m.board.rings && m.board.rings.length > 1)).map(([id, m]) => ({ id, name: m.name }));
      const id = String(msg.id || '');
      send(ws, { t: 'map_data', list, id, map: maps[id] && list.some(x => x.id === id) ? { name: maps[id].name, board: maps[id].board } : null });
      break;
    }
    case 'google_url': {
      if (!accounts.SB_URL) throw new GameError('Вход через Google пока не настроен');
      const state = String(msg.state || '').replace(/[^a-f0-9]/g, '').slice(0, 64);
      if (state.length < 16) throw new GameError('Ошибка входа: плохой код');
      const back = `${PUBLIC_URL}/auth/done?s=${state}`;
      send(ws, { t: 'google_url', url: `${accounts.SB_URL}/auth/v1/authorize?provider=google&redirect_to=${encodeURIComponent(back)}` });
      break;
    }
    case 'google_poll': {
      const state = String(msg.state || '');
      const p = googlePending.get(state);
      if (!p) { send(ws, { t: 'google_wait' }); break; }
      googlePending.delete(state);
      const a = await accounts.bySession(p.tok);
      if (!a) throw new GameError('Вход не удался, попробуй ещё раз');
      ws.acc = a;
      const bonus = accounts.daily(ws.acc);
      sendAccount(ws, { session: p.tok, daily: bonus, google: true });
      room = curRoom();
      if (room) { applyEquip(room, ws); broadcast(room); }
      break;
    }
    case 'catalog': {
      const C = accounts.CASES;
      const odds = {};
      for (const id of Object.keys(C.cases)) odds[id] = accounts.caseOdds(id);
      send(ws, { t: 'catalog', rarities: C.rarities, free: C.free, items: C.items, cases: C.cases, odds, rewards: C.rewards });
      break;
    }
    case 'register': case 'login': {
      const r = msg.t === 'register' ? await accounts.register(msg.nick, msg.pass) : await accounts.login(msg.nick, msg.pass);
      ws.acc = r.acc;
      const bonus = accounts.daily(ws.acc);
      sendAccount(ws, { session: r.tok, daily: bonus });
      room = curRoom();
      if (room) { applyEquip(room, ws); broadcast(room); }
      break;
    }
    case 'auth': {
      const a = await accounts.bySession(msg.session);
      if (!a) { send(ws, { t: 'account', acc: null, expired: true }); break; }
      ws.acc = a;
      const bonus = accounts.daily(ws.acc);
      sendAccount(ws, { daily: bonus });
      room = curRoom();
      if (room) { applyEquip(room, ws); broadcast(room); }
      break;
    }
    case 'logout': {
      if (ws.acc) accounts.logout(ws.acc, String(msg.session || ''));
      ws.acc = null;
      send(ws, { t: 'account', acc: null });
      break;
    }
    case 'account': sendAccount(ws); break;
    case 'open_case': {
      if (!ws.acc) throw new GameError('Сначала войди в аккаунт');
      const r = accounts.openCase(ws.acc, String(msg.case || ''));
      sendAccount(ws, { opened: { case: String(msg.case), item: r.item, refund: r.refund }, ach: [...accounts.checkAch(ws.acc), ...accounts.questProgress(ws.acc, { cases: 1 })], achDelay: 6 });
      break;
    }
    case 'shop': {
      if (!ws.acc) throw new GameError('Сначала войди в аккаунт');
      send(ws, { t: 'shop', shop: accounts.shopView(ws.acc) });
      break;
    }
    case 'shop_buy': case 'shop_sell': case 'shop_exchange': {
      if (!ws.acc) throw new GameError('Сначала войди в аккаунт');
      let note = '';
      try {
        if (msg.t === 'shop_buy') { const it = accounts.shopBuy(ws.acc, String(msg.item || ''), msg.cur === 'gems' ? 'gems' : 'coins'); note = 'Куплено!'; }
        else if (msg.t === 'shop_sell') { const g = accounts.shopSell(ws.acc, String(msg.item || '')); note = `Сдано: +${g} гемов`; }
        else { const c = accounts.shopExchange(ws.acc, msg.n); note = `Обмен: +${c} монет`; }
      } catch (e) { throw new GameError(e.message); }
      sendAccount(ws, { shopNote: note, ach: accounts.checkAch(ws.acc) });
      send(ws, { t: 'shop', shop: accounts.shopView(ws.acc) });
      break;
    }
    case 'equip': {
      if (!ws.acc) throw new GameError('Сначала войди в аккаунт');
      try { accounts.equip(ws.acc, String(msg.slot || ''), String(msg.value || '')); } catch (e) { throw new GameError(e.message); }
      sendAccount(ws);
      if (room) { applyEquip(room, ws); broadcast(room); }
      break;
    }
    case 'friends': {
      if (!ws.acc) throw new GameError('Сначала войди в аккаунт');
      send(ws, await friendsView(ws.acc));
      break;
    }
    case 'friend_add': case 'friend_accept': case 'friend_decline': case 'friend_remove': {
      if (!ws.acc) throw new GameError('Сначала войди в аккаунт');
      const nick = String(msg.nick || '').trim();
      let r = null;
      try {
        if (msg.t === 'friend_add') r = await accounts.friendAdd(ws.acc, nick);
        else if (msg.t === 'friend_accept') r = await accounts.friendAccept(ws.acc, nick);
        else if (msg.t === 'friend_decline') accounts.friendDecline(ws.acc, nick);
        else await accounts.friendRemove(ws.acc, nick);
      } catch (e) { throw new GameError(e.message); }
      send(ws, Object.assign(await friendsView(ws.acc), { note: r && r.sent ? `Заявка отправлена: ${r.nick}` : (r && r.accepted ? `${r.nick} теперь твой друг!` : '') }));
      // второй игрок онлайн — сразу обновляем ему список / показываем заявку
      const other = r ? r.nick : nick;
      for (const o of socketsOf(other)) {
        if (r && r.sent) send(o, { t: 'friend_req', from: ws.acc.nick });
        send(o, await friendsView(o.acc));
      }
      break;
    }
    case 'invite': {
      if (!ws.acc) throw new GameError('Сначала войди в аккаунт');
      if (!room) throw new GameError('Сначала создай комнату');
      if (room.game.phase !== 'lobby') throw new GameError('Игра уже идёт');
      const nick = String(msg.nick || '');
      accounts.fr(ws.acc);
      if (!ws.acc.friends.some(n => accounts.key(n) === accounts.key(nick))) throw new GameError('Звать можно только друзей');
      const targets = socketsOf(nick);
      if (!targets.length) throw new GameError(`${nick} сейчас не в сети`);
      const map = room.maps[room.settings.map] || {};
      const me = room.game.player(ws.pid);
      for (const o of targets) send(o, { t: 'invite', from: ws.acc.nick, hero: me ? me.hero : 'banker', code: room.code, map: map.name || '', n: room.game.players.length });
      send(ws, { t: 'invite_sent', nick });
      break;
    }
    case 'rooms': {
      // открытые комнаты: ждут игроков в лобби, есть живой создатель и свободные места
      const list = [];
      for (const r of rooms.values()) {
        const g = r.game;
        if (g.phase !== 'lobby') continue;
        const humans = [...r.sockets].filter(s => s.pid && g.player(s.pid) && !g.player(s.pid).bot);
        if (!humans.length) continue;
        const max = g.rules.maxPlayers || 8;
        if (g.players.length >= max) continue;
        const host = g.player(g.hostId);
        const map = r.maps[r.settings.map] || {}, mode = (r.modes || {})[r.settings.mode] || {};
        list.push({ code: r.code, host: host ? host.name : '?', hostHero: host ? g.heroOf(host) || host.hero : 'banker', n: g.players.length, max,
          bots: g.players.filter(p => p.bot).length, map: map.name || '', mode: mode.name || '', heroes: g.rules.heroes !== false, at: r.lastActive || 0 });
      }
      list.sort((a, b) => b.at - a.at);
      send(ws, { t: 'rooms', list: list.slice(0, 30) });
      break;
    }
    case 'heroes': {
      if (!ws.acc) throw new GameError('Сначала войди в аккаунт');
      send(ws, { t: 'heroes', ...accounts.heroesView(ws.acc), info: Game.HEROES, weapons: Game.WEAPONS, hp: Game.HERO_HP });
      break;
    }
    case 'hero_select': case 'hero_buy': case 'hero_upgrade': {
      if (!ws.acc) throw new GameError('Сначала войди в аккаунт');
      const h = String(msg.hero || '');
      let lv = 0;
      try {
        if (msg.t === 'hero_select') accounts.heroSelect(ws.acc, h);
        else if (msg.t === 'hero_buy') accounts.heroBuy(ws.acc, h);
        else lv = accounts.heroUpgrade(ws.acc, h);
      } catch (e) { throw new GameError(e.message); }
      send(ws, { t: 'heroes', ...accounts.heroesView(ws.acc), info: Game.HEROES, weapons: Game.WEAPONS, hp: Game.HERO_HP, did: msg.t, hero: h, lv });
      sendAccount(ws);
      if (room) { applyEquip(room, ws); broadcast(room); }
      break;
    }
    case 'dev_coins': {
      if (!ws.acc) throw new GameError('Сначала войди в аккаунт');
      if (String(msg.code || '').trim().toUpperCase() !== DEV_CODE) throw new GameError('Неверный код разработчика');
      if (msg.what === 'gems') ws.acc.gems = (ws.acc.gems || 0) + 50;
      else ws.acc.coins += 1000;
      accounts.save(ws.acc);
      sendAccount(ws);
      if (msg.what === 'gems') send(ws, { t: 'heroes', ...accounts.heroesView(ws.acc), info: Game.HEROES, weapons: Game.WEAPONS, hp: Game.HERO_HP });
      break;
    }
  }
}

function handle(ws, msg) {
  const room = ws.code ? rooms.get(ws.code) : null;
  switch (msg.t) {
    case 'create': {
      const code = newCode();
      // Конфиг читается заново для каждой комнаты — правки применяются без перезапуска
      const maps = loadMaps(), modes = loadModes();
      const mapId = Object.keys(maps)[0], modeId = 'classic' in modes ? 'classic' : Object.keys(modes)[0];
      const settings = { map: mapId, mode: modeId, features: defaultFeatures(modeRules(modes, modeId)), turnSeconds: 0,
        startMoney: 0, botLevel: 'normal', winCapital: 0, winRent: 0 };
      const r = { code, maps, modes, settings, options: options(maps, modes), sockets: new Set(), botTimer: null, lastActive: Date.now() };
      r.game = new Game(buildConfig(r));
      const game = r.game;
      applySettings(r);
      rooms.set(code, r);
      ws.pid = game.addPlayer(msg.name, { color: msg.color });
      ws.code = code; ws._sent = null;
      r.sockets.add(ws);
      applyEquip(r, ws);
      send(ws, { t: 'joined', code, token: ws.pid });
      broadcast(r);
      break;
    }
    case 'join': {
      const code = String(msg.code || '').toUpperCase().trim();
      const r = rooms.get(code);
      if (!r) throw new GameError('Комната не найдена');
      const existing = msg.token && r.game.player(msg.token);
      if (existing && !existing.bot) {
        ws.pid = existing.id;
        existing.connected = true;
      } else {
        ws.pid = r.game.addPlayer(msg.name, { color: msg.color });
      }
      ws.code = code; ws._sent = null;
      r.sockets.add(ws);
      applyEquip(r, ws);
      send(ws, { t: 'joined', code, token: ws.pid });
      broadcast(r);
      break;
    }
    case 'dev': {
      // режим разработчика включается спец-кодом (проверка только на сервере)
      if (!room) throw new GameError('Ты не в комнате');
      if (String(msg.code || '').trim().toUpperCase() !== DEV_CODE) throw new GameError('Неверный код разработчика');
      const dp = room.game.player(ws.pid);
      if (dp) dp.dev = true;
      send(ws, { t: 'dev_ok' });
      broadcast(room);
      break;
    }
    case 'walk_emote': {
      // эмоция/танец аватара в прогулке — только косметика, на игру не влияет
      if (!room) break;
      const e = String(msg.e || '').replace(/[^a-z0-9]/g, '').slice(0, 16);
      const now = Date.now();
      if (ws.lastEmote && now - ws.lastEmote < 1200) break;
      if (!accounts.owns(ws.acc, 'emote:' + e)) throw new GameError('Этой эмоции нет — её можно выбить в «Кейсе эмоций и танцев»');
      ws.lastEmote = now;
      for (const o of room.sockets) send(o, { t: 'walker_emote', pid: ws.pid, e });
      break;
    }
    case 'walk_push': {
      // толкнуть аватара друга в прогулке: он отлетает, фишки и игра не меняются
      if (!room) break;
      const now = Date.now();
      if (ws.lastPush && now - ws.lastPush < 800) break;
      ws.lastPush = now;
      const num = (v, lim) => Math.max(-lim, Math.min(lim, Number(v) || 0));
      const out = { t: 'walker_push', pid: String(msg.to || ''), from: ws.pid, dx: num(msg.dx, 1.5), dz: num(msg.dz, 1.5) };
      for (const o of room.sockets) send(o, out);
      break;
    }
    case 'walk_coin': {
      // монетка, подобранная в прогулке: не чаще раза в 10 секунд и не больше 20 в день (+2 монеты за каждую)
      if (!room || !ws.acc) break;
      const now = Date.now();
      if (ws.lastCoin && now - ws.lastCoin < 10000) break;
      ws.lastCoin = now;
      const acc = ws.acc, today = new Date().toISOString().slice(0, 10);
      acc.stats = acc.stats || {};
      if (acc.stats.walkDay !== today) { acc.stats.walkDay = today; acc.stats.walkCoins = 0; }
      if (acc.stats.walkCoins >= 20) { send(ws, { t: 'walk_coin_limit' }); break; }
      acc.stats.walkCoins++;
      acc.stats.walkTotal = (acc.stats.walkTotal || 0) + 1;
      acc.coins += 2;
      accounts.save(acc);
      sendAccount(ws, { walkCoin: 2, walkLeft: 20 - acc.stats.walkCoins, ach: [...accounts.checkAch(acc), ...accounts.questProgress(acc, { walk: 1 })] });
      break;
    }
    case 'walk': {
      // совместная прогулка: пересылаем положение гуляющего остальным в комнате (не чаще 10 раз/с)
      if (!room) break;
      const now = Date.now();
      if (msg.on && ws.lastWalk && now - ws.lastWalk < 90) break;
      ws.lastWalk = now;
      const num = (v, lim) => Math.max(-lim, Math.min(lim, Number(v) || 0));
      const out = { t: 'walker', pid: ws.pid, on: !!msg.on, x: num(msg.x, 80), z: num(msg.z, 80), yaw: num(msg.yaw, 10) };
      for (const o of room.sockets) if (o !== ws) send(o, out);
      break;
    }
    case 'add_bot': {
      if (!room) throw new GameError('Ты не в комнате');
      if (room.game.hostId !== ws.pid) throw new GameError('Только создатель комнаты');
      const n = room.game.players.filter(p => p.bot).length + 1;
      const bid = room.game.addPlayer(`Бот ${n}`, { bot: true });
      // ботам — случайная фишка и скин, чтобы на поле было разнообразно
      const { TOKENS, SKINS } = require('./game');
      const bp = room.game.player(typeof bid === 'string' ? bid : (bid && bid.id));
      if (bp) { bp.token = TOKENS[Math.floor(Math.random() * TOKENS.length)]; bp.skin = SKINS[Math.floor(Math.random() * SKINS.length)]; }
      broadcast(room);
      break;
    }
    case 'kick': {
      if (!room) throw new GameError('Ты не в комнате');
      if (room.game.hostId !== ws.pid) throw new GameError('Только создатель комнаты');
      room.game.removePlayer(msg.pid);
      for (const s of room.sockets) if (s.pid === msg.pid) { send(s, { t: 'kicked' }); room.sockets.delete(s); s.code = null; }
      broadcast(room);
      break;
    }
    case 'set_team': case 'set_role': case 'set_token': case 'set_skin': {
      if (!room) throw new GameError('Ты не в комнате');
      const g = room.game;
      // создатель может менять команду/роль ботам
      let target = ws.pid;
      if (msg.pid && msg.pid !== ws.pid) {
        const tp = g.player(msg.pid);
        if (!tp || !tp.bot || g.hostId !== ws.pid) throw new GameError('Нельзя менять чужого игрока');
        target = msg.pid;
      }
      if (msg.t === 'set_team') g.setTeam(target, msg.team || null);
      if (msg.t === 'set_role') g.setRole(target, msg.role || null);
      // свои фишку и скин можно ставить только из инвентаря (гостям — бесплатные)
      if (target === ws.pid && (msg.t === 'set_token' || msg.t === 'set_skin')) {
        const slot = msg.t === 'set_token' ? 'token' : 'skin';
        const val = String(msg[slot] || (slot === 'token' ? 'pawn' : 'lacquer'));
        if (!accounts.canUse(ws.acc, slot, val)) throw new GameError('Этот предмет нужно выбить из кейса');
      }
      if (msg.t === 'set_token') g.setToken(target, String(msg.token || 'pawn'));
      if (msg.t === 'set_skin') g.setSkin(target, String(msg.skin || 'lacquer'));
      broadcast(room);
      break;
    }
    case 'set_color': {
      if (!room) throw new GameError('Ты не в комнате');
      room.game.setColor(ws.pid, String(msg.color || ''));
      broadcast(room);
      break;
    }
    case 'custom_map': {
      // своя карта из редактора: проверяем и подключаем к комнате как «custom»
      if (!room) throw new GameError('Ты не в комнате');
      if (room.game.hostId !== ws.pid) throw new GameError('Карту выбирает только создатель комнаты');
      if (room.game.phase !== 'lobby') throw new GameError('Игра уже началась');
      const m = validateCustomMap(msg.map);
      room.maps = { ...room.maps, custom: m };
      room.options = options(room.maps, room.modes);
      room.settings = { ...room.settings, map: 'custom' };
      applySettings(room);
      broadcast(room);
      break;
    }
    case 'settings': {
      if (!room) throw new GameError('Ты не в комнате');
      if (room.game.hostId !== ws.pid) throw new GameError('Настройки меняет только создатель комнаты');
      if (room.game.phase !== 'lobby') throw new GameError('Игра уже началась');
      const s = msg.settings || {};
      const next = { ...room.settings, features: { ...room.settings.features } };
      if (s.map && room.maps[s.map]) next.map = s.map;
      if (s.mode && room.modes[s.mode] && s.mode !== next.mode) {
        next.mode = s.mode;
        next.features = defaultFeatures(modeRules(room.modes, s.mode)); // режим задаёт свои функции
      }
      if (s.features) for (const x of FEATURES) if (x.key in s.features) next.features[x.key] = !!s.features[x.key];
      if (TURN_TIMERS.includes(Number(s.turnSeconds))) next.turnSeconds = Number(s.turnSeconds);
      for (const k of Object.keys(CHOICES)) if (k in s && CHOICES[k].values.includes(s[k])) next[k] = s[k];
      room.settings = next;
      applySettings(room);
      broadcast(room);
      break;
    }
    case 'start': {
      if (!room) throw new GameError('Ты не в комнате');
      room.game.start(ws.pid);
      broadcast(room);
      break;
    }
    case 'act': {
      if (!room) throw new GameError('Ты не в комнате');
      room.game.act(ws.pid, msg.a || {});
      broadcast(room);
      break;
    }
    case 'chat': {   // чат комнаты: до 140 символов, не чаще раза в 0.7 с, последние 40 сообщений
      if (!room) throw new GameError('Ты не в комнате');
      const text = String(msg.text || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 140);
      if (!text) break;
      const now = Date.now();
      if (ws._chatAt && now - ws._chatAt < 700) throw new GameError('Не так быстро');
      ws._chatAt = now;
      const pl = room.game.player(ws.pid);
      const m = { id: (room.chatSeq = (room.chatSeq || 0) + 1), pid: ws.pid, name: pl ? pl.name : 'Игрок', color: pl ? pl.color : '#888888', nickStyle: (pl && pl.nickStyle) || 'none', text, at: now };
      room.chat = (room.chat || []).concat([m]).slice(-40);
      for (const o of room.sockets) send(o, { t: 'chat', msg: m });
      break;
    }
    case 'chat_history': {
      send(ws, { t: 'chat_history', list: (room && room.chat) || [] });
      break;
    }
    case 'resync': {   // клиент потерял поле/правила — пришлём всё заново
      ws._sent = null;
      if (room) broadcast(room);
      break;
    }
    case 'leave': {
      if (room) {
        room.sockets.delete(ws);
        if (room.game.phase === 'lobby') room.game.removePlayer(ws.pid);
        else { const p = room.game.player(ws.pid); if (p) p.connected = false; }
        ws.code = null; ws._sent = null;
        broadcast(room);
      }
      break;
    }
    case 'ping': send(ws, { t: 'pong' }); break;
    default: throw new GameError('Неизвестная команда');
  }
}

const AUTH_PAGE = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Бизнес Бравл — вход</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:radial-gradient(#F2503A,#8E120D);font-family:system-ui,sans-serif;color:#fff;text-align:center}
.c{background:#F2992E;border:6px solid #7A3A0A;border-radius:28px;padding:32px 28px;max-width:420px;box-shadow:0 10px 0 #5A2A08}h1{margin:0 0 12px;font-size:34px;text-shadow:0 3px 0 #7A3A0A}p{font-size:20px;margin:8px 0}</style></head>
<body><div class="c"><h1>BUSINESS BRAWL</h1><p id="m">Завершаем вход…</p></div><script>
const m=document.getElementById('m');const h=new URLSearchParams(location.hash.slice(1));const s=new URLSearchParams(location.search).get('s');
const t=h.get('access_token');
if(!t||!s){m.textContent=h.get('error_description')||'Не получилось войти. Вернись в игру и попробуй ещё раз.';}
else fetch('/auth/claim',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({s:s,token:t})}).then(r=>r.json()).then(j=>{
m.innerHTML=j.ok?'✅ Готово, <b>'+j.nick+'</b>!<br>Возвращайся в игру — вход выполнится сам.':('Ошибка: '+j.error);history.replaceState(null,'','/auth/done');}).catch(()=>{m.textContent='Нет связи с сервером, попробуй ещё раз.'});
</script></body></html>`;

// ---------- веб-версия игры: /play (Godot Web, файлы в public/play) ----------
const PLAY_DIR = path.join(__dirname, 'public', 'play');
const PLAY_TYPES = { '.json': 'application/manifest+json', '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.wasm': 'application/wasm', '.pck': 'application/octet-stream', '.png': 'image/png' };
function servePlay(req, res, pathname) {
  if (pathname === '/play') { res.writeHead(301, { Location: '/play/' }); res.end(); return true; }
  let rel = pathname.slice('/play/'.length) || 'index.html';
  if (!/^[a-zA-Z0-9._-]+$/.test(rel)) { res.writeHead(404); res.end(); return true; }
  let file = path.join(PLAY_DIR, rel);
  const ext = path.extname(rel);
  const headers = { 'Content-Type': PLAY_TYPES[ext] || 'application/octet-stream', 'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600',
    'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' };
  // большие файлы лежат заранее сжатыми (.gz) — браузер распакует сам
  const gz = file + '.gz';
  if (/\bgzip\b/.test(String(req.headers['accept-encoding'] || '')) && fs.existsSync(gz)) { file = gz; headers['Content-Encoding'] = 'gzip'; }
  else if (!fs.existsSync(file) && fs.existsSync(gz)) {
    // браузер без gzip — распакуем на лету
    headers['Content-Type'] = PLAY_TYPES[ext] || 'application/octet-stream';
    res.writeHead(200, headers);
    fs.createReadStream(gz).pipe(require('zlib').createGunzip()).pipe(res);
    return true;
  }
  if (!fs.existsSync(file)) { res.writeHead(404); res.end('нет файла'); return true; }
  headers['Content-Length'] = fs.statSync(file).size;
  res.writeHead(200, headers);
  fs.createReadStream(file).pipe(res);
  return true;
}

async function handleHttp(req, res) {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'GET' && (url.pathname === '/play' || url.pathname.startsWith('/play/'))) return servePlay(req, res, url.pathname);
  if (req.method === 'GET' && url.pathname === '/auth/done') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(AUTH_PAGE);
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/auth/claim') {
    let body = '';
    for await (const ch of req) { body += ch; if (body.length > 20000) break; }
    const out = (o) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    try {
      const j = JSON.parse(body || '{}');
      const state = String(j.s || '');
      if (!/^[a-f0-9]{16,64}$/.test(state)) return out({ ok: false, error: 'плохой код входа' }), true;
      const user = await accounts.verifyGoogleToken(String(j.token || ''));
      const r = await accounts.googleLogin(user);
      const now = Date.now();
      for (const [k, v] of googlePending) if (now - v.at > 10 * 60 * 1000) googlePending.delete(k);
      googlePending.set(state, { tok: r.tok, at: now });
      out({ ok: true, nick: r.acc.nick });
    } catch (e) { out({ ok: false, error: e.message }); }
    return true;
  }
  return false;
}

const server = http.createServer(async (req, res) => {
  try { if (await handleHttp(req, res)) return; } catch (e) { res.writeHead(500); res.end('error'); return; }
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(`Rento-сервер работает. Комнат: ${rooms.size}\n`);
});

const wss = new WebSocketServer({ server, perMessageDeflate: { threshold: 1024 } });   // сжатие больших сообщений (если клиент умеет)
wss.on('connection', ws => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', data => {
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    if (ACC_MSGS.has(msg.t)) {
      handleAccount(ws, msg).catch(e => {
        // технические ошибки (сеть, ключи базы) игроку не показываем — только понятный текст
        const tech = !(e instanceof Error) || e instanceof TypeError || /sb_|header|fetch|ECONN|socket/i.test(String(e.message));
        if (tech) console.error('account error', e && e.name);
        send(ws, { t: 'error', msg: tech ? 'Сервер аккаунтов сейчас недоступен, попробуй позже' : e.message });
      });
      return;
    }
    try { handle(ws, msg); } catch (e) {
      if (e instanceof GameError) send(ws, { t: 'error', msg: e.message });
      else { console.error(e); send(ws, { t: 'error', msg: 'Ошибка сервера' }); }
    }
  });
  ws.on('close', () => {
    const room = ws.code && rooms.get(ws.code);
    if (!room) return;
    room.sockets.delete(ws);
    const p = room.game.player(ws.pid);
    if (p && ![...room.sockets].some(s => s.pid === ws.pid)) p.connected = false;
    broadcast(room);
  });
});

// Тики аукциона/таймера и очистка пустых комнат
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (room.game.tick()) broadcast(room);
    if (!room.sockets.size && now - room.lastActive > 60 * 60 * 1000) rooms.delete(code);
  }
}, 250);

// Проверка «живых» соединений
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);

// Бесплатный Render усыпляет сервис без входящих HTTP-запросов (WebSocket-трафик не считается),
// и после пробуждения связь пропадает почти на минуту. Пока кто-то подключён — сами себя «пингуем».
setInterval(() => {
  if (!process.env.RENDER || wss.clients.size === 0) return;
  fetch(PUBLIC_URL + '/ping').catch(() => {});
}, 4 * 60 * 1000).unref();

server.listen(PORT, () => {
  console.log(`Rento-сервер запущен на порту ${PORT}`);
  // адреса этого компьютера в домашней сети — их вводят телефоны/ноутбуки друзей в той же Wi-Fi
  const nets = require('os').networkInterfaces();
  const ips = [];
  for (const name of Object.keys(nets)) for (const n of nets[name] || [])
    if (n.family === 'IPv4' && !n.internal) ips.push(n.address);
  console.log('');
  console.log('  На этом компьютере в игре адрес:  127.0.0.1:8080');
  for (const ip of ips) console.log(`  С телефона в той же Wi-Fi:        ${ip}:8080`);
  console.log('  Через интернет: запусти «Играть через интернет.bat»');
  console.log('');
  console.log('  Не закрывай это окно, пока играете.');
});
