'use strict';
// Простой бот: возвращает следующее действие или null, если делать нечего.

// Бот жмёт ульту, когда она заряжена и есть смысл
function botUlt(g, p) {
  const h = g.heroOf(p);
  if (!h || (p.ult || 0) < 100 || !['roll', 'done'].includes(g.phase)) return null;
  const others = g.alive().filter(q => q !== p);
  switch (h) {
    case 'banker': return p.loan ? null : { type: 'ult' };
    case 'lawyer': return p.immune ? null : { type: 'ult' };
    case 'thief': return others.some(q => q.money > 0) ? { type: 'ult' } : null;
    case 'baron': return { type: 'ult' };
    case 'thunder': {
      // Ураган: если соперник в 3 клетках от моей тучи — задуть его прямо под молнию
      for (const q of others) {
        if (g.sameTeam(p, q) || q.jail) continue;
        const [r, k] = g.rk(q), ring = g.rings[r];
        for (const d of [3, -3]) {
          const to = ring[((k + d) % ring.length + ring.length) % ring.length], mk = g.marks[to];
          if (mk && mk.kind === 'storm' && mk.owner === p.id) return { type: 'ult', target: q.id, dir: d };
        }
      }
      // своё самое дорогое поле — Олимпиада, иначе молния по самому дорогому полю соперника
      let best = -1, bv = 0, foe = -1, fv = 0;
      for (const i in g.own) {
        const o = g.own[i]; if (!o || o.mortgaged || g.marks[i]) continue;
        const v = g.rentFor(Number(i));
        if (o.owner === p.id) { if (v > bv) { bv = v; best = Number(i); } }
        else if (!g.sameTeam(p, g.player(o.owner)) && v > fv) { fv = v; foe = Number(i); }
      }
      const c = bv >= fv * 0.8 && best >= 0 ? best : foe;
      return c >= 0 ? { type: 'ult', cell: c } : null;
    }
    case 'sleepy': {
      // ловушка через 6–8 клеток перед самым богатым соперником (туда чаще всего приходят)
      const t = others.filter(q => !g.sameTeam(p, q)).sort((a, b) => b.money - a.money)[0];
      if (!t) return null;
      const [r, k] = g.rk(t), ring = g.rings[r];
      for (const d of [7, 6, 8, 5, 9]) {
        const ci = ring[(k + d) % ring.length], c = g.cells[ci];
        if (['start', 'jail', 'gotojail'].includes(c.type) || g.traps[ci] || g.players.some(q => !q.bankrupt && q.pos === ci)) continue;
        return { type: 'ult', cell: ci, ring: r, kind: g.rng() < 0.4 ? 'bed' : 'trap' };
      }
      return null;
    }
    case 'demolisher': {
      let best = -1, bh = 0;
      for (const i in g.own) { const o = g.own[i]; if (o && o.owner !== p.id && o.houses > bh && !g.sameTeam(p, g.player(o.owner))) { bh = o.houses; best = Number(i); } }
      return best >= 0 ? { type: 'ult', cell: best } : null;
    }
    case 'sheriff': {
      const t = others.filter(q => !q.jail && !g.sameTeam(p, q)).sort((a, b) => b.money - a.money)[0];
      return t ? { type: 'ult', target: t.id } : null;
    }
    case 'builder': { const own = g.ownedBy(p.id); const c = own.find(i => !g.canBuild(p.id, i, true)) ?? own.find(i => !g.canFreeHouse(p, i)); return c !== undefined ? { type: 'ult', cell: c } : null; }
    case 'auctioneer': {
      const free = g.cells.map((c, i) => i).filter(i => ['property', 'station', 'utility'].includes(g.cells[i].type) && !g.own[i]);
      if (!free.length || p.money < 300) return null;
      free.sort((a, b) => g.cells[b].price - g.cells[a].price);
      return { type: 'ult', cell: free[0] };
    }
    case 'racer': {
      if (g.phase !== 'roll' || p.jail) return null;
      return { type: 'ult' };   // нитро: три кубика вместо двух
    }
    case 'magician': {
      if (g.phase !== 'roll' || p.jail) return null;
      const t = others.find(q => !q.jail);
      return t ? { type: 'ult', target: t.id } : null;
    }
  }
  return null;
}

function botAction(g, pid) {
  const p = g.player(pid);
  if (!p || p.bankrupt || g.phase === 'lobby' || g.phase === 'finished') return null;
  const mine = g.ownedBy(pid);
  const lvl = g.rules.botLevel || 'normal';
  const L = {
    easy:   { buyReserve: 350, bidMul: 0.7, buildReserve: 700, unmortReserve: 800 },
    normal: { buyReserve: 100, bidMul: 1.0, buildReserve: 250, unmortReserve: 400 },
    hard:   { buyReserve: 0,   bidMul: 1.3, buildReserve: 120, unmortReserve: 250 },
  }[lvl] || {};

  // 1. Долги
  if (p.money < 0) {   // в минусе: продаём дома, закладываем поля, не хватает — банкрот
    const sell = mine.find(i => !g.canSellHouse(pid, i));
    if (sell !== undefined) return { type: 'sell_house', cell: sell };
    const mort = mine.find(i => !g.canMortgage(pid, i));
    if (mort !== undefined) return { type: 'mortgage', cell: mort };
    return { type: 'bankrupt' };
  }

  // 2. Обмены — бот принимает только явно выгодные или от напарника по команде
  const t = g.trades.find(x => x.to === pid);
  if (t) {
    const from = g.player(t.from);
    const val = cells => cells.reduce((s, i) => s + (g.cells[i].price || 0), 0);
    const gain = val(t.giveCells) + t.giveMoney - val(t.getCells) - t.getMoney;
    const ok = g.sameTeam(from, p) || gain > (lvl === 'hard' ? 150 : 60);
    if (ok && p.money >= t.getMoney) return { type: 'trade_accept', id: t.id };
    return { type: 'trade_reject', id: t.id };
  }

  // 3. Аукцион
  if (g.phase === 'auction' && g.auction) {
    const au = g.auction;
    if (au.bidder === pid || au.passed.includes(pid)) return null;
    const c = g.cells[au.cell];
    if ((au.blocked || []).includes(pid)) return null;
    const next = au.bid + Math.max(g.rules.auctionMinStep, (au.minStep || {})[pid] || 0);
    const limit = Math.min(c.price * (L.bidMul - 0.2 + g.rng() * 0.5), p.money - 100);
    if (next <= limit) return { type: 'bid', amount: next };
    return { type: 'pass' };
  }

  if (g.cur().id !== pid) return null;

  { const u = botUlt(g, p); if (u) return u; }
  // бой: бьём, если кто-то в радиусе (особенно если можно добить)
  // атака — вместо хода: добиваем всегда, иначе иногда (стоять на месте тоже не всегда выгодно)
  if (g.canAttackNow(p)) {
    const ts = g.targetsOf(p).map(id => g.player(id));
    if (ts.length) {
      // добить можно — добиваем; иначе бьём лидера по деньгам и не каждый ход (не «гнобим» одного)
      const dmg = g.atkDmg(p);
      const killable = ts.filter(q => (q.hp ?? 100) <= dmg && !q.immune);
      if (killable.length) return { type: 'attack', target: killable.sort((a, b) => b.money - a.money)[0].id };
      const lead = ts.sort((a, b) => b.money - a.money)[0];
      if (g.rng() < 0.3) return { type: 'attack', target: lead.id };
    }
  }
  switch (g.phase) {
    case 'roll':
      if (p.jail && p.jailCards) return { type: 'jail_card' };
      if (p.jail && p.money > g.jailFine(p) + 400) return { type: 'jail_pay' };
      { const c = botCard(g, p, 'roll'); if (c) return c; }
      return { type: 'roll' };
    case 'decide': {
      const c = g.cells[p.pos];
      return p.money - g.buyPrice(p, p.pos) >= L.buyReserve ? { type: 'buy' } : { type: 'decline' };
    }
    case 'wheel': return { type: 'spin' };
    case 'casino': {
      const bets = g.rules.casino && g.rules.casino.bets || [50];
      if (p.money > 600 && g.rng() < 0.6) {
        const picks = ['red', 'black', 'even', 'odd', 'dozen2', 17];
        return { type: 'casino', bet: bets[0], pick: picks[Math.floor(g.rng() * picks.length)] };
      }
      return { type: 'casino', bet: 0 };
    }
    case 'roulette': {
      if (g.rules.roulette.mode === 'rento') {
        // бот рискует редко и только одним патроном, когда дела плохи
        if (p.money < 300 && g.rng() < 0.35) return { type: 'roulette', bullets: 1 };
        return { type: 'roulette', bullets: 0 };
      }
      const bet = g.rules.roulette.bets[0];
      if (p.money > bet * g.rules.roulette.loseMultiplier + 500 && g.rng() < 0.3) return { type: 'roulette', bet };
      return { type: 'roulette', bet: 0 };
    }
    case 'done': {
      const unm = mine.find(i => g.own[i].mortgaged && p.money - g.unmortgageCost(i) > L.unmortReserve);
      if (unm !== undefined) return { type: 'unmortgage', cell: unm };
      const b = mine.find(i => !g.canBuild(pid, i) && p.money - g.cells[i].house > L.buildReserve);
      if (b !== undefined) return { type: 'build', cell: b };
      { const c = botCard(g, p, 'done'); if (c) return c; }
      return g.canRollAgain ? { type: 'roll' } : { type: 'end_turn' };
    }
    default: return null;
  }
}

// Бот иногда играет стратегические карты (не каждый ход, чтобы было по-человечески)
function botCard(g, p, phase) {
  const hand = p.hand || [];
  if (!hand.length || p.usedCardTurn === g.turnSeq || g.rng() > 0.3) return null;
  const foes = g.alive().filter(q => q !== p && !g.sameTeam(q, p));
  if (!foes.length) return null;
  const richest = foes.slice().sort((a, b) => g.liquidValue(b) - g.liquidValue(a))[0];
  const housesOf = q => g.ownedBy(q.id).reduce((s, i) => s + (g.own[i].houses || 0), 0);
  const want = [];
  if (hand.includes('steal')) want.push({ type: 'use_card', card: 'steal', target: richest.id });
  if (hand.includes('arrest') && !richest.jail) want.push({ type: 'use_card', card: 'arrest', target: richest.id });
  if (hand.includes('repair') && foes.some(q => housesOf(q) >= 3)) want.push({ type: 'use_card', card: 'repair' });
  if (hand.includes('parking') && g.jackpot < 100) want.push({ type: 'use_card', card: 'parking', target: richest.id });
  if (phase === 'done' && hand.includes('wheel')) want.push({ type: 'use_card', card: 'wheel' });
  if (phase === 'roll' && !p.jail && hand.includes('fwd3') && g.rng() < 0.3) want.push({ type: 'use_card', card: 'fwd3' });
  for (const k of ['bonus', 'lottery', 'taxall']) if (hand.includes(k)) want.push({ type: 'use_card', card: k });
  if (hand.includes('robin') && g.liquidValue(p) < g.liquidValue(richest)) want.push({ type: 'use_card', card: 'robin' });
  if (hand.includes('freeze')) want.push({ type: 'use_card', card: 'freeze', target: richest.id });
  if (hand.includes('audit') && g.ownedBy(richest.id).length >= 4) want.push({ type: 'use_card', card: 'audit', target: richest.id });
  if (hand.includes('pickpocket') && (richest.hand || []).length) want.push({ type: 'use_card', card: 'pickpocket', target: richest.id });
  if (phase === 'roll' && !p.jail) for (const k of ['fwd6', 'dice3', 'teleport', 'tostart']) if (hand.includes(k) && g.rng() < 0.3) want.push({ type: 'use_card', card: k });
  if (hand.includes('housecheap') && g.houseK() === 1 && g.ownedBy(p.id).some(i => g.cells[i].type === 'property' && g.hasFullSet(p.id, g.cells[i].group))) want.push({ type: 'use_card', card: 'housecheap' });
  if (hand.includes('housedear') && g.houseK() === 1 && foes.some(q => housesOf(q) >= 1) && g.rng() < 0.5) want.push({ type: 'use_card', card: 'housedear' });
  if (!want.length) return null;
  return want[Math.floor(g.rng() * want.length)];
}

module.exports = { botAction };
