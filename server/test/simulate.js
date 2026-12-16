'use strict';
// Прогон партий ботами для проверки правил: node test/simulate.js [кол-во партий]
const fs = require('fs');
const path = require('path');
const { Game, GameError } = require('../game');
const { botAction } = require('../bot');

const cfg = f => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', f), 'utf8'));
function mulberry32(a) { return function () { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }

const GAMES = Number(process.argv[2]) || 300;
const maps = fs.readdirSync(path.join(__dirname, '..', 'config', 'maps')).filter(f => f.endsWith('.json')).sort()
  .map(f => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'maps', f), 'utf8')));
const modes = cfg('modes.json'); delete modes._info;
const modeIds = Object.keys(modes);
const perCombo = {};
const stats = { finished: 0, stuck: 0, turns: [], errors: 0, wheel: 0, roulette: 0, auctionsWon: 0, trades: 0 };

for (let s = 1; s <= GAMES; s++) {
  let t = 0;
  const map = maps[s % maps.length], modeId = modeIds[Math.floor(s / maps.length) % modeIds.length];
  const rules = { ...cfg('rules.json'), ...modes[modeId].rules, ...(map.rules || {}) };
  if (s % 5 === 0) { rules.wheelEnabled = false; rules.rouletteEnabled = false; rules.auctions = false; }
  if (s % 3 === 0) rules.teams = true;
  if (s % 4 === 0) rules.roles = true;
  if (s % 6 === 0) rules.winCapital = 6000;
  if (s % 7 === 0) rules.winRent = 1000;
  if (s % 2 === 0) rules.multiDice = true;
  if (s % 4 === 1) rules.speedDie = true;
  rules.botLevel = ['easy', 'normal', 'hard'][s % 3];
  const g = new Game({ board: map.board, rules, cards: { ...cfg('cards.json'), ...(map.cards || {}) }, rng: mulberry32(s), now: () => t });
  const combo = map.name + ' / ' + modes[modeId].name + (rules.teams ? ' / команды' : '');
  perCombo[combo] = perCombo[combo] || { n: 0, fin: 0, portals: 0 };
  perCombo[combo].n++;
  const n = 2 + (s % 7);
  const host = g.addPlayer('Хост');
  for (let i = 1; i < n; i++) g.addPlayer('Бот' + i, { bot: true });
  g.players[0].bot = true;
  g.start(host);
  let steps = 0, idle = 0, tradeDone = false;
  while (g.phase !== 'finished' && steps < 20000) {
    steps++;
    // проверка инвариантов
    for (const p of g.players) {
      if (p.money < 0 && p.bankrupt) throw new Error(`банкрот в минусе seed ${s}`);
      if (p.bankrupt && g.ownedBy(p.id).length) throw new Error(`банкрот владеет полями seed ${s}`);
    }
    // иногда пробуем обмен между двумя игроками
    if (!tradeDone && steps === 400) {
      const a = g.alive()[0], b = g.alive()[1];
      const ca = g.ownedBy(a.id).find(i => !g.cells[i].group || !g.groupHasHouses(g.cells[i].group));
      if (ca !== undefined && b) {
        try {
          g.act(a.id, { type: 'trade_offer', to: b.id, giveCells: [ca], getMoney: Math.min(b.money, Math.round(g.tradeValue(ca) * 0.9)), giveMoney: 0 });
          const tr = g.trades[g.trades.length - 1];
          g.act(b.id, { type: 'trade_accept', id: tr.id });
          if (g.own[ca].owner !== b.id) throw new Error('обмен не сработал');
          stats.trades++;
        } catch (e) { if (!(e instanceof GameError)) throw e; }
      }
      tradeDone = true;
    }
    let acted = false;
    for (const p of g.players) {
      const a = botAction(g, p.id);
      if (!a) continue;
      if (a.type === 'spin') stats.wheel++;
      if (a.type === 'roulette' && a.bet) stats.roulette++;
      if (a.type === 'roll' && rules.multiDice) a.count = 1 + (steps % 3);
      try { g.act(p.id, a); acted = true; break; } catch (e) {
        if (!(e instanceof GameError)) throw e;
        stats.errors++; if (process.env.DBG) console.log("BOTERR", JSON.stringify(a), e.message);
      }
    }
    if (!acted) {
      t += 1000; // время идёт — закрывает аукционы
      if (g.tick()) { if (!g.auction && g.log.some(l => l.text.includes('выиграл аукцион'))) {} }
      if (++idle > 100) { stats.stuck++; console.log('STUCK seed', s, g.phase, g.log.slice(-5)); break; }
    } else idle = 0;
  }
  stats.auctionsWon += g.log.filter(l => l.text.includes('выиграл аукцион')).length;
  if (g.phase === 'finished' && rules.teams) {
    const w = g.player(g.winner);
    if (g.alive().some(q => q.team !== w.team) && !rules.winCapital && !rules.winRent && !rules.maxRounds) throw new Error('команды: победа при живых соперниках seed ' + s);
  }
  if (g.phase === 'finished') { stats.finished++; stats.turns.push(steps); perCombo[combo].fin++; }
  perCombo[combo].portals += g.log.filter(l => l.text.includes('переход')).length;
  for (const p of g.players) if (!(p.pos >= 0 && p.pos < g.N)) throw new Error('позиция вне поля ' + combo);
}
const avg = stats.turns.reduce((a, b) => a + b, 0) / (stats.turns.length || 1);
console.log(`Партий: ${GAMES}, закончено: ${stats.finished}, зависло: ${stats.stuck}, ошибок действий ботов: ${stats.errors}`);
console.log(`Среднее число действий: ${Math.round(avg)}, колесо: ${stats.wheel}, рулетка: ${stats.roulette}, обменов: ${stats.trades}`);
for (const [k, v] of Object.entries(perCombo)) console.log(`  ${k}: партий ${v.n}, закончено ${v.fin}${v.portals ? ', переходов (последние 60 строк лога) ' + v.portals : ''}`);
