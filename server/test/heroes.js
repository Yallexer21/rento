'use strict';
// Баланс персонажей: N партий ботов со случайными персонажами, считаем победы/доли и сколько раз жали ульту
const fs = require('fs'), path = require('path');
const { Game } = require('../game'); const { botAction } = require('../bot');
const cfg = f => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', f), 'utf8'));
function mulberry32(a) { return function () { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const N = Number(process.argv[2]) || 400;
const map = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'maps', process.argv[3] || 'classic.json')));
const H = Object.keys(Game.HEROES); const st = {}; for (const h of H) st[h] = { games: 0, wins: 0, ults: 0 };
const orig = Game.prototype.useUlt; Game.prototype.useUlt = function (p, a) { const h = p.hero; orig.call(this, p, a); st[h].ults++; };
let fin = 0;
for (let s = 1; s <= N; s++) {
  let t = 0;
  const rules = { ...cfg('rules.json'), ...(map.rules || {}), maxRounds: 40, botLevel: 'normal' };
  const g = new Game({ board: map.board, rules, cards: { ...cfg('cards.json'), ...(map.cards || {}) }, rng: mulberry32(s * 7), now: () => t });
  const n = 2 + (s % 3);
  const host = g.addPlayer('Хост'); for (let i = 1; i < n; i++) g.addPlayer('Бот' + i, { bot: true });
  g.players[0].bot = true;
  const sh = H.slice().sort(() => Math.random() - 0.5); for (let i = 0; i < n; i++) g.players[i].hero = sh[i];
  g.start(host);
  for (const p of g.players) st[p.hero].games++;
  let steps = 0;
  while (g.phase !== 'finished' && steps++ < 30000) {
    let acted = false;
    for (const p of g.players) { const a = botAction(g, p.id); if (a) { try { g.act(p.id, a); acted = true; } catch (e) {} break; } }
    if (!acted) { const p = g.cur(); try { g.act(p.id, { type: g.phase === 'done' ? 'end_turn' : 'roll' }); } catch (e) { t += 60000; g.tick(); } }
  }
  if (g.phase === 'finished') { fin++; const w = g.player(g.winner) || g.places()[0]; if (w && w.hero) st[w.hero].wins++; }
}
console.log('закончено', fin, 'из', N);
for (const h of H) console.log(Game.HEROES[h].name.padEnd(12), 'партий', st[h].games, 'побед', (100 * st[h].wins / st[h].games).toFixed(1) + '%', 'ульт за партию', (st[h].ults / st[h].games).toFixed(2));
