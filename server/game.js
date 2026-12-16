'use strict';
// Вся логика игры. Сервер только передаёт сюда действия игроков.

const COLORS = ['#E74C3C', '#3498DB', '#2ECC71', '#F1C40F', '#9B59B6', '#E67E22', '#1ABC9C', '#EC87C0'];
const BUYABLE = new Set(['property', 'station', 'utility']);

class GameError extends Error {}

// Роли (каждую могут взять максимум 2 игрока)
const ROLES = {
  miser:    { name: 'Скряга', desc: 'Любую аренду платишь на 25% меньше' },
  builder:  { name: 'Строитель', desc: 'Дома дешевле на 30%, а продаёшь их банку за 75% (обычно 50%)' },
  broker:   { name: 'Брокер', desc: 'Поля дешевле на 15%, а залог даёт тебе 60% цены (обычно 50%)' },
  traveler: { name: 'Путешественник', desc: 'За проход СТАРТа получаешь на 150 больше (350 вместо 200)' },
  lucky:    { name: 'Везунчик', desc: 'Налоги в 2 раза меньше; плохой сектор колеса один раз перекручивается (может снова не повезти)' },
  dealer:   { name: 'Раздающий', desc: 'Плохая карточка один раз заменяется другой (может снова попасться плохая)' },
};
// Европейская рулетка: красные числа
const RED_NUMS = new Set([1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36]);
const CASINO_PICKS = { red: 2, black: 2, green: 36, even: 2, odd: 2, low: 2, high: 2, dozen1: 3, dozen2: 3, dozen3: 3 };
function casinoWins(pick, n) {
  if (typeof pick === 'number') return pick === n;
  switch (pick) {
    case 'red': return RED_NUMS.has(n);
    case 'black': return n !== 0 && !RED_NUMS.has(n);
    case 'green': return n === 0;
    case 'even': return n !== 0 && n % 2 === 0;
    case 'odd': return n % 2 === 1;
    case 'low': return n >= 1 && n <= 18;
    case 'high': return n >= 19;
    case 'dozen1': return n >= 1 && n <= 12;
    case 'dozen2': return n >= 13 && n <= 24;
    case 'dozen3': return n >= 25;
    default: return false;
  }
}
const TOKENS = ['pawn', 'hat', 'car', 'crown', 'rook', 'cone',
  'knight', 'mage', 'barbarian', 'rogue', 'hooded', 'skel_warrior', 'skel_mage', 'skel_rogue', 'skel_minion',
  'cat', 'fox', 'panda', 'bunny', 'frog', 'penguin',
  'taxi', 'police', 'sedan', 'hatch', 'wagon', 'hydrant', 'traffic', 'tower', 'pumpkin', 'skull', 'lantern', 'candles', 'coffin',
  'armchair', 'cactus', 'lamp', 'rocket', 'rover', 'turbine', 'redfox'];
const SKINS = ['lacquer', 'gold', 'silver', 'wood', 'glass', 'marble', 'neon', 'crystal'];
// Плохие действия карточек/колеса (для Везунчика и Раздающего)
function isBad(a) {
  return (a.type === 'money' && a.amount < 0) || a.type === 'jail' || a.type === 'repairs' || a.type === 'toEach' || (a.type === 'move' && a.steps < 0)
    || a.type === 'percent' || a.type === 'hurt' || a.type === 'storm' || a.type === 'richTax' || a.type === 'givePoorest' || a.type === 'forceMortgage' || (a.type === 'houses' && a.count < 0);
}

function randId(rng, len = 10) {
  const abc = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let s = '';
  for (let i = 0; i < len; i++) s += abc[Math.floor(rng() * abc.length)];
  return s;
}

class Game {
  constructor({ board, rules, cards, rng = Math.random, now = () => Date.now() }) {
    this.rng = rng;
    this.now = now;
    this.settings = null;
    this.configure({ board, rules, cards });
    this.round = 1;
    this.players = [];
    this.hostId = null;
    this.phase = 'lobby'; // lobby, roll, decide, auction, wheel, roulette, done, finished
    this.turn = 0;
    this.dice = [0, 0];
    this.doubles = 0;
    this.canRollAgain = false;
    this.own = {}; // индекс клетки -> { owner, houses, mortgaged }
    this.marks = {}; // клетка -> { kind: 'olympic'|'storm', until: turnSeq } — Громыч
    this.traps = {}; // клетка -> { kind: 'trap'|'bed', owner } — Тётя Соня
    this.auction = null;
    this.trades = [];
    this.transfers = []; this.xferSeq = 0;   // последние платежи — для анимации «кто кому сколько»
    this.moves = []; this.moveSeq = 0; this.actNo = 0;
    this.stratSeq = 0; this.lastStrat = null;   // путь фишек: шаги и прыжки — клиент идёт по нему
    this.jackpot = 0;
    this.log = [];
    this.seq = 0;
    this.lastCard = null;
    this.lastWheel = null;
    this.lastRoulette = null;
    this.winner = null;
    this.turnStartedAt = 0;
    this.decks = { chance: [], chest: [] };
  }

  // Карта/правила можно менять, пока идёт лобби
  configure({ board, rules, cards }) {
    this.board = board;
    this.rules = rules;
    this.cards = cards;
    this.cells = board.cells;
    this.N = this.cells.length;
    this.jailIndex = this.cells.findIndex(c => c.type === 'jail');
    // Кольца: по умолчанию одно кольцо из всех клеток
    this.rings = board.rings || [this.cells.map((_, i) => i)];
    this.ringOf = [];
    // клетка может стоять сразу на двух этажах (длинная станция)
    this.ringsOf = [];
    this.rings.forEach((ring, r) => ring.forEach((cell, k) => {
      if (!this.ringOf[cell]) this.ringOf[cell] = [r, k];
      (this.ringsOf[cell] = this.ringsOf[cell] || []).push([r, k]);
    }));
  }

  // ---------- утилиты ----------
  fail(msg) { throw new GameError(msg); }
  say(text) {
    this.seq++;
    this.log.push({ seq: this.seq, text });
    if (this.log.length > 60) this.log.shift();
  }
  money(n) { return `${n}${this.board.currency || ''}`; }
  player(pid) { return this.players.find(p => p.id === pid); }
  alive() { return this.players.filter(p => !p.bankrupt); }
  cur() { return this.players[this.turn]; }
  cellName(i) { return this.cells[i].name; }
  ownerOf(i) { const o = this.own[i]; return o ? this.player(o.owner) : null; }
  groupCells(g) { return this.cells.map((c, i) => (c.group === g ? i : -1)).filter(i => i >= 0); }
  hasFullSet(pid, g) { return this.groupCells(g).every(i => this.own[i] && this.own[i].owner === pid); }
  ownedBy(pid) { return Object.keys(this.own).map(Number).filter(i => this.own[i].owner === pid); }
  groupHasHouses(g) { return this.groupCells(g).some(i => this.own[i] && this.own[i].houses > 0); }

  shuffled(n) {
    const a = [...Array(n).keys()];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(this.rng() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  // ---------- лобби ----------
  addPlayer(name, { bot = false, color: want = null } = {}) {
    if (this.phase !== 'lobby') this.fail('Игра уже началась');
    if (this.players.length >= (this.rules.maxPlayers || 8)) this.fail('Комната заполнена');
    name = String(name || '').trim().slice(0, 16) || `Игрок ${this.players.length + 1}`;
    const used = new Set(this.players.map(p => p.color));
    const color = (want && COLORS.includes(want) && !used.has(want)) ? want : (COLORS.find(c => !used.has(c)) || COLORS[0]);
    const p = {
      id: randId(this.rng), name, color, bot,
      money: 0, pos: 0, jail: false, jailTurns: 0, jailCards: 0, hand: [],
      bankrupt: false, connected: !bot, debts: [],
      team: null, role: null, token: 'pawn', skin: 'lacquer',
      hero: bot ? Object.keys(Game.HEROES)[Math.floor(this.rng() * Object.keys(Game.HEROES).length)] : 'banker', heroLv: 1, ult: 0,
    };
    this.players.push(p);
    if (!this.hostId && !bot) this.hostId = p.id;
    this.say(`${p.name} ${bot ? '(бот) ' : ''}в игре`);
    return p.id;
  }

  setColor(pid, color) {
    if (this.phase !== 'lobby') this.fail('Игра уже началась');
    const p = this.player(pid);
    if (!p) this.fail('Нет такого игрока');
    if (!COLORS.includes(color)) this.fail('Нет такого цвета');
    if (this.players.some(q => q !== p && q.color === color)) this.fail('Цвет занят');
    p.color = color;
  }

  setTeam(pid, team) {
    if (this.phase !== 'lobby') this.fail('Игра уже началась');
    const p = this.player(pid); if (!p) this.fail('Нет такого игрока');
    if (![null, 'A', 'B'].includes(team)) this.fail('Нет такой команды');
    p.team = team;
  }
  setRole(pid, role) {
    if (this.phase !== 'lobby') this.fail('Игра уже началась');
    const p = this.player(pid); if (!p) this.fail('Нет такого игрока');
    if (role !== null && !ROLES[role]) this.fail('Нет такой роли');
    if (role && this.players.filter(q => q !== p && q.role === role).length >= 2) this.fail('Эту роль уже взяли двое');
    p.role = role;
  }
  setToken(pid, token) {
    const p = this.player(pid); if (!p) this.fail('Нет такого игрока');
    if (!TOKENS.includes(token)) this.fail('Нет такой фишки');
    p.token = token;
  }
  setHero(pid, hero, lv = 1) {
    const p = this.player(pid); if (!p) this.fail('Нет такого игрока');
    if (!Game.HEROES[hero]) this.fail('Нет такого персонажа');
    if (this.phase !== 'lobby' && p.hero !== hero) return;   // в партии персонажа не меняют
    p.hero = hero; p.heroLv = Math.min(7, Math.max(1, Math.floor(lv) || 1));
  }
  setSkin(pid, skin) {
    const p = this.player(pid); if (!p) this.fail('Нет такого игрока');
    if (!SKINS.includes(skin)) this.fail('Нет такого скина');
    p.skin = skin;
  }
  hasRole(p, r) { return !!(this.rules.roles && p && p.role === r); }
  sameTeam(a, b) { return !!(this.rules.teams && a && b && a.team && a.team === b.team); }
  buyPrice(p, i) { return Math.round(this.cells[i].price * (this.hasRole(p, 'broker') ? 0.85 : 1)); }
  houseRefund(p) { return this.hasRole(p, 'builder') ? 0.75 : this.rules.sellHouseRefund; }
  mortRate(p) { return this.hasRole(p, 'broker') ? 0.6 : this.rules.mortgageRate; }
  houseK() { const h = this.houseMod; return h && this.turnSeq < h.until ? h.k : 1; }
  houseCost(p, i) { return Math.round(this.cells[i].house * this.houseK() * (this.hasRole(p, 'builder') ? 0.7 : 1) * (this.isHero(p, 'builder') ? 0.85 : 1)); }
  jailFine(p) { return this.isHero(p, 'magician') ? 0 : this.rules.jailFine; }

  removePlayer(pid) {
    if (this.phase !== 'lobby') this.fail('Игра уже началась');
    const p = this.player(pid);
    if (!p) return;
    this.players = this.players.filter(x => x.id !== pid);
    if (this.hostId === pid) {
      const h = this.players.find(x => !x.bot);
      this.hostId = h ? h.id : null;
    }
    this.say(`${p.name} вышел`);
  }

  start(pid) {
    if (this.phase !== 'lobby') this.fail('Игра уже началась');
    if (pid !== this.hostId) this.fail('Начать может только создатель комнаты');
    this.marks = {}; this.traps = {};
    if (this.players.length < 2) this.fail('Нужно минимум 2 игрока');
    // случайный порядок ходов
    if (this.rules.teams) {
      // кто не выбрал команду — распределяем поровну
      for (const p of this.players) if (!p.team) {
        const a = this.players.filter(q => q.team === 'A').length, b = this.players.filter(q => q.team === 'B').length;
        p.team = a <= b ? 'A' : 'B';
      }
      if (new Set(this.players.map(p => p.team)).size < 2) this.fail('Нужны игроки в обеих командах');
    }
    if (this.rules.roles) {
      for (const p of this.players) if (!p.role) {
        const free = Object.keys(ROLES).filter(r => this.players.filter(q => q.role === r).length < 2);
        p.role = free[Math.floor(this.rng() * free.length)];
      }
    }
    // ходы по очереди команд: A, B, A, B...
    let order = this.shuffled(this.players.length);
    if (this.rules.teams) {
      const A = order.filter(i => this.players[i].team === 'A'), B = order.filter(i => this.players[i].team === 'B');
      order = [];
      for (let k = 0; k < Math.max(A.length, B.length); k++) { if (A[k] !== undefined) order.push(A[k]); if (B[k] !== undefined) order.push(B[k]); }
    }
    this.players = order.map(i => this.players[i]);
    for (const p of this.players) { p.money = this.rules.startMoney; p.hand = []; p.ult = 0; p.loan = null; p.immune = false; p.hp = this.maxHp(p); p.slowed = 0; if (this.rules.strategyCards !== false) for (let k = 0; k < this.handStart(); k++) this.dealCard(p); }
    this.turnSeq = 1;
    // Режим «Быстрая»: случайные поля на старте
    const nRand = this.rules.randomStartProperties || 0;
    if (nRand > 0) {
      const free = this.shuffled(this.N).filter(i => BUYABLE.has(this.cells[i].type));
      for (let k = 0; k < nRand; k++) {
        for (const p of this.players) {
          const i = free.shift();
          if (i === undefined) break;
          this.own[i] = { owner: p.id, houses: 0, mortgaged: false };
        }
      }
      this.say(`Каждый получил по ${nRand} случайных поля`);
    }
    this.decks.chance = this.shuffled(this.cards.chance.length);
    this.decks.chest = this.shuffled(this.cards.chest.length);
    this.turn = 0;
    this.phase = 'roll';
    this.turnStartedAt = this.now();
    this.say(`Игра началась! Первым ходит ${this.cur().name}`);
  }

  // ---------- деньги ----------
  // to = игрок или null (банк). Если денег не хватает — появляется долг.
  // Записать шаг фишки: kind 'w' — шаг по клетке, 'j' — прыжок (переход, тюрьма, перенос картой)
  trail(p, cell, kind, bonus = 0) {
    let m = this.moves.length ? this.moves[this.moves.length - 1] : null;
    if (!m || m.pid !== p.id || m.act !== this.actNo) {
      m = { id: ++this.moveSeq, pid: p.id, act: this.actNo, from: p.pos, steps: [] };
      this.moves.push(m);
      if (this.moves.length > 20) this.moves.shift();
    }
    m.steps.push(bonus ? [cell, kind, bonus] : [cell, kind]);
  }

  logTransfer(x) {
    this.transfers.push({ id: ++this.xferSeq, ...x });
    if (this.transfers.length > 20) this.transfers.shift();
  }

  st(p) { return p.st || (p.st = { bought: 0, rentGot: 0, built: 0 }); }
  pay(from, to, amount, reason = '', toJackpot = false) {
    amount = Math.round(Number(amount) || 0);
    if (amount <= 0) return;
    // платёж проходит всегда и сразу: получатель получает деньги, а плательщик может уйти в минус
    const wasNeg = from.money < 0;
    from.money -= amount;
    this.logTransfer({ from: from.id, to: to ? to.id : null, amount, reason, jackpot: !to && toJackpot && !!this.rules.parkingCollectsTaxes });
    if (to) to.money += amount;
    // статистика для заданий и «лучших моментов»
    if (to && /^аренда/.test(reason)) {
      this.st(to).rentGot += amount;
      const hl = this.hl || (this.hl = {});
      if (!hl.bigRent || amount > hl.bigRent.amount) hl.bigRent = { from: from.name, to: to.name, amount, what: reason.replace(/^аренда:?\s*/, '') };
    }
    if (to && (!this.hl || !this.hl.richest || to.money > this.hl.richest.amount)) (this.hl || (this.hl = {})).richest = { name: to.name, amount: to.money };
    else if (toJackpot && this.rules.parkingCollectsTaxes) this.jackpot += amount;
    if (from.money < 0) {
      from.lastCreditor = to ? to.id : null;
      if (!wasNeg) this.say(`${from.name} уходит в минус: ${this.money(from.money)}. До следующего броска нужно продать дома или заложить поля.`);
    }
  }

  debtTotal(p) { return Math.max(0, -p.money); }   // долг = сколько игрок в минусе

  settleDebts(p) {
    if (p.wasNegative && p.money >= 0) { p.wasNegative = false; this.say(`${p.name} вышел из минуса`); }
    if (p.money < 0) p.wasNegative = true;
    while (p.debts.length && p.money >= p.debts[0].amount) {
      const d = p.debts.shift();
      p.money -= d.amount;
      this.logTransfer({ from: p.id, to: d.to || null, amount: d.amount, reason: 'долг' + (d.reason ? ': ' + d.reason : '') });
      const to = d.to ? this.player(d.to) : null;
      if (to && !to.bankrupt) to.money += d.amount;
      else if (!to && d.jackpot && this.rules.parkingCollectsTaxes) this.jackpot += d.amount;
      this.say(`${p.name} погасил долг ${this.money(d.amount)}`);
    }
  }

  // Сколько игрок может собрать, если продаст всё
  liquidValue(p) {
    let v = p.money;
    for (const i of this.ownedBy(p.id)) {
      const o = this.own[i], c = this.cells[i];
      if (o.houses) v += Math.floor(o.houses * c.house * this.rules.sellHouseRefund);
      if (!o.mortgaged) v += Math.floor(c.price * this.rules.mortgageRate);
    }
    return v;
  }

  // ---------- аренда ----------
  rentFor(i) {
    const c = this.cells[i], o = this.own[i];
    if (!o || o.mortgaged) return 0;
    if (c.type === 'property') {
      if (o.houses > 0) return c.rent[Math.min(o.houses, c.rent.length - 1)];
      const base = c.rent[0];
      return this.rules.doubleRentForFullSet && this.hasFullSet(o.owner, c.group) ? base * 2 : base;
    }
    const count = this.cells.filter((x, j) => x.type === c.type && this.own[j] && this.own[j].owner === o.owner && !this.own[j].mortgaged).length;
    if (c.type === 'station') {
      const t = this.rules.stationRent;
      return t[Math.min(count, t.length) - 1];
    }
    if (c.type === 'utility') {
      const m = this.rules.utilityMultiplier;
      return (this.dice.reduce((a, b) => a + (b || 0), 0) || 7) * m[Math.min(count, m.length) - 1];
    }
    return 0;
  }

  // ---------- этажи ----------
  // [этаж, номер на этаже] для игрока: учитываем, по какому этажу он сейчас идёт
  rk(p) {
    const arr = this.ringsOf[p.pos] || [[0, 0]];
    const hit = arr.find(([r]) => r === p.ring) || arr[0];
    p.ring = hit[0];
    return hit;
  }
  // на какой этаж попадаешь, оказавшись на клетке cell (если клетка на двух — остаёшься на текущем, если можно)
  ringFor(p, cell) {
    const arr = this.ringsOf[cell] || [[0, 0]];
    return (arr.find(([r]) => r === p.ring) || arr[0])[0];
  }
  // Длинная станция на двух этажах: попал на уже купленную — сразу переходишь на другой этаж
  // (только что купил — остаёшься на своём)
  switchFloor(p) {
    const arr = this.ringsOf[p.pos] || [];
    const c = this.cells[p.pos];
    if (arr.length < 2 || c.type !== 'station' || !this.own[p.pos]) return;
    const cur = this.rk(p)[0];
    const other = arr.find(([r]) => r !== cur);
    if (!other) return;
    p.ring = other[0];
    this.trail(p, p.pos, 'f');   // клиент покажет «спуск» на другой этаж
    this.say(`${p.name} со станции «${c.name}» переходит на ${other[0] === 0 ? 'основной' : 'другой'} этаж`);
  }

  // ---------- ходы ----------
  // Движение по своему кольцу. Прошёл стартовую клетку кольца — бонус.
  move(p, steps) {
    const [r, k] = this.rk(p);
    const ring = this.rings[r], L = ring.length;
    if (steps >= 0) {
      const first = this.cells[ring[0]];
      let bonus = 0;
      if (k + steps >= L && first.type === 'start') {
        bonus = first.bonus != null ? first.bonus : this.rules.passStartBonus;
        if (this.hasRole(p, 'traveler') && ring === this.rings[0]) {
          bonus += 150;
        }
        if (this.isHero(p, 'banker')) bonus = Math.round(bonus * 1.1);
        this.chargeUlt(p, L);
        p.money += bonus;
        this.logTransfer({ from: null, to: p.id, amount: bonus, reason: 'прошёл ' + first.name, atStart: true });
        this.say(`${p.name} прошёл ${first.name}: +${this.money(bonus)}`);
      } else if (k + steps >= L && r > 0) {
        // круг по верхнему этажу: 2-й этаж — 100, 3-й — 400 (можно задать rules.floorLapBonus)
        this.chargeUlt(p, L);
        const fl = this.rules.floorLapBonus || [0, 100, 400];
        bonus = fl[Math.min(r, fl.length - 1)] || 0;
        if (bonus > 0) {
          p.money += bonus;
          this.logTransfer({ from: null, to: p.id, amount: bonus, reason: `круг по ${r + 1}-му этажу`, atStart: true });
          this.say(`${p.name} прошёл круг по ${r + 1}-му этажу: +${this.money(bonus)}`);
        }
      }
      // бонус «прошёл СТАРТ» прикреплён к шагу на клетку старта — клиент начислит его в этот момент
      for (let s = 1; s <= steps; s++) this.trail(p, ring[(k + s) % L], 'w', (k + s) === L ? bonus : 0);
      p.pos = ring[(k + steps) % L];
    } else {
      for (let s = -1; s >= steps; s--) this.trail(p, ring[((k + s) % L + L) % L], 'w');
      p.pos = ring[((k + steps) % L + L) % L];
    }
    this.land(p);
  }

  moveTo(p, cell) {
    if (!(cell >= 0 && cell < this.N)) return;
    const [r1, k1] = this.rk(p);
    const r2 = this.ringFor(p, cell);
    const k2 = (this.ringsOf[cell].find(([r]) => r === r2) || [r2, 0])[1];
    if (r1 === r2) {
      const L = this.rings[r1].length;
      this.move(p, (k2 - k1 + L) % L);
    } else {
      this.trail(p, cell, 'j');
      p.pos = cell;
      p.ring = r2;
      this.land(p, true);
    }
  }

  sendToJail(p) {
    if (p.pos !== this.jailIndex) this.trail(p, this.jailIndex, 'j');
    p.pos = this.jailIndex;
    p.ring = this.ringOf[this.jailIndex][0];
    p.jail = true;
    p.jailTurns = 0;
    if (p === this.cur()) { this.canRollAgain = false; this.doubles = 0; }
    this.say(`${p.name} отправляется в тюрьму`);
  }

  // Гроза (особенность Громыча): чужой, вставший под его тучу, получает удар молнией
  stormHit(p, i) {
    const mk = this.marks[i];
    if (!mk || mk.kind !== 'storm' || !mk.owner || mk.owner === p.id || !this.combatOn()) return;
    const ow = this.player(mk.owner);
    if (!ow || ow.bankrupt || this.sameTeam(p, ow)) return;
    if (p.immune) { p.immune = false; this.say(`${p.name}: щит спас от молнии`); return; }
    p.hp = Math.max(1, (p.hp ?? this.maxHp(p)) - 25);
    this.say(`Молния бьёт ${p.name}: −25 ХП`);
    this.lastZap = { id: (this.lastZap ? this.lastZap.id : 0) + 1, pid: p.id, cell: i };
  }
  land(p, viaPortal = false) {
    const i = p.pos, c = this.cells[i];
    this.say(`${p.name} → ${c.name}`);
    this.stormHit(p, i);
    const tr = this.traps[i];
    // на длинной станции (клетка на двух этажах) ловушка стоит на одной половине — ловит только с того этажа
    const sameSide = !tr || tr.ring == null || (this.ringsOf[i] || []).length < 2 || this.rk(p)[0] === tr.ring;
    if (tr && sameSide && !tr.victim && tr.owner !== p.id && !this.sameTeam(p, this.player(tr.owner))) {
      const own = this.player(tr.owner);
      if (p.immune) { p.immune = false; delete this.traps[i]; this.say(`${p.name}: щит — ловушка не сработала`); }
      else if (tr.kind === 'bed') {
        p.frozen = (p.frozen || 0) + 2; tr.victim = p.id;   // лежит в кровати, пока не проснётся
        this.say(`${p.name} нашёл кровать и уснул — пропускает 2 хода`);
      } else {
        p.frozen = (p.frozen || 0) + 1; tr.victim = p.id;   // сидит в капкане, пока не освободится
        this.say(`${p.name} попал в капкан — пропускает ход`);
        if (own && !own.bankrupt) this.pay(p, own, 200, 'капкан');
      }
      this.lastTrap = { id: (this.lastTrap ? this.lastTrap.id : 0) + 1, pid: p.id, kind: tr.kind, cell: i };
      if (tr.victim === p.id) viaPortal = true;   // попался — никуда не переезжает (ни переход, ни станция на другой этаж)
    }
    switch (c.type) {
      case 'portal':
        if (!viaPortal && c.to != null && this.cells[c.to]) {
          this.say(`${p.name} проходит через переход!`);
          this.trail(p, c.to, 'j');
          p.pos = c.to;
          p.ring = this.ringOf[c.to][0];
          this.land(p, true);
        }
        break;
      case 'start':
        if (i === this.rings[0][0] && this.rules.landOnStartBonus) {
          p.money += this.rules.landOnStartBonus;
          this.logTransfer({ from: null, to: p.id, amount: this.rules.landOnStartBonus, reason: 'точно на СТАРТ' });
          this.say(`Точно на СТАРТ: ещё +${this.money(this.rules.landOnStartBonus)}`);
        }
        break;
      case 'property': case 'station': case 'utility': {
        const owner = this.ownerOf(i);
        if (owner && c.type === 'station') this.switchFloor(p);
        if (!owner && c.auctionOnly) {
          this.say(`${c.name} — особая территория, только через аукцион!`);
          this.startAuction(i);
          break;
        }
        if (!owner) { this.phase = 'decide'; break; }
        if (owner === p) {
          // свой вокзал на двойной доске — бесплатный переезд на другой круг
          if (c.type === 'station' && c.to != null && !viaPortal && this.cells[c.to]) {
            this.say(`${p.name} едет со своего вокзала на другой круг`);
            this.trail(p, c.to, 'j');
            p.pos = c.to;
            p.ring = this.ringOf[c.to][0];
            this.land(p, true);
          }
          break;
        }
        if (this.own[i].mortgaged) { this.say('Поле в залоге — аренда не платится'); break; }
        if (this.rules.noRentWhileInJail && owner.jail) { this.say(`${owner.name} в тюрьме — аренда не платится`); break; }
        if (this.sameTeam(p, owner)) { this.say(`${owner.name} — твоя команда, аренда не платится`); break; }
        let rent = Math.round(this.rentFor(i) * (this.rules.rentMultiplier || 1));
        if (this.hasRole(p, 'miser')) rent = Math.round(rent * 0.75);
        if (this.isHero(p, 'thief')) rent = Math.round(rent * 0.93);
        if (this.isHero(p, 'lawyer')) rent = Math.round(rent * 0.9);
        if (this.isHero(owner, 'baron')) rent = Math.round(rent * 1.05);
        if (this.isHero(p, 'demolisher') && this.own[i].houses > 0) rent = Math.round(rent * 0.8);
        const mk = this.marks[i];
        if (mk && mk.until > (this.turnSeq || 0)) {
          if (mk.kind === 'olympic') { rent = Math.round(rent * (this.isHero(owner, 'thunder') ? 2.8 : 2.4)); this.say(`Олимпиада на ${c.name}: аренда выше!`); }
          else if (!this.isHero(owner, 'thunder')) { rent = Math.round(rent * 0.3); this.say(`Молния на ${c.name}: аренда ниже`); }
        }
        if (p.immune) { p.immune = false; this.say(`${p.name}: иммунитет — аренда за ${c.name} не платится`); break; }
        if (this.stratUse(p, 'shield', `аренда за ${c.name} — 0`)) break;
        if (this.stratUse(owner, 'double', `аренда за ${c.name} ×2`)) rent *= 2;
        this.say(`${p.name} платит аренду ${this.money(rent)} игроку ${owner.name}`);
        this.pay(p, owner, rent, 'аренда: ' + c.name);
        if (this.rules.winRent > 0 && rent >= this.rules.winRent) {
          this.say(`Аренда ${this.money(rent)} — это победа по аренде!`);
          this.finishWith(owner);
        }
        break;
      }
      case 'tax':
      {
        let tax = this.hasRole(p, 'lucky') ? Math.round(c.amount / 2) : c.amount;
        if (this.isHero(p, 'lawyer')) tax = Math.round(tax * 0.7);
        if (p.immune) { p.immune = false; this.say(`${p.name}: иммунитет — налог не платится`); break; }
        this.say(`${p.name} платит налог ${this.money(tax)}${tax < c.amount ? ' (Везунчик: половина)' : ''}`);
        if (this.stratUse(p, 'shield', `${c.name} — не платит`)) break;
        this.pay(p, null, tax, c.name || 'налог', true);
      }
        break;
      case 'free': {   // VIP-терминал (3 этаж): VIP-отдых — стратегическая карта в руку
        const kd = this.dealCard(p);
        if (!kd) { this.say(`${p.name} отдыхает в VIP-терминале (рука полная)`); break; }
        this.lastStrat = { id: ++this.stratSeq, pid: p.id, kind: 'hidden', text: 'получил карту в VIP-терминале', got: true };
        this.say(`${p.name} в VIP-терминале получает стратегическую карту`);
        break;
      }
      case 'chance': case 'chest':
        this.drawCard(p, c.type);
        break;
      case 'gotojail':
        this.sendToJail(p);
        break;
      case 'wheel':
        if (this.rules.wheelEnabled !== false) this.phase = 'wheel';
        break;
      case 'roulette':
        if (this.rules.rouletteEnabled !== false) this.phase = 'roulette';
        break;
      case 'casino':
        if (this.rules.casinoEnabled !== false) this.phase = 'casino';
        break;
      case 'parking':
        if (this.rules.parkingPaysJackpot && this.jackpot > 0) {
          this.say(`${p.name} на парковке забирает накопленные налоги ${this.money(this.jackpot)}!`);
          this.logTransfer({ from: null, to: p.id, amount: this.jackpot, reason: 'копилка налогов с парковки' });
          p.money += this.jackpot; this.jackpot = 0;
        }
        break;
      default: break; // jail (в гостях)
    }
  }


  // ---------- ПЕРСОНАЖИ: особенность + ульта. Ульта копится за пройденные круги ----------
  // Сила у всех одинаковая: редкость — только уникальность. Уровень (1–7) даёт +5% к цифрам ульты.
  static HEROES = {
    banker:     { name: 'Монетыч', role: 'Банкир', rarity: 'common', passive: '+10% к бонусу за круг', ult: 'Кредит', ultText: 'Сразу получаешь 550. Через 4 своих хода банк заберёт 400 обратно', mode: 'any' },
    builder:    { name: 'Кирпич', role: 'Строитель', rarity: 'common', passive: 'Дома на 15% дешевле', ult: 'Стройбригада', ultText: 'Строишь 1 дом бесплатно на любом своём поле — даже без всей группы', mode: 'any', cell: 'build' },
    racer:      { name: 'Турбо', role: 'Гонщик', rarity: 'rare', passive: 'За каждый дубль +80', ult: 'Нитро', ultText: 'Вместо обычного броска кидаешь сразу три кубика', mode: 'roll', steps: true },
    lawyer:     { name: 'Адвокатыч', role: 'Юрист', rarity: 'rare', passive: 'Налоги на 30% меньше, аренда на 10% меньше', ult: 'Иммунитет', ultText: 'Следующую аренду, налог или атаку не платишь + гонорар 80', mode: 'any' },
    thief:      { name: 'Шнырь', role: 'Карманник', rarity: 'epic', passive: 'Аренду платишь на 7% меньше', ult: 'Ловкие руки', ultText: 'Забираешь 10% денег у самого богатого соперника (от 100 до 350). Шериф ловит за руку', mode: 'any', counters: 'baron' },
    auctioneer: { name: 'Молоток', role: 'Аукционист', rarity: 'epic', passive: 'Выигранный аукцион на 10% дешевле', ult: 'Продано!', ultText: 'Любая свободная территория уходит на аукцион, ты платишь на 30% меньше. Одному случайному сопернику ставить нельзя, а один на один соперник поднимает ставку минимум на 100', mode: 'any', cell: 'free' },
    magician:   { name: 'Мистик Фокс', role: 'Фокусник', rarity: 'mythic', passive: 'Выход из тюрьмы бесплатный', ult: 'Подмена', ultText: 'Вместо броска меняешься местами с выбранным игроком', mode: 'roll', target: true },
    baron:      { name: 'Барон Злато', role: 'Магнат', rarity: 'legendary', passive: '+5% к аренде, которую тебе платят', ult: 'Дивиденды', ultText: 'Получаешь 30 за каждое своё поле не в залоге (от 150 до 400)', mode: 'any' },
    demolisher: { name: 'Крушила', role: 'Сносчик', rarity: 'rare', passive: 'Аренду за поля с домами платишь на 20% меньше', ult: 'Снос', ultText: 'Сносишь 2 дома на любом поле соперника (отель становится домами)', mode: 'any', cell: 'foehouse', counters: 'builder' },
    thunder:    { name: 'Громыч', role: 'Повелитель погоды', rarity: 'mythic', passive: 'Гроза: кто встанет под твою молнию, получает −25 ХП. Твои Олимпиады сильнее (×2,8), чужие молнии на твоих полях не работают', ult: 'Олимпиада / Молния / Ураган', ultText: 'Своё поле — Олимпиада (аренда ×2,4), чужое — Молния (×0,3), на 5 кругов. Или Ураган: сдвинь соперника на 3 клетки. Заряжается на 30% быстрее', mode: 'any', cell: 'mark', counters: 'baron' },
    sleepy:     { name: 'Тётя Соня', role: 'Ловушечница', rarity: 'epic', passive: 'Кто попадёт в твой капкан, ещё и платит тебе 200', ult: 'Капкан / Кровать', ultText: 'Ставишь на клетку капкан (попавший пропускает 1 ход) или кровать (засыпает на 2 хода). До 4 ловушек', mode: 'any', cell: 'trap', counters: 'racer' },
    sheriff:    { name: 'Шериф Кольт', role: 'Шериф', rarity: 'epic', passive: 'У тебя нельзя ничего украсть: суперспособность Шныря, «Грабёж», «Карманник» и нож не работают', ult: 'Облава', ultText: 'Выбранный соперник отправляется в тюрьму и теряет щит/иммунитет', mode: 'any', target: true, counters: 'thief' },
  };
  heroOf(p) { return this.rules.heroes !== false && p && Game.HEROES[p.hero] ? p.hero : null; }
  isHero(p, h) { return this.heroOf(p) === h; }
  ultK(p) { return 1 + 0.05 * (Math.min(7, Math.max(1, p.heroLv || 1)) - 1); }
  chargeUlt(p, L) {
    if (!this.heroOf(p) || p.bankrupt) return;
    const add = Math.min(100, Math.round(L * 1.25 * (this.isHero(p, 'thunder') ? 1.3 : 1)));   // круг на 40 клеток = 50%, на 28 = 35%, на 80 = 100%
    const was = p.ult || 0;
    p.ult = Math.min(100, was + add);
    if (p.ult >= 100 && was < 100) this.say(`${p.name}: суперспособность «${Game.HEROES[p.hero].ult}» готова!`);
  }
  useUlt(p, a) {
    const H = Game.HEROES[this.heroOf(p)];
    if (!H) this.fail('У тебя нет персонажа');
    if ((p.ult || 0) < 100) this.fail('Суперспособность ещё не заряжена');
    if (H.mode === 'roll' && (this.phase !== 'roll' || p.jail)) this.fail('Эту суперспособность применяют вместо броска кубиков');
    if (H.mode === 'any' && !['roll', 'done'].includes(this.phase)) this.fail('Сейчас нельзя');
    const k = this.ultK(p), m = v => this.money(v);
    const fire = (text, other = null) => {
      p.ult = 0;
      this.lastUlt = { id: (this.lastUlt ? this.lastUlt.id : 0) + 1, pid: p.id, hero: p.hero, name: H.ult, text, other };
      this.say(`${p.name} — УЛЬТА «${H.ult}»: ${text}`);
    };
    switch (p.hero) {
      case 'banker': {
        if (p.loan) this.fail('Сначала верни прошлый кредит');
        const v = Math.round(550 * k);
        p.money += v; p.loan = { amount: 400, turns: 4 };
        this.logTransfer({ from: null, to: p.id, amount: v, reason: 'суперспособность «Кредит»' });
        fire(`берёт кредит +${m(v)}`); this.settleDebts(p); break;
      }
      case 'builder': {
        const ci = Math.floor(Number(a.cell));
        const why = this.canFreeHouse(p, ci); if (why) this.fail(why);
        this.own[ci].houses++; this.st(p).built++;
        fire(`бесплатно строит ${this.own[ci].houses >= this.rules.maxHouses ? 'отель' : 'дом'} на ${this.cells[ci].name}`); break;
      }
      case 'racer': {
        // НИТРО: бросает сразу три кубика
        const d = [1, 2, 3].map(() => 1 + Math.floor(this.rng() * 6));
        const n = d[0] + d[1] + d[2];
        fire(`включает нитро: три кубика — ${d.join(' + ')} = ${n}`);
        this.dice = d; this.rollId = (this.rollId || 0) + 1; this.phase = 'done'; this.canRollAgain = false;
        if (new Set(d).size < 3) { p.money += 80; this.logTransfer({ from: null, to: p.id, amount: 80, reason: 'Турбо: дубль' }); this.say(`${p.name}: дубль на нитро — +${this.money(80)}`); }
        this.move(p, n); break;
      }
      case 'lawyer': {
        if (p.immune) this.fail('Иммунитет уже действует');
        const fee = Math.round(80 * k);
        p.immune = true; fire(`получает иммунитет и гонорар ${this.money(fee)}`);
        p.money += fee; this.logTransfer({ from: null, to: p.id, amount: fee, reason: 'гонорар адвоката' }); break;
      }
      case 'thief': {
        const rich = this.alive().filter(q => q !== p && !this.sameTeam(p, q)).sort((x, y) => y.money - x.money)[0];
        if (!rich || rich.money <= 0) this.fail('Не у кого забирать');
        if (this.isHero(rich, 'sheriff')) { fire(`лезет в карман к ${rich.name}, но шериф ловит за руку! Штраф ${this.money(100)}`, rich.id); this.pay(p, rich, 100, 'пойман шерифом'); break; }
        const v = Math.round(Math.min(350 * k, Math.max(100, rich.money * 0.1 * k)));
        fire(`вытаскивает ${m(v)} у ${rich.name}`, rich.id);
        this.pay(rich, p, v, 'суперспособность «Ловкие руки»'); break;
      }
      case 'auctioneer': {
        const ci = Math.floor(Number(a.cell));
        const cc = this.cells[ci];
        if (!cc || !['property', 'station', 'utility'].includes(cc.type) || this.own[ci]) this.fail('Выбери свободную территорию');
        const back = this.phase;
        fire(`выставляет на аукцион: ${this.cellName(ci)}`);
        this.startAuction(ci);
        this.auction.ret = back; this.auction.disc = { pid: p.id, k: 0.7 };
        const foes = this.alive().filter(q => q !== p && !this.sameTeam(p, q));
        if (foes.length >= 2) {
          const b = foes[Math.floor(this.rng() * foes.length)];
          this.auction.blocked = [b.id]; this.auction.passed.push(b.id);
          this.say(`${b.name} не может ставить на этом аукционе (Молоток)`);
        } else if (foes.length === 1) {
          this.auction.minStep = { [foes[0].id]: 100 };
          this.say(`${foes[0].name} может поднимать ставку только на 100 и больше`);
        }
        break;
      }
      case 'magician': {
        const tgt = this.player(a.target);
        if (!tgt || tgt.bankrupt || tgt === p) this.fail('Выбери другого игрока');
        fire(`меняется местами с ${tgt.name}`, tgt.id);
        this.phase = 'done'; this.rollId = (this.rollId || 0) + 1; this.canRollAgain = false;
        const pp = p.pos, pr = p.ring, tp = tgt.pos, tr = tgt.ring || 0;
        this.trail(p, tp, 'j'); p.pos = tp; p.ring = tr;
        this.trail(tgt, pp, 'j'); tgt.pos = pp; tgt.ring = pr;
        if (tgt.jail) { tgt.jail = false; tgt.jailTurns = 0; }
        this.land(p, true); break;
      }
      case 'demolisher': {
        const ci = Math.floor(Number(a.cell));
        const o = this.own[ci];
        if (!o || o.owner === p.id || this.sameTeam(p, this.player(o.owner)) || !(o.houses > 0)) this.fail('Выбери поле соперника с домами');
        const was = o.houses; o.houses = Math.max(0, o.houses - 2);
        fire(`сносит ${was - o.houses} дом. на ${this.cells[ci].name}`, o.owner); this.lastUlt.cell = ci; break;
      }
      case 'sheriff': {
        const tgt = this.player(a.target);
        if (!tgt || tgt.bankrupt || tgt === p || this.sameTeam(p, tgt)) this.fail('Выбери соперника');
        if (tgt.jail) this.fail('Он и так в тюрьме');
        fire(`арестовывает ${tgt.name}`, tgt.id);
        tgt.immune = false; this.sendToJail(tgt); break;
      }
      case 'thunder': {
        if (a.target) {
          // УРАГАН: ветер сдвигает фишку соперника на 3 клетки вперёд или назад (без эффектов клетки, кроме тучи)
          const tgt = this.player(a.target);
          if (!tgt || tgt.bankrupt || tgt === p || this.sameTeam(p, tgt)) this.fail('Выбери соперника');
          if (tgt.jail) this.fail('Он в тюрьме — ветер туда не задувает');
          const d = Number(a.dir) < 0 ? -3 : 3;
          const [r, k] = this.rk(tgt), ring = this.rings[r];
          const to = ring[((k + d) % ring.length + ring.length) % ring.length];
          fire(`Ураган уносит ${tgt.name} на ${this.cells[to].name}`, tgt.id);
          this.trail(tgt, to, 'j');
          tgt.pos = to;
          this.stormHit(tgt, to);
          this.lastUlt.cell = to; this.lastUlt.wind = true;
          break;
        }
        const ci = Math.floor(Number(a.cell));
        const o = this.own[ci], c = this.cells[ci];
        if (!o || !c) this.fail('Выбери чьё-то поле');
        const rounds = 5, until = (this.turnSeq || 0) + rounds * this.alive().length;
        if (o.owner === p.id || this.sameTeam(p, this.player(o.owner))) {
          this.marks[ci] = { kind: 'olympic', until, owner: p.id };
          fire(`устраивает Олимпиаду на ${c.name}: аренда ×2,4 на 5 кругов`);
        } else {
          this.marks[ci] = { kind: 'storm', until, owner: p.id };
          fire(`бьёт молнией по ${c.name}: аренда ×0,3 на 5 кругов`);
        }
        this.lastUlt.cell = ci; break;
      }
      case 'sleepy': {
        const ci = Math.floor(Number(a.cell));
        const c = this.cells[ci];
        if (!c || ['start', 'jail', 'gotojail'].includes(c.type)) this.fail('Сюда ловушку не поставить');
        if (this.players.some(q => !q.bankrupt && q.pos === ci)) this.fail('На клетке кто-то стоит');
        if (this.traps[ci]) this.fail('Тут уже стоит ловушка');
        const kind = a.kind === 'bed' ? 'bed' : 'trap';
        const mine = Object.keys(this.traps).filter(k => this.traps[k].owner === p.id);
        if (mine.length >= 4) delete this.traps[mine[0]];
        const rs = (this.ringsOf[ci] || []).map(x => x[0]);
        const ring = rs.length > 1 ? (rs.includes(Number(a.ring)) ? Number(a.ring) : rs[0]) : null;
        this.traps[ci] = { kind, owner: p.id, ring };
        fire(`ставит ${kind === 'bed' ? 'кровать' : 'капкан'} на ${c.name}`);
        this.lastUlt.cell = ci; this.lastUlt.kind = kind; break;
      }
      case 'baron': {
        const n = this.ownedBy(p.id).filter(i => !this.own[i].mortgaged).length;
        const v = Math.round(Math.min(400 * k, Math.max(150, 30 * n * k)));
        p.money += v; this.logTransfer({ from: null, to: p.id, amount: v, reason: 'суперспособность «Дивиденды»' });
        fire(`получает дивиденды ${m(v)}`); this.settleDebts(p); break;
      }
    }
  }

  // ---------- БОИ: персонаж атакует через свою фишку (катализатор) ----------
  // ХП зависит от персонажа и уровня, урон и радиус — от фишки; уровень даёт +5% к урону и +10 ХП
  static HERO_HP = { banker: 105, builder: 135, racer: 105, lawyer: 110, thief: 95, auctioneer: 120, magician: 110, baron: 100, demolisher: 120, sheriff: 95, thunder: 115, sleepy: 120 };
  // У каждого персонажа своё оружие: дистанция от min до range клеток. Стреляет он через свою фишку.
  static WEAPONS = {
    coins:  { hero: 'banker',     name: 'Монетомёт',      min: 0, range: 2,  dmg: 62, kind: 'spread', text: 'Дробь из монет в упор: 0–2 клетки, очень больно' },
    brick:  { hero: 'builder',    name: 'Кирпичомёт',     min: 1, range: 5,  dmg: 48, kind: 'lob',    text: 'Кирпич навесом: 1–5 клеток' },
    nitro:  { hero: 'racer',      name: 'Нитро-таран',    min: 1, range: 6,  dmg: 46, kind: 'dash',   text: 'Фишка таранит цель на скорости: 1–6 клеток' },
    summon: { hero: 'lawyer',     name: 'Повестка',       min: 2, range: 6,  dmg: 38, slow: true, kind: 'paper', text: '2–6 клеток. Цель вызвана в суд: следующий ход на 2 клетки короче' },
    knife:  { hero: 'thief',      name: 'Нож-бумеранг',   min: 0, range: 3,  dmg: 50, steal: 30, kind: 'knife', text: '0–3 клетки, заодно вытаскивает 30 монет' },
    gavel:  { hero: 'auctioneer', name: 'Удар молотком',  min: 0, range: 1,  dmg: 70, kind: 'slam',   text: 'Только по соседу (0–1 клетка), но сильнее всех' },
    bolt:   { hero: 'magician',   name: 'Цепная молния',  min: 2, range: 7,  dmg: 54, chain: true, kind: 'bolt', text: '2–7 клеток. Перескакивает на соперника рядом с целью (половина урона)' },
    safe:   { hero: 'baron',      name: 'Сейф с неба',    min: 3, range: 8,  dmg: 42, area: true, kind: 'mortar', text: 'Мортира: 3–8 клеток, бьёт всех на клетке цели и по соседству. Вблизи не стреляет' },
    wreck:  { hero: 'demolisher', name: 'Шар-баба',       min: 0, range: 2,  dmg: 64, kind: 'swing',  text: 'Тяжёлый шар на цепи: 0–2 клетки' },
    rifle:  { hero: 'sheriff',    name: 'Винтовка',       min: 4, range: 12, dmg: 50, kind: 'snipe',  text: 'Снайпер: 4–12 клеток. Вблизи стрелять не может' },
    hail:   { hero: 'thunder',    name: 'Град',           min: 2, range: 6,  dmg: 50, area: true, kind: 'hail', text: '2–6 клеток. Град бьёт цель и всех рядом. Под твоей молнией урон ×2' },
    pillow: { hero: 'sleepy',     name: 'Сонная подушка', min: 0, range: 3,  dmg: 46, slow: true, kind: 'pillow', text: '0–3 клетки. Цель сонная: следующий ход на 2 клетки короче' },
    shot:   { hero: '',           name: 'Выстрел',        min: 0, range: 4,  dmg: 41, kind: 'ball',   text: 'Обычный выстрел' },
  };
  weaponOf(p) {
    const h = this.heroOf(p);
    for (const k in Game.WEAPONS) if (h && Game.WEAPONS[k].hero === h) return k;
    return 'shot';
  }
  combatOn() { return this.rules.heroes !== false && this.rules.combat !== false; }
  maxHp(p) { return (Game.HERO_HP[p.hero] || 100) + 10 * ((p.heroLv || 1) - 1); }
  atkDmg(p) { return Math.round(Game.WEAPONS[this.weaponOf(p)].dmg * this.ultK(p)); }
  // расстояние по кругу между двумя игроками (на разных этажах — не достать)
  cellDist(a, b) {
    const [r1, k1] = this.rk(a), [r2, k2] = this.rk(b);
    if (r1 !== r2) return Infinity;
    const L = this.rings[r1].length, d = Math.abs(k1 - k2);
    return Math.min(d, L - d);
  }
  // атаковать можно только ВМЕСТО хода: до броска кубиков
  canAttackNow(p) {
    return this.combatOn() && !p.bankrupt && !p.jail && p === this.cur() && this.phase === 'roll' && p.attackTurn !== this.turnSeq;
  }
  targetsOf(p) {
    if (!this.combatOn() || p.bankrupt) return [];
    const w = Game.WEAPONS[this.weaponOf(p)];
    return this.alive().filter(q => q !== p && !this.sameTeam(p, q) && !this.guarded(q)).filter(q => { const d = this.cellDist(p, q); return d >= (w.min || 0) && d <= w.range; }).map(q => q.id);
  }
  // игрок выбрался: его капкан/кровать исчезают
  releaseTraps(p) {
    for (const k in this.traps) if (this.traps[k].victim === p.id) { delete this.traps[k]; this.say(`${p.name} выбрался из ловушки`); }
  }
  // после нокаута игрок под защитой ~2 круга: его нельзя атаковать (не дают «гнобить» одного)
  guarded(q) { return (q.guardUntil || 0) > (this.turnSeq || 0); }
  attack(p, tid) {
    if (!this.combatOn()) this.fail('Бои выключены');
    if (p.jail) this.fail('Из тюрьмы атаковать нельзя');
    if (p.attackTurn === this.turnSeq) this.fail('Атаковать можно один раз за ход');
    if (this.phase !== 'roll') this.fail('Атака — вместо хода: только до броска кубиков');
    const t = this.player(tid);
    if (!t || t.bankrupt || t === p) this.fail('Выбери соперника');
    if (!this.targetsOf(p).includes(t.id)) {
      const w0 = Game.WEAPONS[this.weaponOf(p)], d0 = this.cellDist(p, t);
      this.fail(d0 < (w0.min || 0) ? 'Цель слишком близко для этого оружия' : 'Цель слишком далеко');
    }
    const wk = this.weaponOf(p), w = Game.WEAPONS[wk];
    p.attackTurn = this.turnSeq;
    const foes = this.alive().filter(q => q !== p && !this.sameTeam(p, q));
    let victims = [{ v: t, k: 1 }];
    if (w.area) victims = foes.filter(q => this.cellDist(q, t) <= 1 && (q === t || !this.guarded(q))).map(q => ({ v: q, k: q === t ? 1 : 0.5 }));
    if (w.chain) {
      const near = foes.filter(q => q !== t && !this.guarded(q) && this.cellDist(q, t) <= 3).sort((x, y) => this.cellDist(x, t) - this.cellDist(y, t))[0];
      if (near) victims.push({ v: near, k: 0.5 });
    }
    const base = this.atkDmg(p), hits = [], kos = [];
    for (const { v, k } of victims) {
      let dmg = Math.round(base * k);
      // толпой одного бить невыгодно: каждое следующее попадание по цели за круг на 40% слабее
      const hr = (v.hitRound && v.hitRound.r === this.round) ? v.hitRound : { r: this.round, n: 0 };
      if (hr.n > 0) dmg = Math.round(dmg * Math.pow(0.6, hr.n));
      const vm = this.marks[v.pos];
      if (this.isHero(p, 'thunder') && vm && vm.kind === 'storm' && vm.owner === p.id) { dmg *= 2; this.say(`Удар с тучи по ${v.name}: урон ×2`); }
      if (v.immune) { v.immune = false; hits.push({ id: v.id, dmg: 0, blocked: true }); this.say(`${v.name}: щит — атака отбита`); continue; }
      v.hp = Math.max(0, (v.hp ?? this.maxHp(v)) - dmg);
      hits.push({ id: v.id, dmg, weak: hr.n > 0 });
      v.hitRound = { r: this.round, n: hr.n + 1 };
      // месть: жертва копит суперспособность быстрее
      if (this.heroOf(v)) v.ult = Math.min(100, (v.ult || 0) + 15);
      if (w.steal && v === t) { if (this.isHero(v, 'sheriff')) this.say('Шериф не даёт обчистить карманы'); else this.pay(v, p, w.steal, 'атака: нож'); }
      if (w.slow && v === t) v.slowed = 2;
      if (v.hp <= 0) {
        kos.push(v.id);
        const loot = Math.min(300, Math.max(100, Math.round(Math.max(0, v.money) * 0.1)));
        this.say(`${v.name} в нокауте! Пропускает следующий ход и отдаёт ${this.money(loot)} игроку ${p.name}`);
        v.frozen = Math.max(v.frozen || 0, 1);
        v.guardUntil = (this.turnSeq || 0) + 2 * this.alive().length + 1;
        this.pay(v, p, loot, 'нокаут');
        v.hp = this.maxHp(v);
        if (this.heroOf(p)) p.ult = Math.min(100, (p.ult || 0) + 25);
        v.ult = Math.max(0, (v.ult || 0) - 20);
      }
    }
    // атака заменяет ход: кубики больше не бросаешь
    this.phase = 'done'; this.canRollAgain = false;
    this.lastAttack = { id: (this.lastAttack ? this.lastAttack.id : 0) + 1, from: p.id, weapon: wk, kind: w.kind, hits, ko: kos };
    this.say(`${p.name} атакует (${w.name}) ${victims.map(x => x.v.name).join(', ')}`);
  }

  // ---------- стратегические карты: держишь «в руке» и играешь в нужный момент ----------
  static STRAT = {
    // mode: roll — только вместо броска кубиков; any — в свой ход до конца хода; done — после хода; auto — срабатывает само
    fwd3:      { name: 'Вперёд на 3', text: 'Вместо броска идёшь на 3 клетки вперёд', mode: 'roll' },
    back3:     { name: 'Назад на 3', text: 'Вместо броска идёшь на 3 клетки назад', mode: 'roll' },
    choose:    { name: 'Выбор хода', text: 'Вместо броска сам выбираешь, на сколько клеток пойти (1–4)', mode: 'roll' },
    jump:      { name: 'К игроку', text: 'Вместо броска встаёшь на клетку выбранного игрока', mode: 'roll', target: true },
    swap:      { name: 'Обмен местами', text: 'Вместо броска меняешься местами с выбранным игроком', mode: 'roll', target: true },
    steal:     { name: 'Грабёж', text: 'Забираешь 300 у выбранного игрока', mode: 'any', target: true },
    repair:    { name: 'Капремонт врагам', text: 'Каждый соперник платит 60 за дом и 200 за отель', mode: 'any' },
    arrest:    { name: 'Арест', text: 'Выбранный игрок отправляется в тюрьму', mode: 'any', target: true },
    parking:   { name: 'На парковку', text: 'Выбранный игрок едет на парковку и копилку не забирает', mode: 'any', target: true },
    wheel:     { name: 'Колесо фортуны', text: 'После своего хода крутишь колесо фортуны', mode: 'done' },
    fwd6:      { name: 'Рывок', text: 'Вместо броска идёшь на 6 клеток вперёд', mode: 'roll' },
    tostart:   { name: 'Домой', text: 'Вместо броска сразу едешь на СТАРТ и получаешь бонус', mode: 'roll' },
    dice3:     { name: 'Третий кубик', text: 'Вместо обычного броска бросаешь три кубика', mode: 'roll' },
    teleport:  { name: 'Телепорт', text: 'Вместо броска переносишься на случайную клетку своего этажа', mode: 'roll' },
    bonus:     { name: 'Премия', text: 'Банк выплачивает тебе 200', mode: 'any' },
    lottery:   { name: 'Лотерея', text: 'Монетка: орёл — +350, решка — −100', mode: 'any' },
    robin:     { name: 'Робин Гуд', text: 'Самый богатый соперник отдаёт 150 самому бедному игроку', mode: 'any' },
    taxall:    { name: 'Налог для всех', text: 'Каждый соперник платит 50 в копилку налогов', mode: 'any' },
    freeze:    { name: 'Заморозка', text: 'Выбранный игрок пропускает свой следующий ход', mode: 'any', target: true },
    audit:     { name: 'Ревизия', text: 'Выбранный игрок платит банку 30 за каждое своё поле', mode: 'any', target: true },
    pickpocket:{ name: 'Карманник', text: 'Забираешь случайную стратегическую карту у выбранного игрока', mode: 'any', target: true },
    housecheap:{ name: 'Стройка дешевле', text: 'Два круга дома у всех стоят на 50% дешевле', mode: 'any' },
    housedear: { name: 'Стройка дороже', text: 'Два круга дома у всех стоят на 50% дороже', mode: 'any' },
    auction:   { name: 'Аукцион', text: 'Выбери любую свободную территорию — она сразу уходит на аукцион. Торгуются все, и ты тоже', mode: 'any', cell: true },
  };
  static HAND_START = 2;
  static HAND_MAX = 2;
  // с персонажами — 2 карты в руке; «как раньше» (без персонажей) — 4 на старте, до 5
  handStart() { return this.rules.heroes !== false ? Game.HAND_START : 4; }
  handMax() { return this.rules.heroes !== false ? Game.HAND_MAX : 5; }
  dealCard(p) {
    p.hand = p.hand || [];
    if (p.hand.length >= this.handMax()) return null;
    const kinds = Object.keys(Game.STRAT).filter(k => !p.hand.includes(k) && (k !== 'parking' || this.cells.some(c => c.type === 'parking')) && (k !== 'wheel' || this.rules.wheelEnabled !== false));
    if (!kinds.length) return null;
    const kd = kinds[Math.floor(this.rng() * kinds.length)];
    p.hand.push(kd);
    return kd;
  }
  stratUse(p, kind, text) {
    const i = (p.hand || []).indexOf(kind);
    if (i < 0) return false;
    p.hand.splice(i, 1);
    this.lastStrat = { id: ++this.stratSeq, pid: p.id, kind, text, used: true };
    this.say(`${p.name} играет карту «${Game.STRAT[kind].name}»: ${text}`);
    return true;
  }

  // Понятное описание эффекта карточки/сектора колеса — с цифрами для этого игрока
  describe(p, a) {
    const m = v => this.money(v);
    const others = this.alive().filter(q => q !== p);
    const toParking = this.rules.parkingCollectsTaxes ? ' (деньги уйдут в копилку на парковке)' : '';
    switch (a.type) {
      case 'money': return a.amount >= 0 ? `Получаешь +${m(a.amount)}` : `Платишь ${m(-a.amount)}${toParking}`;
      case 'moveTo': {
        const t = a.cellName ? this.cells.findIndex(c => c.name === a.cellName) : a.cell;
        if (t < 0) return '';
        const [r1, k1] = this.rk(p), [r2, k2] = this.ringOf[t];
        const pass = r1 === r2 && k2 < k1 && this.cells[this.rings[r1][0]].type === 'start';
        return t === 0 ? `Идёшь на СТАРТ и получаешь ${m(this.rules.passStartBonus)}` :
          `Идёшь на клетку «${this.cells[t].name}»` + (pass ? `, по пути проходишь СТАРТ: +${m(this.rules.passStartBonus)}` : '');
      }
      case 'move': return a.steps >= 0 ? `Идёшь на ${a.steps} клет. вперёд` : `Идёшь на ${-a.steps} клет. назад`;
      case 'jail': return 'Идёшь прямо в тюрьму, СТАРТ не проходишь и 200 не получаешь';
      case 'jailCard': return 'Карточка остаётся у тебя: потом можно выйти из тюрьмы бесплатно';
      case 'strategy': return 'Получаешь случайную стратегическую карту в руку (её видишь только ты)';
      case 'perProperty': {
        const n = this.ownedBy(p.id).length;
        return a.amount >= 0 ? `+${m(a.amount)} за каждое своё поле (у тебя ${n}) — всего +${m(a.amount * n)}` : `${m(-a.amount)} за каждое своё поле (у тебя ${n}) — платишь ${m(-a.amount * n)}`;
      }
      case 'randomCell': return 'Переносишься на случайную клетку своего этажа (СТАРТ не проходишь)';
      case 'repairs': {
        let houses = 0, hotels = 0;
        for (const i of this.ownedBy(p.id)) { const h = this.own[i].houses; if (h >= this.rules.maxHouses) hotels++; else houses += h; }
        const sum = houses * a.house + hotels * a.hotel;
        return `${m(a.house)} за каждый дом, ${m(a.hotel)} за отель. У тебя ${houses} дом., ${hotels} отел. — платишь ${m(sum)}`;
      }
      case 'fromEach': return `Каждый игрок платит тебе ${m(a.amount)} — всего +${m(a.amount * others.length)}`;
      case 'toEach': return `Платишь каждому игроку ${m(a.amount)} — всего ${m(a.amount * others.length)}`;
      case 'nearest': return `Идёшь до ближайшей ${a.kind === 'station' ? 'станции' : 'клетки'}; свободна — можно купить`;
      case 'jackpot': return `Забираешь копилку с парковки: +${m(this.jackpot)}`;
      case 'extraTurn': return 'Ходишь ещё раз';
      case 'extraTurns': return `После этого хода ходишь ещё ${a.count || 2} раза подряд`;
      case 'setMoney': return p.money < (a.amount || 1000) ? `Денег станет ровно ${m(a.amount || 1000)}: +${m((a.amount || 1000) - p.money)}` : `Денег станет ровно ${m(a.amount || 1000)}: −${m(p.money - (a.amount || 1000))}`;
      case 'percent': return `Отдаёшь ${a.percent || 20}% наличных: ${m(Math.floor(Math.max(0, p.money) * (a.percent || 20) / 100))}${toParking}`;
      case 'houses': return a.count > 0 ? `Получаешь ${a.count} бесплатных дома (если есть где строить)` : `Теряешь ${-a.count} дома`;
      case 'buyNext': return 'Идёшь на ближайшее свободное поле — можно его купить';
      case 'moveToType': return a.kind === 'parking' ? 'Едешь на парковку' + (this.rules.parkingPaysJackpot && this.jackpot ? ` и забираешь копилку ${m(this.jackpot)}` : '') : 'Перемещаешься';
      case 'heal': return this.combatOn() ? `Лечишься: +${a.amount} ХП` : `Получаешь +${m(a.amount)}`;
      case 'hurt': return this.combatOn() ? `Теряешь ${a.amount} ХП (до нокаута не опустит)` : `Платишь ${m(a.amount)}`;
      case 'ult': return this.heroOf(p) ? `Суперспособность заряжается на +${a.amount}%` : `Получаешь +${m(a.amount * 2)}`;
      case 'shield': return 'Щит: следующая аренда, налог или атака на тебя не сработает';
      case 'poorBonus': { const poorest = this.alive().slice().sort((x, y) => x.money - y.money)[0] === p; return poorest ? `Ты беднее всех — получаешь ${m(a.big)}` : `Получаешь ${m(a.small)} (беднейший получил бы ${m(a.big)})`; }
      case 'richTax': { const richest = this.alive().slice().sort((x, y) => y.money - x.money)[0] === p; return richest ? `Ты богаче всех — платишь ${a.percent}% наличных: ${m(Math.floor(Math.max(0, p.money) * a.percent / 100))}` : 'Ты не самый богатый — налог тебя не касается'; }
      case 'storm': return 'У каждого игрока самое застроенное поле теряет 1 дом';
      case 'healAll': return this.combatOn() ? `Все игроки лечатся на +${a.amount} ХП` : 'Ничего не происходит';
      case 'freeUnmortgage': return 'Самое дорогое заложенное поле выкупается бесплатно';
      case 'forceMortgage': return 'Самое дешёвое поле без домов уходит в залог, денег не получаешь';
      case 'givePoorest': { const q = others.slice().sort((x, y) => x.money - y.money)[0]; return q ? `Отдаёшь ${m(a.amount)} самому бедному — ${q.name}` : ''; }
      case 'takeRichest': { const q = others.slice().sort((x, y) => y.money - x.money)[0]; return q ? `Самый богатый — ${q.name} — платит тебе ${m(a.amount)}` : ''; }
      default: return '';
    }
  }

  drawCard(p, deck) {
    if (!this.decks[deck].length) this.decks[deck] = this.shuffled(this.cards[deck].length);
    let card = this.cards[deck][this.decks[deck].shift()];
    if (this.hasRole(p, 'dealer')) {
      if (isBad(card.action)) {   // одна попытка заменить плохую карточку
        if (!this.decks[deck].length) this.decks[deck] = this.shuffled(this.cards[deck].length);
        card = this.cards[deck][this.decks[deck].shift()];
        this.say(`${p.name} (Раздающий) меняет плохую карточку`);
      }
    }
    this.lastCard = { id: this.seq + 1, deck, text: card.text, pid: p.id, effect: this.describe(p, card.action) };
    this.trail(p, -1, 'c');   // остановка: фишка ждёт, пока все прочитают карточку
    this.say(`${deck === 'chance' ? 'Шанс' : 'Благотворительный фонд'}: ${card.text}`);
    this.applyAction(p, card.action, card.text);
  }

  applyAction(p, a, why = '') {
    const others = this.alive().filter(q => q !== p);
    switch (a.type) {
      case 'money':
        if (a.amount >= 0) { p.money += a.amount; if (a.amount > 0) this.logTransfer({ from: null, to: p.id, amount: a.amount, reason: why || 'карточка' }); }
        else this.pay(p, null, -a.amount, why || 'карточка', true);
        break;
      case 'moveTo': {
        const target = a.cellName ? this.cells.findIndex(c => c.name === a.cellName) : a.cell;
        if (target >= 0 && target < this.N) this.moveTo(p, target);
        break;
      }
      case 'move': this.move(p, a.steps); break;
      case 'jail': this.sendToJail(p); break;
      case 'jailCard': p.jailCards++; break;
      case 'perProperty': {
        const n = this.ownedBy(p.id).length;
        const sum = a.amount * n;
        if (sum > 0) { p.money += sum; this.logTransfer({ from: null, to: p.id, amount: sum, reason: why || 'за поля' }); }
        else if (sum < 0) this.pay(p, null, -sum, why || 'за поля', true);
        break;
      }
      case 'randomCell': {
        const ring = this.rings[this.rk(p)[0]];
        const opts = ring.filter(j => j !== p.pos && !['gotojail', 'jail'].includes(this.cells[j].type));
        const target = opts[Math.floor(this.rng() * opts.length)];
        this.trail(p, target, 'j'); p.pos = target; this.land(p, true);
        break;
      }
      case 'strategy': {
        const kd = this.dealCard(p);
        if (kd) { this.lastStrat = { id: ++this.stratSeq, pid: p.id, kind: 'hidden', text: 'получил стратегическую карту', got: true }; this.say(`${p.name} получает стратегическую карту`); }
        break;
      }
      case 'repairs': {
        let houses = 0, hotels = 0;
        for (const i of this.ownedBy(p.id)) {
          const h = this.own[i].houses;
          if (h >= this.rules.maxHouses) hotels++; else houses += h;
        }
        const sum = houses * a.house + hotels * a.hotel;
        if (sum > 0) { this.say(`Ремонт: ${this.money(sum)}`); this.pay(p, null, sum, why || 'ремонт', true); }
        break;
      }
      case 'fromEach': for (const q of others) this.pay(q, p, a.amount, why || `подарок ${p.name}`); break;
      case 'toEach': for (const q of others) this.pay(p, q, a.amount, why || `выплата ${q.name}`); break;
      case 'nearest': {
        const [r, k] = this.rk(p);
        const ring = this.rings[r];
        for (let s = 1; s <= ring.length; s++) {
          const j = ring[(k + s) % ring.length];
          if (this.cells[j].type === a.kind) { this.moveTo(p, j); break; }
        }
        break;
      }
      case 'jackpot':
        this.say(this.jackpot > 0 ? `${p.name} забирает копилку ${this.money(this.jackpot)}!` : `Копилка пуста — ${p.name} ничего не получает`);
        if (this.jackpot > 0) this.logTransfer({ from: null, to: p.id, amount: this.jackpot, reason: 'копилка налогов' });
        p.money += this.jackpot; this.jackpot = 0;
        break;
      case 'extraTurn':
        if (p === this.cur()) this.canRollAgain = true;
        break;
      case 'extraTurns':
        // «+2 хода» на колесе: после этого хода игрок ходит ещё N раз подряд
        p.extraRolls = (p.extraRolls || 0) + (a.count || 2);
        this.say(`${p.name} получает ${a.count || 2} дополнительных хода!`);
        break;
      case 'setMoney': {
        // «=1000»: деньги становятся ровно столько
        const v = a.amount || 1000;
        if (p.money < v) p.money = v;
        else this.pay(p, null, p.money - v, why || 'колесо', true);
        break;
      }
      case 'percent': {
        // «-20%»: отдать в банк процент от наличных
        const sum = Math.floor(Math.max(0, p.money) * (a.percent || 20) / 100);
        if (sum > 0) { this.say(`${p.name} отдаёт ${a.percent || 20}% — ${this.money(sum)}`); this.pay(p, null, sum, why || 'колесо', true); }
        break;
      }
      case 'houses': {
        // +2 / -2 дома (если возможно)
        let left = Math.abs(a.count || 2);
        const mine = this.ownedBy(p.id).filter(i => this.cells[i].type === 'property');
        if (a.count > 0) {
          const ok = mine.filter(i => !this.own[i].mortgaged && (this.cells[i].solo || this.hasFullSet(p.id, this.cells[i].group)));
          while (left > 0) {
            const cand = ok.filter(i => this.own[i].houses < this.rules.maxHouses).sort((x, y) => this.own[x].houses - this.own[y].houses);
            if (!cand.length) break;
            this.own[cand[0]].houses++; left--;
          }
          const got = Math.abs(a.count) - left;
          this.say(got ? `${p.name} получает ${got} бесплатных дома` : `${p.name}: строить негде — домов нет`);
        } else {
          while (left > 0) {
            const cand = mine.filter(i => this.own[i].houses > 0).sort((x, y) => this.own[y].houses - this.own[x].houses);
            if (!cand.length) break;
            this.own[cand[0]].houses--; left--;
          }
          const lost = Math.abs(a.count) - left;
          this.say(lost ? `${p.name} теряет ${lost} дома` : `${p.name}: домов нет — терять нечего`);
        }
        break;
      }
      case 'buyNext': {
        // «Купи следующее»: идёшь на ближайшее свободное поле и можешь купить его
        const [r, k] = this.rk(p);
        const ring = this.rings[r];
        for (let s = 1; s <= ring.length; s++) {
          const j = ring[(k + s) % ring.length];
          const t = this.cells[j].type;
          if (['property', 'station', 'utility'].includes(t) && !this.own[j]) { this.moveTo(p, j); break; }
        }
        break;
      }
      case 'moveToType': {
        // сначала ищем клетку на своём этаже, потом на любом (переход на другой этаж)
        const [r, k] = this.rk(p);
        const ring = this.rings[r];
        let target = -1;
        for (let s = 1; s <= ring.length; s++) {
          const j = ring[(k + s) % ring.length];
          if (this.cells[j].type === a.kind) { target = j; break; }
        }
        if (target < 0) target = this.cells.findIndex(c => c.type === a.kind);
        if (target >= 0) { this.moveTo(p, target); break; }
        // на карте нет такой клетки: «парковка» просто отдаёт копилку
        if (a.kind === 'parking' && this.rules.parkingPaysJackpot && this.jackpot > 0) {
          this.say(`${p.name} забирает копилку налогов ${this.money(this.jackpot)}!`);
          this.logTransfer({ from: null, to: p.id, amount: this.jackpot, reason: 'копилка налогов' });
          p.money += this.jackpot; this.jackpot = 0;
        } else {
          // клетки нет на карте (например, парковки на «Казахстане» и «Мини») — вместо пустого сектора бонус
          const bonus = 150;
          this.say(`${p.name}: на этой карте нет такой клетки — бонус ${this.money(bonus)}!`);
          this.logTransfer({ from: null, to: p.id, amount: bonus, reason: 'бонус колеса' });
          p.money += bonus;
        }
        break;
      }
      case 'heal':
        if (this.combatOn()) p.hp = Math.min(this.maxHp(p), (p.hp ?? this.maxHp(p)) + a.amount);
        else { p.money += a.amount; this.logTransfer({ from: null, to: p.id, amount: a.amount, reason: why || 'карточка' }); }
        break;
      case 'hurt':
        if (this.combatOn()) p.hp = Math.max(1, (p.hp ?? this.maxHp(p)) - a.amount);
        else this.pay(p, null, a.amount, why || 'карточка', true);
        break;
      case 'ult':
        if (this.heroOf(p)) { const was = p.ult || 0; p.ult = Math.min(100, was + a.amount); if (p.ult >= 100 && was < 100) this.say(`${p.name}: суперспособность готова!`); }
        else { p.money += a.amount * 2; this.logTransfer({ from: null, to: p.id, amount: a.amount * 2, reason: why || 'карточка' }); }
        break;
      case 'shield': p.immune = true; break;
      case 'poorBonus': {
        const poorest = this.alive().slice().sort((x, y) => x.money - y.money)[0] === p;
        const v = poorest ? a.big : a.small;
        p.money += v; this.logTransfer({ from: null, to: p.id, amount: v, reason: why || 'пособие' });
        break;
      }
      case 'richTax': {
        const richest = this.alive().slice().sort((x, y) => y.money - x.money)[0] === p;
        if (richest) { const sum = Math.floor(Math.max(0, p.money) * a.percent / 100); if (sum > 0) this.pay(p, null, sum, why || 'налог на богатство', true); }
        break;
      }
      case 'storm': {
        let n = 0;
        for (const q of this.alive()) {
          const c = this.ownedBy(q.id).filter(i => this.own[i].houses > 0).sort((x, y) => this.own[y].houses - this.own[x].houses);
          if (c.length) { this.own[c[0]].houses--; n++; }
        }
        this.say(n ? `Ураган сносит ${n} дом.` : 'Ураган прошёл мимо — домов нет');
        break;
      }
      case 'healAll':
        if (this.combatOn()) for (const q of this.alive()) q.hp = Math.min(this.maxHp(q), (q.hp ?? this.maxHp(q)) + a.amount);
        break;
      case 'freeUnmortgage': {
        const m = this.ownedBy(p.id).filter(i => this.own[i].mortgaged).sort((x, y) => (this.cells[y].price || 0) - (this.cells[x].price || 0));
        if (m.length) { this.own[m[0]].mortgaged = false; this.say(`${p.name} бесплатно выкупает ${this.cells[m[0]].name}`); }
        else this.say(`${p.name}: заложенных полей нет`);
        break;
      }
      case 'forceMortgage': {
        // принудительный залог без получения денег
        const m = this.ownedBy(p.id).filter(i => !this.own[i].mortgaged && !this.own[i].houses)
          .sort((x, y) => (this.cells[x].price || 0) - (this.cells[y].price || 0));
        if (m.length) { this.own[m[0]].mortgaged = true; this.say(`${p.name} закладывает ${this.cells[m[0]].name} без денег`); }
        else this.say(`${p.name}: закладывать нечего`);
        break;
      }
      case 'givePoorest': {
        const q = others.slice().sort((x, y) => x.money - y.money)[0];
        if (q) { this.say(`${p.name} отдаёт ${this.money(a.amount)} самому бедному — ${q.name}`); this.pay(p, q, a.amount, why || 'помощь бедному'); }
        break;
      }
      case 'takeRichest': {
        const q = others.slice().sort((x, y) => y.money - x.money)[0];
        if (q) { this.say(`${q.name} (самый богатый) платит ${this.money(a.amount)} игроку ${p.name}`); this.pay(q, p, a.amount, why || 'колесо'); }
        break;
      }
      default: break;
    }
  }

  nextTurn() {
    if (this.phase === 'finished') return;
    this.auction = null;
    let i = this.turn;
    for (let k = 0; k < this.players.length; k++) {
      i = (i + 1) % this.players.length;
      if (!this.players[i].bankrupt) break;
    }
    if (i <= this.turn) {
      this.round++;
      if (this.rules.maxRounds > 0 && this.round > this.rules.maxRounds) { this.finishByWorth(); return; }
      if (this.rules.maxRounds > 0) this.say(`Круг ${this.round} из ${this.rules.maxRounds}`);
    }
    // «Заморозка»: игрок пропускает ход
    for (let guard = 0; guard < this.players.length && this.players[i].frozen > 0; guard++) {
      this.players[i].frozen--;
      this.say(`${this.players[i].name} пропускает ход`);
      if (this.players[i].frozen <= 0) this.releaseTraps(this.players[i]);
      let j = i;
      for (let k = 0; k < this.players.length; k++) { j = (j + 1) % this.players.length; if (!this.players[j].bankrupt) break; }
      i = j;
    }
    this.turn = i;
    this.turnSeq = (this.turnSeq || 0) + 1;
    for (const k in this.marks) if (this.marks[k].until <= this.turnSeq) { this.say(`${this.marks[k].kind === 'olympic' ? 'Олимпиада' : 'Молния'} на ${this.cells[k].name} закончилась`); delete this.marks[k]; }
    this.phase = 'roll';
    // в минусе и продать нечего — сразу банкрот, иначе игрок сначала выходит из минуса
    const np = this.players[i];
    if (this.combatOn() && np.hp != null) np.hp = Math.min(this.maxHp(np), np.hp + 5);   // понемногу восстанавливается
    if (np.loan) {
      np.loan.turns--;
      if (np.loan.turns <= 0) { const v = np.loan.amount; np.loan = null; this.say(`${np.name} возвращает кредит ${this.money(v)}`); this.pay(np, null, v, 'возврат кредита'); }
    }
    if (np.money < 0) {
      if (this.liquidValue(np) < 0) { this.say(`${np.name} не может выйти из минуса`); this.bankrupt(np); return; }
      this.say(`${np.name}: ты в минусе ${this.money(np.money)} — продай дома или заложи поля, потом бросай кубики`);
    }
    this.doubles = 0;
    this.canRollAgain = false;
    this.turnStartedAt = this.now();
    this.say(`Ходит ${this.cur().name}`);
  }

  // ---------- проверки для кнопок ----------
  // ульта Кирпича: дом на любом своём поле (без группы), но не на заложенном и не выше отеля
  canFreeHouse(p, i) {
    const c = this.cells[i], o = this.own[i];
    if (!c || !o || o.owner !== p.id || c.type !== 'property') return 'Выбери своё поле';
    if (o.mortgaged) return 'Поле в залоге';
    if (o.houses >= this.rules.maxHouses) return 'Уже отель';
    return null;
  }
  canBuild(pid, i, free = false) {
    const c = this.cells[i], o = this.own[i];
    if (!c) return 'Нет такой клетки';
    if (!o || o.owner !== pid || c.type !== 'property') return 'Это не твоё поле';
    if (this.rules.buildOnlyOnOwnTurn && (this.cur().id !== pid || !['roll', 'done'].includes(this.phase))) return 'Строить можно только в свой ход';
    if (!c.solo && !this.hasFullSet(pid, c.group)) return 'Нужна вся группа полей';
    const g = this.groupCells(c.group);
    if (g.some(j => this.own[j].mortgaged)) return 'В группе есть заложенное поле';
    if (o.houses >= this.rules.maxHouses) return 'Уже отель';
    if (this.rules.evenBuild && o.houses > Math.min(...g.map(j => this.own[j].houses))) return 'Строй равномерно';
    if (!free && this.player(pid).money < this.houseCost(this.player(pid), i)) return 'Не хватает денег';
    return null;
  }
  // Автопродажа: дома (по одному, равномерно), потом залог полей — пока не хватит на долги
  // Честные кубики: у каждого игрока свой перемешанный «мешочек» из всех 36 комбинаций.
  // За каждые 36 бросков у всех одинаковый набор сумм — никому не везёт сильно больше других.
  fairPair(p) {
    if (!p.diceBag || !p.diceBag.length) {
      const bag = [];
      for (let a = 1; a <= 6; a++) for (let b = 1; b <= 6; b++) bag.push([a, b]);
      for (let i = bag.length - 1; i > 0; i--) { const j = Math.floor(this.rng() * (i + 1)); [bag[i], bag[j]] = [bag[j], bag[i]]; }
      p.diceBag = bag;
    }
    return p.diceBag.pop().slice();
  }
  liquidate(p) {
    const need = () => -p.money;   // в минусе: продаём, пока не выйдем в ноль
    const sold = [];
    let guard = 0;
    while (need() > 0 && guard++ < 500) {
      const withHouses = this.ownedBy(p.id).filter(i => !this.canSellHouse(p.id, i))
        .sort((a, b) => this.own[b].houses - this.own[a].houses);
      if (withHouses.length) {
        const i = withHouses[0], c = this.cells[i];
        const v = Math.floor(c.house * this.houseRefund(p));
        this.own[i].houses--; p.money += v;
        this.logTransfer({ from: null, to: p.id, amount: v, reason: 'продал дом: ' + c.name });
        sold.push(`дом на ${c.name} (+${this.money(v)})`);
        continue;
      }
      const canMort = this.ownedBy(p.id).filter(i => !this.canMortgage(p.id, i))
        .sort((a, b) => (this.cells[a].price || 0) - (this.cells[b].price || 0));
      if (!canMort.length) break;
      const i = canMort[0];
      const v = Math.floor(this.cells[i].price * this.mortRate(p));
      this.own[i].mortgaged = true; p.money += v;
      this.logTransfer({ from: null, to: p.id, amount: v, reason: 'залог: ' + this.cellName(i) });
      sold.push(`залог ${this.cellName(i)} (+${this.money(v)})`);
    }
    if (sold.length) this.say(`${p.name}: автоматически — ${sold.join(', ')}`);
    if (need() > 0) return false;
    this.settleDebts(p);
    this.say(`${p.name} покрыл долг и остаётся в игре`);
    return true;
  }

  // Стоимость поля в сделке: цена (заложенное — сколько дают за залог) + дома
  tradeValue(i) {
    const c = this.cells[i], o = this.own[i];
    if (!o) return 0;
    const base = o.mortgaged ? Math.floor((c.price || 0) * this.rules.mortgageRate) : (c.price || 0);
    return base + (o.houses || 0) * (c.house || 0);
  }
  // Честная сделка: стороны близки по стоимости, и нельзя забрать все поля игрока только за деньги
  tradeUnfair(p, to, giveCells, getCells, giveMoney, getMoney) {
    if (this.rules.fairTrades === false) return '';
    const give = giveCells.reduce((s, i) => s + this.tradeValue(i), 0) + giveMoney;
    const get = getCells.reduce((s, i) => s + this.tradeValue(i), 0) + getMoney;
    const ratio = this.rules.fairTradeRatio || 0.6;
    const lo = Math.min(give, get), hi = Math.max(give, get);
    if (hi > 0 && lo < hi * ratio) {
      return `Нечестная сделка: ты отдаёшь на ${this.money(give)}, получаешь на ${this.money(get)}. Разница должна быть не больше ${Math.round((1 - ratio) * 100)}%`;
    }
    const theirs = this.ownedBy(to.id).length, mine = this.ownedBy(p.id).length;
    if (getCells.length && getCells.length === theirs && !giveCells.length)
      return `Нельзя забрать все поля ${to.name} только за деньги — отдай взамен хотя бы одно своё поле`;
    if (giveCells.length && giveCells.length === mine && !getCells.length && mine > 1)
      return 'Нельзя отдать все свои поля только за деньги — попроси взамен хотя бы одно поле';
    return '';
  }

  canSellHouse(pid, i) {
    const c = this.cells[i], o = this.own[i];
    if (!o || o.owner !== pid || !o.houses) return 'Нет домов';
    const g = this.groupCells(c.group);
    if (this.rules.evenBuild && o.houses < Math.max(...g.map(j => (this.own[j] && this.own[j].owner === o.owner) ? this.own[j].houses : 0))) return 'Продавай равномерно';
    return null;
  }
  canMortgage(pid, i) {
    const o = this.own[i];
    if (!o || o.owner !== pid) return 'Это не твоё поле';
    if (o.mortgaged) return 'Уже в залоге';
    const c = this.cells[i];
    if (c.group && this.groupCells(c.group).some(j => this.own[j] && this.own[j].owner === pid && this.own[j].houses > 0)) return 'Сначала продай дома в группе';
    return null;
  }
  unmortgageCost(i) {
    const c = this.cells[i], o = this.own[i];
    const rate = o ? this.mortRate(this.player(o.owner)) : this.rules.mortgageRate;
    return Math.ceil(c.price * rate * (1 + this.rules.unmortgageInterest));
  }
  canUnmortgage(pid, i) {
    const o = this.own[i];
    if (!o || o.owner !== pid || !o.mortgaged) return 'Поле не в залоге';
    if (this.player(pid).money < this.unmortgageCost(i)) return 'Не хватает денег';
    return null;
  }

  validateTradeCells(p, cells) {
    for (const i of cells) {
      const o = this.own[i];
      if (!o || o.owner !== p.id) this.fail(`${this.cellName(i)} не принадлежит ${p.name}`);
      const g = this.cells[i].group;
      if (g && this.groupHasHouses(g)) this.fail(`В группе «${this.cellName(i)}» есть дома`);
    }
  }

  // ---------- главное: действие игрока ----------
  act(pid, a) {
    this.actNo++;
    this._act(pid, a);
    this.checkCapital();
  }

  _act(pid, a) {
    const p = this.player(pid);
    if (!p) this.fail('Нет такого игрока');
    if (this.phase === 'lobby') this.fail('Игра ещё не началась');
    if (this.phase === 'finished') this.fail('Игра окончена');
    if (p.bankrupt) this.fail('Ты банкрот');
    const isCur = this.cur().id === pid;
    const mine = () => { if (!isCur) this.fail('Сейчас не твой ход'); };
    const noDebts = () => { if (p.money < 0) this.fail(`Ты в минусе (${this.money(p.money)}): продай дома или заложи поля`); };
    const cell = Number(a.cell);
    if (isCur) this.turnStartedAt = this.now();

    switch (a.type) {
      case 'ult': { mine(); noDebts(); this.useUlt(p, a); break; }
      case 'attack': { mine(); noDebts(); this.attack(p, String(a.target || '')); break; }
      case 'use_card': {
        mine(); noDebts();
        const kind = String(a.card || '');
        const info = Game.STRAT[kind];
        if (!info) this.fail('Нет такой карты');
        if (!(p.hand || []).includes(kind)) this.fail('Этой карты нет в руке');
        if (info.mode === 'auto') this.fail('Эта карта срабатывает сама');
        if (p.usedCardTurn === this.turnSeq) this.fail('За ход можно сыграть только одну карту');
        if (info.mode === 'roll' && (this.phase !== 'roll' || p.jail)) this.fail('Эту карту играют вместо броска кубиков (до броска)');
        if (info.mode === 'any' && !['roll', 'done'].includes(this.phase)) this.fail('Сейчас нельзя');
        if (info.mode === 'done' && this.phase !== 'done') this.fail('Эту карту играют после своего хода');
        let tgt = null;
        if (info.target) {
          tgt = this.player(a.target);
          if (!tgt || tgt.bankrupt || tgt === p) this.fail('Выбери другого игрока');
        }
        p.usedCardTurn = this.turnSeq;
        const roll = n => { this.dice = [Math.abs(n)]; this.rollId = (this.rollId || 0) + 1; this.phase = 'done'; this.move(p, n); };
        switch (kind) {
          case 'fwd3': this.stratUse(p, kind, 'идёт на 3 вперёд'); roll(3); break;
          case 'back3': this.stratUse(p, kind, 'идёт на 3 назад'); roll(-3); break;
          case 'choose': {
            const n = Math.floor(Number(a.steps) || 0);
            if (n < 1 || n > 4) { p.usedCardTurn = null; this.fail('От 1 до 4'); }
            this.stratUse(p, kind, `идёт на ${n}`); roll(n); break;
          }
          case 'jump': {
            this.stratUse(p, kind, `встаёт на клетку игрока ${tgt.name}`);
            this.phase = 'done'; this.rollId = (this.rollId || 0) + 1;
            this.trail(p, tgt.pos, 'j'); p.pos = tgt.pos; p.ring = tgt.ring; this.land(p, true);
            break;
          }
          case 'swap': {
            this.stratUse(p, kind, `меняется местами с ${tgt.name}`);
            this.phase = 'done'; this.rollId = (this.rollId || 0) + 1;
            const pp = p.pos, pr = p.ring, tp = tgt.pos, tr = tgt.ring || 0;
            this.trail(p, tp, 'j'); p.pos = tp; p.ring = tr;
            this.trail(tgt, pp, 'j'); tgt.pos = pp; tgt.ring = pr;
            if (tgt.jail) { tgt.jail = false; tgt.jailTurns = 0; }
            this.land(p, true);
            break;
          }
          case 'steal': {
            if (this.isHero(tgt, 'sheriff')) { this.stratUse(p, kind, `пытается ограбить шерифа ${tgt.name} — не вышло`); break; }
            this.stratUse(p, kind, `забирает 300 у ${tgt.name}`);
            this.pay(tgt, p, 300, 'карта «Грабёж»');
            break;
          }
          case 'repair': {
            this.stratUse(p, kind, 'капремонт всем соперникам');
            for (const q of this.alive()) {
              if (q === p || this.sameTeam(q, p)) continue;
              let houses = 0, hotels = 0;
              for (const i of this.ownedBy(q.id)) { const h = this.own[i].houses; if (h >= this.rules.maxHouses) hotels++; else houses += h; }
              const sum = houses * 60 + hotels * 200;
              if (sum > 0) this.pay(q, null, sum, 'карта «Капремонт»', true);
            }
            break;
          }
          case 'arrest': {
            this.stratUse(p, kind, `${tgt.name} отправляется в тюрьму`);
            this.sendToJail(tgt);
            break;
          }
          case 'parking': {
            const pk = this.cells.findIndex(c => c.type === 'parking');
            if (pk < 0) { p.usedCardTurn = null; this.fail('На этой карте нет парковки'); }
            this.stratUse(p, kind, `${tgt.name} едет на парковку`);
            this.trail(tgt, pk, 'j'); tgt.pos = pk; tgt.ring = this.ringOf[pk][0];
            if (this.sameTeam(p, tgt) && this.rules.parkingPaysJackpot && this.jackpot > 0) {
              this.logTransfer({ from: null, to: tgt.id, amount: this.jackpot, reason: 'копилка налогов с парковки' }); tgt.money += this.jackpot; this.jackpot = 0;
            }
            break;
          }
          case 'wheel': {
            this.stratUse(p, kind, 'крутит колесо фортуны');
            this.phase = 'wheel';
            break;
          }
          case 'fwd6': this.stratUse(p, kind, 'делает рывок на 6'); roll(6); break;
          case 'tostart': {
            const st = this.rings[this.rk(p)[0]].find(j => this.cells[j].type === 'start');
            const target = st !== undefined ? st : this.cells.findIndex(c => c.type === 'start');
            this.stratUse(p, kind, 'едет домой на СТАРТ');
            this.phase = 'done'; this.rollId = (this.rollId || 0) + 1;
            this.moveTo(p, target);
            break;
          }
          case 'dice3': {
            const ds = [0, 0, 0].map(() => 1 + Math.floor(this.rng() * 6));
            const sum3 = ds.reduce((x, y) => x + y, 0);
            this.stratUse(p, kind, `бросает три кубика: ${ds.join(' + ')} = ${sum3}`);
            this.dice = ds; this.rollId = (this.rollId || 0) + 1; this.phase = 'done'; this.move(p, sum3);
            break;
          }
          case 'teleport': {
            const ring = this.rings[this.rk(p)[0]];
            const opts = ring.filter(j => j !== p.pos && !['gotojail', 'jail'].includes(this.cells[j].type));
            const target = opts[Math.floor(this.rng() * opts.length)];
            this.stratUse(p, kind, `телепортируется на «${this.cells[target].name}»`);
            this.phase = 'done'; this.rollId = (this.rollId || 0) + 1;
            this.trail(p, target, 'j'); p.pos = target; this.land(p, true);
            break;
          }
          case 'bonus': {
            this.stratUse(p, kind, 'получает премию 200');
            p.money += 200; this.logTransfer({ from: null, to: p.id, amount: 200, reason: 'карта «Премия»' });
            break;
          }
          case 'lottery': {
            const win = this.rng() < 0.5;
            this.lastCoin = { id: (this.lastCoin ? this.lastCoin.id : 0) + 1, pid: p.id, win };   // клиент подбросит монетку
            this.stratUse(p, kind, win ? 'выиграл в лотерею 350!' : 'проиграл в лотерею 100');
            if (win) { p.money += 350; this.logTransfer({ from: null, to: p.id, amount: 350, reason: 'карта «Лотерея»' }); }
            else this.pay(p, null, 100, 'карта «Лотерея»', true);
            break;
          }
          case 'robin': {
            const all = this.alive().slice().sort((a2, b2) => this.liquidValue(b2) - this.liquidValue(a2));
            const rich = all.find(q => q !== p) || all[0];
            const poor = all[all.length - 1];
            this.stratUse(p, kind, `${rich.name} отдаёт 150 игроку ${poor.name}`);
            if (rich !== poor) this.pay(rich, poor, 150, 'карта «Робин Гуд»');
            break;
          }
          case 'taxall': {
            this.stratUse(p, kind, 'вводит налог для всех соперников');
            for (const q of this.alive()) {
              if (q === p || this.sameTeam(q, p)) continue;
              this.pay(q, null, 50, 'карта «Налог для всех»', true);
            }
            break;
          }
          case 'freeze': {
            this.stratUse(p, kind, `${tgt.name} пропустит следующий ход`);
            tgt.frozen = (tgt.frozen || 0) + 1;
            break;
          }
          case 'audit': {
            const n = this.ownedBy(tgt.id).length;
            this.stratUse(p, kind, `ревизия у ${tgt.name}: ${n} пол. × 30`);
            if (n > 0) this.pay(tgt, null, 30 * n, 'карта «Ревизия»', true);
            break;
          }
          case 'auction': {
            const ci = Math.floor(Number(a.cell));
            const cc = this.cells[ci];
            if (!cc || !['property', 'station', 'utility'].includes(cc.type) || this.own[ci]) { p.usedCardTurn = null; this.fail('Выбери свободную территорию'); }
            const back = this.phase;
            this.stratUse(p, kind, `выставляет на аукцион: ${this.cellName(ci)}`);
            this.startAuction(ci);
            this.auction.ret = back;   // после торгов ход продолжается с того же места
            break;
          }
          case 'housecheap': case 'housedear': {
            const k = kind === 'housecheap' ? 0.5 : 1.5;
            this.houseMod = { k, until: this.turnSeq + this.alive().length * 2, by: p.id };
            this.stratUse(p, kind, kind === 'housecheap' ? 'два круга дома у всех на 50% дешевле' : 'два круга дома у всех на 50% дороже');
            break;
          }
          case 'pickpocket': {
            const th = (tgt.hand || []);
            if (this.isHero(tgt, 'sheriff')) { this.stratUse(p, kind, `шериф ${tgt.name} не даёт себя обокрасть`); break; }
            if (!th.length) { this.stratUse(p, kind, `у ${tgt.name} нет карт — карманник ушёл ни с чем`); break; }
            const k2 = th.splice(Math.floor(this.rng() * th.length), 1)[0];
            p.hand = p.hand || [];
            if (p.hand.length < this.handMax()) p.hand.push(k2);
            this.stratUse(p, kind, `вытаскивает карту у ${tgt.name}`);
            break;
          }
        }
        break;
      }
      case 'roll': {
        mine(); noDebts();
        const again = this.phase === 'done' && this.canRollAgain;
        if (this.phase !== 'roll' && !again) this.fail('Сейчас нельзя бросать');
        this.canRollAgain = false;
        // «Несколько кубиков»: можно бросить 1, 2 или 3 кубика (дубль — только с двумя)
        let count = this.rules.multiDice ? Math.floor(Number(a.count) || 2) : 2;
        if (![1, 2, 3].includes(count) || p.jail) count = 2;
        const dice = count === 2 ? this.fairPair(p) : []; if (count !== 2) for (let k = 0; k < count; k++) dice.push(1 + Math.floor(this.rng() * 6));
        // режим разработчика: игрок сам задаёт значения кубиков
        if (p.dev && Array.isArray(a.dice) && a.dice.length === dice.length) {
          for (let k = 0; k < dice.length; k++) dice[k] = Math.min(6, Math.max(1, Math.floor(Number(a.dice[k]) || 1)));
          this.say(`[тест] ${p.name} выбрал кубики`);
        }
        const d1 = dice[0], d2 = dice[1] || 0;
        const sum = dice.reduce((x, y) => x + y, 0);
        this.dice = dice;
        this.rollId = (this.rollId || 0) + 1;
        const dbl = count === 2 && d1 === d2;
        this.say(`${p.name} бросает ${dice.join(' и ')}${dbl ? ' — дубль!' : ''}`);
        this.phase = 'done';
        if (p.jail) {
          if (dbl) {
            p.jail = false; p.jailTurns = 0;
            this.say(`${p.name} выходит из тюрьмы`);
            this.move(p, sum);
          } else {
            p.jailTurns++;
            if (p.jailTurns >= this.rules.maxJailTurns) {
              this.say(`${p.name} платит штраф ${this.money(this.jailFine(p))} и выходит`);
              p.jail = false; p.jailTurns = 0;
              this.pay(p, null, this.jailFine(p), 'тюрьма', true);
              this.move(p, sum);
            }
          }
        } else {
          // Скоростной кубик: третий особый кубик к обычному броску
          let steps = sum;
          if (this.rules.speedDie && count === 2) {
            const faces = ['+1', '+2', '+3', 'star', 'again', '+6'];
            const f = faces[Math.floor(this.rng() * faces.length)];
            this.speed = { face: f, rollId: this.rollId };
            if (f === 'star') { steps = d1 * d2; this.say(`Скоростной кубик: ★ — кубики перемножаются: ${d1}×${d2} = ${steps}`); }
            else if (f === 'again') { this.canRollAgain = true; this.say('Скоростной кубик: ещё один бросок после хода!'); }
            else { steps = sum + Number(f.slice(1)); this.say(`Скоростной кубик: ${f} — идёшь на ${steps}`); }
          } else this.speed = null;
          if (dbl) {
            this.doubles++;
            if (this.isHero(p, 'racer')) { p.money += 80; this.logTransfer({ from: null, to: p.id, amount: 80, reason: 'Турбо: дубль' }); }
            if (this.rules.threeDoublesToJail && this.doubles >= 3) {
              this.say('Три дубля подряд!');
              this.sendToJail(p);
              break;
            }
            this.canRollAgain = true;
          }
          if (p.slowed > 0 && steps > 2) { steps = Math.max(1, steps - 2); p.slowed = 0; this.say(`${p.name} проклят: идёт на ${steps}`); }
          this.move(p, steps);
        }
        break;
      }
      case 'dev_goto': {
        // режим разработчика: сразу встать на любую клетку (вместо броска)
        mine(); noDebts();
        if (!p.dev) this.fail('Нужен режим разработчика');
        if (this.phase !== 'roll') this.fail('Можно только вместо броска');
        const cell = Math.floor(Number(a.cell));
        if (!(cell >= 0 && cell < this.N)) this.fail('Нет такой клетки');
        if (p.jail) { p.jail = false; p.jailTurns = 0; }
        this.phase = 'done';
        this.canRollAgain = false;
        this.say(`[тест] ${p.name} переходит на «${this.cells[cell].name}»`);
        this.moveTo(p, cell);
        break;
      }
      case 'dev_money': {
        if (!p.dev) this.fail('Нужен режим разработчика');
        const amt = Math.floor(Number(a.amount) || 1000);
        p.money += amt;
        this.logTransfer({ from: null, to: p.id, amount: amt, reason: 'тест' });
        this.say(`[тест] ${p.name} +${this.money(amt)}`);
        break;
      }
      case 'jail_pay': {
        mine(); noDebts();
        if (!p.jail || this.phase !== 'roll') this.fail('Ты не в тюрьме');
        if (p.money < this.jailFine(p)) this.fail('Не хватает денег');
        this.pay(p, null, this.jailFine(p), 'тюрьма', true);
        p.jail = false; p.jailTurns = 0;
        this.say(`${p.name} заплатил залог и вышел из тюрьмы`);
        break;
      }
      case 'jail_card': {
        mine();
        if (!p.jail || this.phase !== 'roll') this.fail('Ты не в тюрьме');
        if (!p.jailCards) this.fail('Нет карточки');
        p.jailCards--; p.jail = false; p.jailTurns = 0;
        this.say(`${p.name} использовал карточку и вышел из тюрьмы`);
        break;
      }
      case 'buy': {
        mine();
        if (this.phase !== 'decide') this.fail('Нечего покупать');
        const i = p.pos, c = this.cells[i];
        if (c.auctionOnly) this.fail('Эту территорию можно получить только на аукционе');
        let price = this.buyPrice(p, i);
        const disc = (p.hand || []).includes('discount');
        if (disc) price = Math.round(price / 2);
        if (p.money < price) this.fail('Не хватает денег');
        if (disc) this.stratUse(p, 'discount', `${c.name} за полцены`);
        p.money -= price;
        this.logTransfer({ from: p.id, to: null, amount: price, reason: 'покупка: ' + c.name });
        this.own[i] = { owner: p.id, houses: 0, mortgaged: false };
        this.say(`${p.name} купил ${c.name} за ${this.money(price)}`);
        this.st(p).bought++;
        this.phase = 'done';
        break;
      }
      case 'decline': {
        mine();
        if (this.phase !== 'decide') this.fail('Нечего отказываться');
        // отказался покупать по полной цене — поле уходит на аукцион, и ты тоже можешь торговаться
        if (this.rules.auctions) this.startAuction(p.pos);
        else this.phase = 'done';
        break;
      }
      case 'bid': {
        const au = this.auction;
        if (this.phase !== 'auction' || !au) this.fail('Аукциона нет');
        if ((au.blocked || []).includes(pid)) this.fail('Молоток запретил тебе ставить на этом аукционе');
        if (au.passed.includes(pid)) this.fail('Ты уже пасовал');
        const amount = Math.floor(Number(a.amount));
        const min = au.bid + Math.max(this.rules.auctionMinStep, (au.minStep || {})[pid] || 0);
        if (!(amount >= min)) this.fail(`Ставка минимум ${this.money(min)}`);
        if (amount > p.money) this.fail('Не хватает денег');
        au.bid = amount; au.bidder = pid;
        au.endsAt = this.now() + this.rules.auctionSeconds * 1000;
        this.say(`${p.name} ставит ${this.money(amount)}`);
        // все остальные уже спасовали — соперников нет, поле сразу уходит этому игроку
        if (!this.alive().some(q => q.id !== pid && !au.passed.includes(q.id))) this.closeAuction();
        break;
      }
      case 'pass': {
        const au = this.auction;
        if (this.phase !== 'auction' || !au) this.fail('Аукциона нет');
        if (au.bidder === pid) this.fail('Ты лидируешь');
        if (!au.passed.includes(pid)) au.passed.push(pid);
        const left = this.alive().filter(q => !au.passed.includes(q.id) && q.id !== au.bidder);
        if (!left.length) this.closeAuction();
        break;
      }
      case 'spin': {
        mine();
        if (this.phase !== 'wheel') this.fail('Колеса нет');
        const sectors = this.cards.wheel;
        const total = sectors.reduce((s, x) => s + (x.weight || 1), 0);
        let r = this.rng() * total, idx = 0;
        for (; idx < sectors.length - 1; idx++) { r -= (sectors[idx].weight || 1); if (r < 0) break; }
        if (this.hasRole(p, 'lucky') && isBad(sectors[idx].action)) {   // один перекрут, без гарантии
          let r2 = this.rng() * total; idx = 0;
          for (; idx < sectors.length - 1; idx++) { r2 -= (sectors[idx].weight || 1); if (r2 < 0) break; }
          this.say(`${p.name} (Везунчик) перекручивает колесо`);
        }
        this.lastWheel = { id: this.seq + 1, index: idx, label: sectors[idx].label, pid, effect: this.describe(p, sectors[idx].action) };
        this.trail(p, -1, 'w');   // остановка: фишка ждёт, пока колесо докрутится
        this.say(`Колесо фортуны: ${String(sectors[idx].label).replace(/\n/g, ' ')}`);
        this.phase = 'done';
        this.applyAction(p, sectors[idx].action, 'Колесо: ' + String(sectors[idx].label).replace(/\n/g, ' '));
        break;
      }
      case 'roulette': {
        mine();
        if (this.phase !== 'roulette') this.fail('Рулетки нет');
        const R = this.rules.roulette;
        if (R.mode === 'rento') {
          // Как в Ренто: заряжаешь 1–5 патронов из 6. Выстрел — банкрот. Выжил — награда.
          const n = Number(a.bullets) || 0;
          this.phase = 'done';
          if (!n) { this.say(`${p.name} не стал рисковать`); break; }
          if (n < 1 || n > 5) this.fail('От 1 до 5 патронов');
          const reward = R.rewards[n - 1];
          const lose = Math.floor(this.rng() * (R.chambers || 6)) < n;
          this.lastRoulette = { id: this.seq + 1, pid, bet: reward, bullets: n, win: !lose };
          if (lose) {
            this.say(`БАХ! ${p.name} зарядил ${n} и выбывает из игры`);
            this.bankrupt(p);
          } else {
            p.money += reward;
            this.logTransfer({ from: null, to: p.id, amount: reward, reason: 'русская рулетка' });
            this.say(`Щёлк... ${p.name} рискнул ${n} патрон(ами) и получает ${this.money(reward)}`);
          }
          break;
        }
        const bet = Number(a.bet) || 0;
        if (bet && !R.bets.includes(bet)) this.fail('Такой ставки нет');
        if (bet && p.money < bet * R.loseMultiplier) this.fail(`Нужно иметь ${this.money(bet * R.loseMultiplier)}`);
        this.phase = 'done';
        if (!bet) { this.say(`${p.name} не стал рисковать`); break; }
        const lose = Math.floor(this.rng() * R.chambers) === 0;
        this.lastRoulette = { id: this.seq + 1, pid, bet, win: !lose };
        if (lose) {
          this.say(`БАХ! ${p.name} проиграл ${this.money(bet * R.loseMultiplier)}`);
          this.pay(p, null, bet * R.loseMultiplier, 'рулетка', true);
        } else {
          p.money += bet * R.winMultiplier;
          this.logTransfer({ from: null, to: p.id, amount: bet * R.winMultiplier, reason: 'русская рулетка' });
          this.say(`Щёлк... ${p.name} выжил и получает ${this.money(bet * R.winMultiplier)}`);
        }
        break;
      }
      case 'casino': {
        mine();
        if (this.phase !== 'casino') this.fail('Ты не в казино');
        const bets = (this.rules.casino && this.rules.casino.bets) || [50, 100, 200, 500];
        const bet = Number(a.bet) || 0;
        if (!bet) { this.phase = 'done'; this.say(`${p.name} прошёл мимо рулетки`); break; }
        if (!bets.includes(bet)) this.fail('Такой ставки нет');
        if (p.money < bet) this.fail('Не хватает денег');
        let pick = a.pick;
        if (typeof pick === 'string' && /^\d+$/.test(pick)) pick = Number(pick);
        if (typeof pick === 'number') { if (!(pick >= 0 && pick <= 36 && Number.isInteger(pick))) this.fail('Число от 0 до 36'); }
        else if (!(pick in CASINO_PICKS)) this.fail('Неверная ставка');
        const mult = typeof pick === 'number' ? 36 : CASINO_PICKS[pick];
        const n = Math.floor(this.rng() * 37);
        const win = casinoWins(pick, n);
        p.money -= bet;
        const payout = win ? bet * mult : 0;
        p.money += payout;
        if (payout - bet > 0) this.logTransfer({ from: null, to: p.id, amount: payout - bet, reason: 'выигрыш в казино' });
        else if (!win) this.logTransfer({ from: p.id, to: null, amount: bet, reason: 'проигрыш в казино' });
        this.phase = 'done';
        const color = n === 0 ? 'зелёное' : (RED_NUMS.has(n) ? 'красное' : 'чёрное');
        this.lastCasino = { id: this.seq + 1, pid, bet, pick, result: n, color: n === 0 ? 'green' : (RED_NUMS.has(n) ? 'red' : 'black'), win, payout };
        this.say(`Казино: выпало ${n} (${color}). ${p.name} ${win ? 'выиграл ' + this.money(payout - bet) : 'проиграл ' + this.money(bet)}`);
        break;
      }
      case 'end_turn': {
        mine();   // можно закончить ход в минусе — выйти из него нужно до следующего броска
        if (this.phase !== 'done') this.fail('Сначала закончи действие');
        if (this.canRollAgain) this.fail('У тебя ещё бросок');
        if (p.extraRolls > 0 && !p.jail) {
          p.extraRolls--;
          this.phase = 'roll';
          this.doubles = 0;
          this.say(`${p.name} ходит ещё раз (дополнительный ход${p.extraRolls ? ', осталось ' + p.extraRolls : ''})`);
          break;
        }
        p.extraRolls = 0;
        this.nextTurn();
        break;
      }
      case 'build': {
        mine();
        const why = this.canBuild(pid, cell); if (why) this.fail(why);
        const c = this.cells[cell];
        const hc = this.houseCost(p, cell);
        p.money -= hc; this.own[cell].houses++; this.st(p).built++;
        this.logTransfer({ from: p.id, to: null, amount: hc, reason: 'дом: ' + c.name });
        const h = this.own[cell].houses;
        this.say(`${p.name} строит ${h >= this.rules.maxHouses ? 'отель' : 'дом'} на ${c.name}`);
        break;
      }
      case 'sell_house': {
        if (!isCur && p.money >= 0) this.fail('Не твой ход — можно только смотреть');
        const why = this.canSellHouse(pid, cell); if (why) this.fail(why);
        const c = this.cells[cell];
        const v = Math.floor(c.house * this.houseRefund(p));
        this.own[cell].houses--; p.money += v;
        this.logTransfer({ from: null, to: p.id, amount: v, reason: 'продал дом: ' + c.name });
        this.say(`${p.name} продал дом на ${c.name} (+${this.money(v)})`);
        this.settleDebts(p);
        break;
      }
      case 'mortgage': {
        if (!isCur && p.money >= 0) this.fail('Не твой ход — можно только смотреть');
        const why = this.canMortgage(pid, cell); if (why) this.fail(why);
        const v = Math.floor(this.cells[cell].price * this.mortRate(p));
        this.own[cell].mortgaged = true; p.money += v;
        this.logTransfer({ from: null, to: p.id, amount: v, reason: 'залог: ' + this.cellName(cell) });
        this.say(`${p.name} заложил ${this.cellName(cell)} (+${this.money(v)})`);
        this.settleDebts(p);
        break;
      }
      case 'unmortgage': {
        mine();
        const why = this.canUnmortgage(pid, cell); if (why) this.fail(why);
        const v = this.unmortgageCost(cell);
        this.own[cell].mortgaged = false; p.money -= v;
        this.logTransfer({ from: p.id, to: null, amount: v, reason: 'выкуп: ' + this.cellName(cell) });
        this.say(`${p.name} выкупил ${this.cellName(cell)} (−${this.money(v)})`);
        break;
      }
      case 'pay_debt': {
        if (p.money >= 0) this.fail('Ты не в минусе');
        this.fail('Всё ещё в минусе: продай дома или заложи поля');
        break;
      }
      case 'bankrupt': {
        // Сначала игра сама продаёт дома и закладывает поля, чтобы покрыть долг.
        // Хватило — игрок остаётся в игре. Не хватило — банкрот.
        if (this.debtTotal(p) > 0 && this.liquidate(p)) break;
        if (p.money >= 0 && this.debtTotal(p) <= 0) p.gaveUp = true;   // сдался сам, без долгов — монет за партию не будет
        this.bankrupt(p);
        break;
      }
      case 'trade_offer': {
        mine();
        if (!this.rules.trades) this.fail('Обмен выключен');
        const to = this.player(a.to);
        if (!to || to.bankrupt || to === p) this.fail('Неверный игрок');
        const giveCells = (a.giveCells || []).map(Number), getCells = (a.getCells || []).map(Number);
        const giveMoney = Math.max(0, Math.floor(Number(a.giveMoney) || 0));
        const getMoney = Math.max(0, Math.floor(Number(a.getMoney) || 0));
        if (!giveCells.length && !getCells.length && !giveMoney && !getMoney) this.fail('Пустое предложение');
        this.validateTradeCells(p, giveCells);
        this.validateTradeCells(to, getCells);
        if (p.money < giveMoney) this.fail('Не хватает денег');
        const why = this.tradeUnfair(p, to, giveCells, getCells, giveMoney, getMoney);
        if (why) this.fail(why);
        this.trades = this.trades.filter(t => !(t.from === p.id && t.to === to.id));
        const t = { id: randId(this.rng, 6), from: p.id, to: to.id, giveCells, getCells, giveMoney, getMoney };
        this.trades.push(t);
        this.say(`${p.name} предлагает обмен игроку ${to.name}`);
        break;
      }
      case 'trade_accept': {
        const t = this.trades.find(x => x.id === a.id);
        if (!t || t.to !== pid) this.fail('Предложение не найдено');
        const from = this.player(t.from);
        this.trades = this.trades.filter(x => x !== t);
        this.validateTradeCells(from, t.giveCells);
        this.validateTradeCells(p, t.getCells);
        if (from.money < t.giveMoney) this.fail(`У ${from.name} уже не хватает денег`);
        if (p.money < t.getMoney) this.fail('Не хватает денег');
        from.money -= t.giveMoney; p.money += t.giveMoney;
        p.money -= t.getMoney; from.money += t.getMoney;
        for (const i of t.giveCells) this.own[i].owner = p.id;
        for (const i of t.getCells) this.own[i].owner = from.id;
        this.logTransfer({ type: 'trade', from: from.id, to: p.id, fromMoney: t.giveMoney, toMoney: t.getMoney, fromCells: t.giveCells.slice(), toCells: t.getCells.slice(), reason: 'сделка' });
        this.say(`Обмен между ${from.name} и ${p.name} состоялся`);
        this.settleDebts(p); this.settleDebts(from);
        break;
      }
      case 'trade_reject': {
        const t = this.trades.find(x => x.id === a.id);
        if (!t || (t.to !== pid && t.from !== pid)) this.fail('Предложение не найдено');
        this.trades = this.trades.filter(x => x !== t);
        this.say(t.from === pid ? `${p.name} отменил предложение` : `${p.name} отклонил обмен`);
        break;
      }
      default: this.fail('Неизвестное действие');
    }
  }

  finishByWorth() {
    const alive = this.alive().sort((a, b) => this.liquidValue(b) - this.liquidValue(a));
    if (this.rules.teams) {
      const sumOf = t => alive.filter(p => p.team === t).reduce((x, p) => x + this.liquidValue(p), 0);
      const best = sumOf('A') >= sumOf('B') ? 'A' : 'B';
      this.say('Круги закончились!');
      this.finishWith(alive.find(p => p.team === best));
      return;
    }
    this.say(`Круги закончились! Самый богатый: ${alive[0].name} (${this.money(this.liquidValue(alive[0]))})`);
    this.finishWith(alive[0]);
  }

  startAuction(i) {
    this.phase = 'auction';
    this.auction = {
      cell: i, bid: 0, bidder: null, passed: [],
      endsAt: this.now() + (this.rules.auctionSeconds + 5) * 1000,
    };
    this.say(`Аукцион: ${this.cellName(i)}`);
  }

  closeAuction() {
    const au = this.auction;
    if (!au) return;
    this.auction = null;
    this.phase = au.ret || 'done';
    const w = au.bidder ? this.player(au.bidder) : null;
    if (au.bidder && w) {
      let k = 1;
      if (au.disc && au.disc.pid === w.id) k *= au.disc.k;
      if (this.isHero(w, 'auctioneer')) k *= 0.9;
      if (k < 1) { const nb = Math.round(au.bid * k); if (nb < au.bid) this.say(`${w.name} платит со скидкой: ${this.money(nb)} вместо ${this.money(au.bid)}`); au.bid = nb; }
    }
    if (w && !w.bankrupt && w.money >= au.bid) {
      w.money -= au.bid;
      this.logTransfer({ from: w.id, to: null, amount: au.bid, reason: 'аукцион: ' + this.cellName(au.cell) });
      this.own[au.cell] = { owner: w.id, houses: 0, mortgaged: false };
      this.say(`${w.name} выиграл аукцион: ${this.cellName(au.cell)} за ${this.money(au.bid)}`);
    } else {
      this.say('Никто не купил поле');
    }
  }

  bankrupt(p) {
    this.releaseTraps && this.releaseTraps(p);
    if (!p.bankrupt && this.stratUse(p, 'lifebuoy', 'спасается от банкротства — долги списаны')) {
      p.debts = []; if (p.money < 0) p.money = 0;
      return;
    }
    // имущество получает тот, кому игрок заплатил последним (если ушёл в минус из-за него)
    const creditor = p.money < 0 && p.lastCreditor ? this.player(p.lastCreditor) : null;
    p.outAt = this.seq || 0;   // момент вылета — для мест в итогах
    this.say(`${p.name} — БАНКРОТ!`);
    ((this.hl || (this.hl = {})).bankrupts || (this.hl.bankrupts = [])).push({ name: p.name, by: creditor ? creditor.name : null, round: this.round });
    for (const i of this.ownedBy(p.id)) {
      const o = this.own[i];
      const houseValue = Math.floor(o.houses * (this.cells[i].house || 0) * this.rules.sellHouseRefund);
      if (creditor && !creditor.bankrupt) {
        creditor.money += houseValue;
        this.own[i] = { owner: creditor.id, houses: 0, mortgaged: o.mortgaged };
      } else {
        delete this.own[i];
      }
    }
    if (creditor && !creditor.bankrupt) {
      creditor.money += Math.max(0, p.money);
      creditor.jailCards += p.jailCards;
      this.say(`Всё имущество переходит к ${creditor.name}`);
    }
    p.money = 0; p.debts = []; p.jailCards = 0; p.bankrupt = true;
    for (const q of this.players) q.debts = q.debts.filter(d => d.to !== p.id);
    this.trades = this.trades.filter(t => t.from !== p.id && t.to !== p.id);
    if (this.auction) {
      if (this.auction.bidder === p.id) { this.auction.bidder = null; this.auction.bid = 0; }
    }
    if (this.checkWin()) return;
    if (this.cur() === p) { this.auction = null; this.nextTurn(); }
  }

  // Победа: последний игрок / последняя команда
  checkWin() {
    if (this.phase === 'finished') return true;
    const alive = this.alive();
    if (this.rules.teams) {
      const teams = new Set(alive.map(p => p.team));
      if (teams.size <= 1) { this.finishWith(alive[0]); return true; }
      return false;
    }
    if (alive.length <= 1) { this.finishWith(alive[0]); return true; }
    return false;
  }

  // Места игроков в итогах: победитель, затем по капиталу (кто остался) и по моменту вылета
  places() {
    const ord = this.players.slice().sort((a, b) => {
      if (a.id === this.winner) return -1;
      if (b.id === this.winner) return 1;
      if (!a.bankrupt && b.bankrupt) return -1;
      if (a.bankrupt && !b.bankrupt) return 1;
      if (!a.bankrupt && !b.bankrupt) return this.liquidValue(b) - this.liquidValue(a);
      return (b.outAt || 0) - (a.outAt || 0);
    });
    const out = {};
    ord.forEach((p, i) => { out[p.id] = i + 1; });
    return out;
  }

  finishWith(p) {
    this.phase = 'finished';
    this.auction = null;
    this.winner = p ? p.id : null;
    this.winnerTeam = this.rules.teams && p ? p.team : null;
    if (this.winnerTeam) this.say(`ПОБЕДА КОМАНДЫ ${this.winnerTeam === 'A' ? 'КРАСНЫХ' : 'СИНИХ'}!`);
    else this.say(`ПОБЕДА: ${p ? p.name : '—'}!`);
  }

  // Победа по капиталу
  checkCapital() {
    const goal = this.rules.winCapital || 0;
    if (!goal || this.phase === 'finished' || this.phase === 'lobby') return;
    if (this.rules.teams) {
      for (const t of ['A', 'B']) {
        const members = this.alive().filter(p => p.team === t);
        const sum = members.reduce((x, p) => x + this.liquidValue(p), 0);
        if (members.length && sum >= goal) { this.say(`Команда набрала капитал ${this.money(sum)}!`); this.finishWith(members[0]); return; }
      }
    } else {
      for (const p of this.alive()) {
        if (this.liquidValue(p) >= goal) { this.say(`${p.name} набрал капитал ${this.money(this.liquidValue(p))}!`); this.finishWith(p); return; }
      }
    }
  }

  // Вызывается сервером несколько раз в секунду (аукцион и таймер хода)
  tick() {
    const now = this.now();
    if (this.phase === 'auction' && this.auction && now >= this.auction.endsAt) {
      this.closeAuction();
      return true;
    }
    const ts = this.rules.turnSeconds;
    if (ts > 0 && ['roll', 'decide', 'wheel', 'roulette', 'casino', 'done'].includes(this.phase)) {
      const p = this.cur();
      if (now - this.turnStartedAt > ts * 1000 && p.money < 0 && this.phase === 'roll') {
        // время вышло, а игрок в минусе: игра сама продаёт дома/закладывает поля, не хватило — банкрот
        this.say(`Время вышло у ${p.name}`);
        if (!this.liquidate(p)) this.bankrupt(p);
        this.turnStartedAt = now;
        return true;
      }
      if (now - this.turnStartedAt > ts * 1000 && p.money >= 0) {
        const auto = { roll: { type: 'roll' }, decide: { type: 'decline' }, wheel: { type: 'spin' },
          roulette: { type: 'roulette', bet: 0 }, casino: { type: 'casino', bet: 0 }, done: this.canRollAgain ? { type: 'roll' } : { type: 'end_turn' } }[this.phase];
        this.say(`Время вышло у ${p.name}`);
        try { this.act(p.id, auto); } catch (e) { /* ignore */ }
        return true;
      }
    }
    return false;
  }

  // Что видит клиент
  view(pid) {
    const R = this.rules;
    return {
      you: pid,
      hostId: this.hostId,
      phase: this.phase,
      turn: this.phase === 'lobby' ? null : (this.cur() ? this.cur().id : null),
      dice: this.dice,
      speed: this.speed || null,
      lastCoin: this.lastCoin || null,
      houseMod: this.houseK() !== 1 ? { k: this.houseMod.k, turns: this.houseMod.until - this.turnSeq } : null,
      canRollAgain: this.canRollAgain,
      jackpot: this.jackpot,
      winner: this.winner,
      highlights: this.phase === 'finished' ? { ...(this.hl || {}), rounds: this.round, stats: this.players.map(q => ({ name: q.name, ...this.st(q), fields: this.ownedBy(q.id).length })) } : null,
      round: this.round,
      maxRounds: this.rules.maxRounds || 0,
      settings: this.settings,
      options: this.phase === 'lobby' ? this.options : undefined,
      winnerTeam: this.winnerTeam || null,
      roles: ROLES,
      players: this.players.map(p => ({
        team: p.team, role: p.role, token: p.token, skin: p.skin || 'lacquer',
        diceSkin: p.diceSkin || 'ivory', trail: p.trail || 'none', frame: p.frame || 'none', title: p.title || 'none', nickStyle: p.nickStyle || 'none', houseSkin: p.houseSkin || 'classic', pet: p.pet || 'none', hero: this.heroOf(p), heroLv: p.heroLv || 1, ult: p.ult || 0, hp: this.combatOn() ? (p.hp ?? this.maxHp(p)) : null, maxhp: this.combatOn() ? this.maxHp(p) : null, weapon: this.combatOn() ? this.weaponOf(p) : null, atk: this.combatOn() ? this.atkDmg(p) : 0, attackUsed: p.attackTurn === this.turnSeq, targets: p.id === pid ? this.targetsOf(p) : [], immune: !!p.immune, guard: this.guarded(p), frozen: p.frozen || 0, loan: p.loan ? p.loan.turns : 0, trophies: p.trophies || 0, nick: p.nick || '', ring: p.ring || 0, extraRolls: p.extraRolls || 0,
        id: p.id, name: p.name, color: p.color, bot: p.bot, money: p.money, pos: p.pos,
        jail: p.jail, jailCards: p.jailCards, hand: p.id === pid ? (p.hand || []) : [], handCount: (p.hand || []).length, cardUsed: p.usedCardTurn === this.turnSeq, bankrupt: p.bankrupt, connected: p.connected,
        debt: this.debtTotal(p), worth: this.liquidValue(p),
      })),
      own: this.own,
      auction: this.auction ? { ...this.auction, secondsLeft: Math.max(0, (this.auction.endsAt - this.now()) / 1000) } : null,
      trades: this.trades.filter(t => t.from === pid || t.to === pid),
      log: this.log.slice(-30),
      lastCard: this.lastCard,
      lastWheel: this.lastWheel,
      lastRoulette: this.lastRoulette,
      lastCasino: this.lastCasino || null,
      transfers: this.transfers,
      lastStrat: this.lastStrat,
      lastUlt: this.lastUlt || null,
      lastAttack: this.lastAttack || null,
      lastTrap: this.lastTrap || null,
      lastZap: this.lastZap || null,
      marks: this.marks || {},
      traps: Object.fromEntries(Object.entries(this.traps || {}).map(([k, t]) => [k, { kind: t.kind, owner: t.owner, victim: t.victim || null, ring: t.ring ?? null }])),
      weapons: Game.WEAPONS,
      heroInfo: Game.HEROES,
      stratInfo: Game.STRAT,
      moves: this.moves,
      board: this.board,
      wheel: this.cards.wheel.map(s => s.label),
      rules: {
        jailFine: R.jailFine, maxHouses: R.maxHouses, fairTrades: R.fairTrades !== false, fairTradeRatio: R.fairTradeRatio || 0.6, mortgageRate: R.mortgageRate, rouletteBets: R.roulette.bets, rouletteMode: R.roulette.mode || 'bet', rouletteRewards: R.roulette.rewards || [],
        rouletteLose: R.roulette.loseMultiplier, rouletteWin: R.roulette.winMultiplier,
        auctionMinStep: R.auctionMinStep, mortgageRate: R.mortgageRate,
        sellHouseRefund: R.sellHouseRefund, unmortgageInterest: R.unmortgageInterest,
        stationRent: R.stationRent, utilityMultiplier: R.utilityMultiplier, trades: R.trades,
        rentMultiplier: R.rentMultiplier || 1, auctions: R.auctions, doubleRentForFullSet: R.doubleRentForFullSet,
        casinoBets: (R.casino && R.casino.bets) || [50, 100, 200, 500],
        teams: !!R.teams, roles: !!R.roles, multiDice: !!R.multiDice, winCapital: R.winCapital || 0, winRent: R.winRent || 0,
      },
    };
  }
}

module.exports = { Game, GameError, COLORS, ROLES, TOKENS, SKINS };
