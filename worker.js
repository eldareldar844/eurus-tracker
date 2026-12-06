// eurus tracker: Telegram-бот, трекер Clash Royale.
// Cloudflare Worker (бесплатный тариф) + D1. Инструкция: README.md
//
// Экраны: Главная, Профиль, Лог боёв, Сводка за день (сутки по Москве), Клан.
// Игрок привязывается отправкой тега. Бот сам по cron забирает новые бои и копит историю в D1,
// потому что API отдаёт только последние 25 боёв.

const MSK = 3 * 3600000;            // Москва = UTC+3
const DAY = 86400000;
const LEVEL_CAP = 16;               // максимальный уровень карты в игре
const PAGE = 5;                     // боёв на странице лога
const KEEP_DAYS = 45;               // сколько дней хранить историю боёв
const SUB_RECHECK = 5 * 60000;      // как часто перепроверять подписку на канал
const FRESH_MS = 60000;             // данные моложе этого не перезапрашиваем
const FORCE_MS = 20000;             // кнопка «Обновить» работает не чаще
const TAG_RE = /^[0289PYLQGRJCUV]{3,12}$/;

// Названия лиг Path of Legends по номеру (10 = Абсолютный чемпион, там считаются медали)
const LEAGUES = ["", "Претендент I", "Претендент II", "Претендент III", "Мастер I", "Мастер II", "Мастер III",
  "Чемпион", "Великий чемпион", "Королевский чемпион", "Абсолютный чемпион"];
const ROLES = { leader: "Глава", coLeader: "Соглава", elder: "Старейшина", member: "Участник" };

// ---------- мелочи ----------
const esc = (s) => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const num = (n) => (n == null || isNaN(n) ? "—" : String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, " "));
const sgn = (n) => (n > 0 ? "+" : n < 0 ? "−" : "±") + num(Math.abs(n));
const pct = (a, b) => (b > 0 ? Math.round((a * 100) / b) : null);
const bar = (p, n = 10) => {
  const f = p == null ? 0 : Math.max(0, Math.min(n, Math.round((p / 100) * n)));
  return "▰".repeat(f) + "▱".repeat(n - f);
};
const enc = (tag) => encodeURIComponent("#" + tag);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LINE = "━━━━━━━━━━━━━━━";

const mskDayStart = (now, back = 0) => Math.floor((now + MSK) / DAY) * DAY - MSK - back * DAY;
function hhmm(t) { const d = new Date(t + MSK); return String(d.getUTCHours()).padStart(2, "0") + ":" + String(d.getUTCMinutes()).padStart(2, "0"); }
const MONTHS = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];
function dayLabel(start) { const d = new Date(start + MSK); return d.getUTCDate() + " " + MONTHS[d.getUTCMonth()]; }

// "20261206T123456.000Z" -> мс
function parseTime(s) {
  const m = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)/.exec(s || "");
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : 0;
}

function normTag(s) {
  const t = String(s || "").trim().toUpperCase().replace(/^#/, "").replace(/O/g, "0").replace(/\s+/g, "");
  return TAG_RE.test(t) ? t : null;
}

// ---------- D1 ----------
const stmt = (env, sql, ...a) => env.DB.prepare(sql).bind(...a);
const all = async (env, sql, ...a) => (await stmt(env, sql, ...a).all()).results || [];
const one = async (env, sql, ...a) => (await stmt(env, sql, ...a).first()) || null;
const exec = (env, sql, ...a) => stmt(env, sql, ...a).run();

// ---------- Telegram ----------
async function tg(env, method, params) {
  try {
    const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(params),
    });
    return await r.json();
  } catch (e) { return { ok: false, description: String(e) }; }
}

const memo = new Map();
// Положительный результат помним 5 минут, отрицательный только 10 секунд (человек мог только что подписаться). fresh=true: кнопка «Проверить».
async function isMember(env, uid, fresh) {
  const k = "m" + uid, c = memo.get(k);
  if (c && !fresh && Date.now() - c.t < (c.v ? SUB_RECHECK : 10000)) return c.v;
  const j = await tg(env, "getChatMember", { chat_id: env.CHANNEL, user_id: uid });
  let v = false;
  if (j.ok) {
    const s = j.result.status;
    v = s === "member" || s === "administrator" || s === "creator" || (s === "restricted" && j.result.is_member === true);
  } else if (memo.get(k)) return memo.get(k).v; // Telegram не ответил: оставляем прошлый результат
  memo.set(k, { t: Date.now(), v });
  return v;
}

// ---------- Clash Royale API ----------
class CrError extends Error { constructor(status) { super("CR " + status); this.status = status; } }

async function cr(env, path, retry = true) {
  const base = (env.CR_BASE || "https://proxy.royaleapi.dev/v1").replace(/\/$/, "");
  const r = await fetch(base + path, { headers: { Authorization: "Bearer " + String(env.CR_TOKEN || "").trim(), Accept: "application/json" } });
  if (r.status === 404) return null;
  if (r.status === 429 && retry) { await sleep(600); return cr(env, path, false); }
  if (!r.ok) throw new CrError(r.status);
  return r.json();
}

// ---------- разбор данных API ----------
const lvlOf = (c) => {
  const raw = c.level || 0, mx = c.maxLevel || 0;
  return raw > 0 && mx > 0 ? Math.max(1, Math.min(LEVEL_CAP, raw + LEVEL_CAP - mx)) : raw;
};
const cardRow = (c) => [c.name, c.id || 0, lvlOf(c), (c.evolutionLevel || 0) > 0 ? 1 : 0];

function compactProfile(p) {
  const pol = p.currentPathOfLegendSeasonResult || {};
  const last = p.lastPathOfLegendSeasonResult || {};
  const best = p.bestPathOfLegendSeasonResult || {};
  const deck = (p.currentDeck || []).slice(0, 8).map((c) => ({
    n: c.name, id: c.id || 0, lvl: lvlOf(c), cost: c.elixirCost || 0, evo: (c.evolutionLevel || 0) > 0 ? 1 : 0,
    ic: (c.iconUrls || {}).medium || "", ei: (c.iconUrls || {}).evolutionMedium || "",
  }));
  return {
    name: p.name, tag: String(p.tag || "").replace("#", ""), exp: p.expLevel,
    tr: p.trophies, best: p.bestTrophies, w: p.wins, l: p.losses, bc: p.battleCount, tc: p.threeCrownWins,
    clan: p.clan ? { tag: String(p.clan.tag || "").replace("#", ""), name: p.clan.name } : null, role: p.role || "",
    pol: { lg: pol.leagueNumber || 0, tr: pol.trophies == null ? null : pol.trophies, rank: pol.rank || null },
    lastPol: { lg: last.leagueNumber || 0, tr: last.trophies == null ? null : last.trophies, rank: last.rank || null },
    bestPol: { lg: best.leagueNumber || 0, tr: best.trophies == null ? null : best.trophies },
    deck, tower: ((p.currentDeckSupportCards || [])[0] || {}).name || "",
    fav: (p.currentFavouriteCard || {}).name || "",
  };
}

const NOT_COUNTED = /friendly|clanmate|training|trail/i;

function parseBattle(b) {
  const team = b.team || [], opp = b.opponent || [];
  const me = team[0], op = opp[0];
  const t = parseTime(b.battleTime);
  if (!t || !me || !op) return null;
  const sum = (a) => a.reduce((n, x) => n + (x.crowns || 0), 0);
  const cMe = sum(team), cOp = sum(opp);
  const type = String(b.type || "");
  return {
    t, type, mode: (b.gameMode || {}).name || "",
    res: cMe > cOp ? "w" : cMe < cOp ? "l" : "d", cMe, cOp,
    startTr: typeof me.startingTrophies === "number" ? me.startingTrophies : null,
    trc: typeof me.trophyChange === "number" ? me.trophyChange : null,
    oppName: op.name || "", oppTag: String(op.tag || "").replace("#", ""), oppClan: (op.clan || {}).name || "",
    myDeck: (me.cards || []).slice(0, 8).map(cardRow), oppDeck: (op.cards || []).slice(0, 8).map(cardRow),
    cnt: NOT_COUNTED.test(type) ? 0 : 1,
  };
}

// ---------- опрос игрока и запись в D1 ----------
// Возвращает число новых боёв. withProfile: обязательно обновить профиль (по запросу пользователя).
async function pollPlayer(env, tag, withProfile) {
  const now = Date.now();
  const row = await one(env, "SELECT * FROM players WHERE tag=?", tag);
  const needProfile = withProfile || !row || !row.profile;
  const [log, prof] = await Promise.all([
    cr(env, `/players/${enc(tag)}/battlelog`),
    needProfile ? cr(env, `/players/${enc(tag)}`) : Promise.resolve(undefined),
  ]);
  if (log === null || prof === null) throw new CrError(404);

  const parsed = (Array.isArray(log) ? log : []).map(parseBattle).filter(Boolean).sort((a, b) => a.t - b.t);
  const since = (row ? row.last_battle : 0) - 600000;
  const known = new Set((await all(env, "SELECT t FROM battles WHERE tag=? AND t>?", tag, since)).map((r) => r.t));
  const fresh = parsed.filter((b) => b.t > since && !known.has(b.t));

  let profile = prof !== undefined ? compactProfile(prof) : null;
  // Нужен ли свежий профиль: появились новые бои, значит кубки и медали изменились
  if (!profile && fresh.length) {
    const p2 = await cr(env, `/players/${enc(tag)}`);
    if (p2) profile = compactProfile(p2);
  }

  // Изменение очков Path of Legends: если API не отдал, а новый бой один, берём разницу с прошлым значением
  const polNow = profile ? (profile.pol.tr == null ? null : profile.pol.tr) : null;
  if (fresh.length === 1 && polNow != null && row && row.pol_prev != null) {
    const b = fresh[0];
    if (b.trc == null && /legend/i.test(b.type)) b.trc = polNow - row.pol_prev;
  }

  let streak = row ? row.streak : 0, best = row ? row.best_streak : 0;
  for (const b of fresh) {
    if (!b.cnt) continue;
    if (b.res === "w") { streak = streak > 0 ? streak + 1 : 1; if (streak > best) best = streak; }
    else if (b.res === "l") streak = streak < 0 ? streak - 1 : -1;
    else streak = 0;
  }
  const lastBattle = parsed.length ? Math.max(row ? row.last_battle : 0, parsed[parsed.length - 1].t) : (row ? row.last_battle : 0);

  const ops = [];
  for (const b of fresh) {
    ops.push(stmt(env, `INSERT OR IGNORE INTO battles (tag,t,type,mode,res,cr_me,cr_op,start_tr,tr_change,opp_name,opp_tag,opp_clan,my_deck,opp_deck,cnt)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, tag, b.t, b.type, b.mode, b.res, b.cMe, b.cOp, b.startTr, b.trc,
      b.oppName, b.oppTag, b.oppClan, JSON.stringify(b.myDeck), JSON.stringify(b.oppDeck), b.cnt));
  }
  const name = profile ? profile.name : row ? row.name : "";
  ops.push(stmt(env, `INSERT INTO players (tag,name,last_poll,last_battle,profile,profile_ts,streak,best_streak,pol_prev,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(tag) DO UPDATE SET name=excluded.name,last_poll=excluded.last_poll,last_battle=excluded.last_battle,
        profile=COALESCE(excluded.profile,players.profile),profile_ts=CASE WHEN excluded.profile IS NULL THEN players.profile_ts ELSE excluded.profile_ts END,
        streak=excluded.streak,best_streak=excluded.best_streak,pol_prev=COALESCE(excluded.pol_prev,players.pol_prev)`,
    tag, name, now, lastBattle, profile ? JSON.stringify(profile) : null, profile ? now : 0, streak, best, polNow, now));
  if (profile) {
    const snap = await one(env, "SELECT trophies,pol,league FROM snaps WHERE tag=? ORDER BY ts DESC LIMIT 1", tag);
    if (!snap || snap.trophies !== profile.tr || snap.pol !== profile.pol.tr || snap.league !== profile.pol.lg) {
      ops.push(stmt(env, "INSERT OR IGNORE INTO snaps (tag,ts,trophies,pol,league) VALUES (?,?,?,?,?)", tag, now, profile.tr, profile.pol.tr, profile.pol.lg));
    }
  }
  await env.DB.batch(ops);
  return fresh.length;
}

// Данные игрока для экранов: из базы, если они свежие, иначе запрашиваем заново
async function load(env, tag, force) {
  let row = await one(env, "SELECT * FROM players WHERE tag=?", tag);
  const age = row ? Date.now() - row.last_poll : Infinity;
  let stale = false;
  if (!row || !row.profile || age > (force ? FORCE_MS : FRESH_MS)) {
    try { await pollPlayer(env, tag, true); row = await one(env, "SELECT * FROM players WHERE tag=?", tag); }
    catch (e) { if (!row || !row.profile) throw e; stale = true; }
  }
  return { row, prof: JSON.parse(row.profile), stale };
}

// ---------- сводка и советы ----------
function summarize(rows) {
  const s = { n: 0, w: 0, l: 0, d: 0, ladder: 0, ladderN: 0, ladderAll: 0, pol: 0, polN: 0, polAll: 0, three: 0, bestW: 0, bestL: 0, first: 0, last: 0, tail: [] };
  let cw = 0, cl = 0;
  for (const r of rows) {
    if (!r.cnt) continue;
    s.n++;
    if (!s.first) s.first = r.t;
    s.last = r.t;
    if (r.res === "w") { s.w++; cw++; cl = 0; if (r.cr_me === 3) s.three++; }
    else if (r.res === "l") { s.l++; cl++; cw = 0; }
    else { s.d++; cw = 0; cl = 0; }
    s.bestW = Math.max(s.bestW, cw); s.bestL = Math.max(s.bestL, cl);
    const isPol = /legend/i.test(r.type);
    if (isPol) s.polAll++; else if (/^pvp$/i.test(r.type)) s.ladderAll++;
    if (r.tr_change != null) {
      if (isPol) { s.pol += r.tr_change; s.polN++; } else { s.ladder += r.tr_change; s.ladderN++; }
    }
    s.tail.push(r.res);
  }
  s.wr = pct(s.w, s.n);
  return s;
}

// Совет «стоит ли продолжать». Простая эвристика по серии и результату дня, не гарантия.
function advice(s, isToday) {
  if (!isToday) return null;
  if (s.n < 3) return ["⚪", "Мало боёв для выводов. Играй в своём темпе."];
  const lastN = s.tail.slice(-3);
  if (lastN.length === 3 && lastN.every((x) => x === "l")) return ["🔴", "Три поражения подряд. Лучше сделать паузу: на тильте кубки тают быстрее."];
  const bad = s.wr != null && s.wr < 40 && s.n >= 6;
  const net = s.ladder + s.pol;
  if (bad || (net < 0 && s.wr != null && s.wr < 45 && s.n >= 6)) return ["🟠", "День не заходит: винрейт низкий и итог в минусе. Разумнее остановиться или сменить колоду."];
  if (s.n >= 30) return ["🟡", "30+ боёв за день: внимание падает. Короткий перерыв пойдёт на пользу."];
  if (s.wr != null && s.wr >= 55 && net >= 0) return ["🟢", "Ты в ударе: винрейт высокий, итог в плюсе. Можно продолжать."];
  return ["🟡", "Нейтральный день. Продолжай, но следи за серией: две подряд проигранные карты, и стоит выдохнуть."];
}

// ---------- оформление ----------
const polUnit = (lg, n) => (lg >= 10 ? plural(Math.abs(n), "медаль", "медали", "медалей") : plural(Math.abs(n), "очко", "очка", "очков"));
const polIcon = (lg) => (lg >= 10 ? "🏅" : "📈");
const MODE_RU = { friendly: "Дружеский", clanmate: "Бой с соклановцем", pvp: "Лестница", pathoflegend: "Path of Legends", challenge: "Испытание", tournament: "Турнир",
  riverracepvp: "Война кланов", riverraceduel: "Дуэль войны", riverraceduelcolosseum: "Дуэль войны", boatbattle: "Лодочный бой" };
const modeLabel = (b) => MODE_RU[String(b.type || "").toLowerCase()] || b.mode || b.type || "Бой";
const resIcon = (r) => (r === "w" ? "✅" : r === "l" ? "❌" : "➖");

const deckAvg = (d) => { const c = d.filter((x) => x.cost > 0); return c.length ? (c.reduce((n, x) => n + x.cost, 0) / c.length).toFixed(1) : "—"; };
const deckLink = (rows) => {
  const ids = (rows || []).map((c) => c[1]).filter(Boolean);
  return ids.length === 8 ? "https://link.clashroyale.com/deck/en?deck=" + ids.join(";") : "";
};
const deckLine = (rows) => (rows || []).map((c) => esc(c[0]) + (c[3] ? "✨" : "")).join(" · ");

function polLine(pol, lastPol) {
  if (pol && pol.lg >= 10) return `🏅 <b>${esc(LEAGUES[pol.lg] || "Лига " + pol.lg)}</b> · <b>${num(pol.tr)}</b> медалей` + (pol.rank ? ` · место <b>${num(pol.rank)}</b>` : "");
  if (pol && pol.lg > 0) return `📈 <b>${esc(LEAGUES[pol.lg] || "Лига " + pol.lg)}</b> · <b>${num(pol.tr)}</b> очков`;
  if (lastPol && lastPol.lg > 0) return `📈 Прошлый сезон: ${esc(LEAGUES[lastPol.lg] || "Лига " + lastPol.lg)}` + (lastPol.lg >= 10 ? ` · ${num(lastPol.tr)} медалей` : "");
  return "";
}

function nav(active, extra) {
  const b = (txt, key, data) => ({ text: (active === key ? "▸ " : "") + txt, callback_data: data });
  const rows = [
    [b("👤 Профиль", "p", "p"), b("⚔️ Лог боёв", "b", "b:0")],
    [b("📊 Сводка", "s", "s:0"), b("🏰 Клан", "c", "c")],
  ];
  if (extra && extra.length) rows.push(extra);
  return { inline_keyboard: rows };
}
const footer = (row, stale) => `\n<i>${stale ? "⚠️ Сервер игры не ответил, данные могут быть неактуальны · " : ""}обновлено ${hhmm(row.last_poll)} МСК</i>`;

async function screenHome(env, user, force) {
  const { row, prof, stale } = await load(env, user.tag, force);
  const day = await all(env, "SELECT * FROM battles WHERE tag=? AND t>=? ORDER BY t ASC", user.tag, mskDayStart(Date.now()));
  const s = summarize(day);
  const lines = [
    "<b>EURUS TRACKER</b>", LINE,
    `👤 <b>${esc(prof.name)}</b>  <code>#${esc(prof.tag)}</code>`,
  ];
  if (prof.clan) lines.push(`🏰 ${esc(prof.clan.name)}`);
  const pl = polLine(prof.pol, prof.lastPol);
  lines.push(`🏆 <b>${num(prof.tr)}</b> кубков`, ...(pl ? [pl] : []), LINE);
  if (s.n) {
    lines.push(`📊 <b>Сегодня</b>: ${s.n} ${plural(s.n, "бой", "боя", "боёв")} · ${s.w}✅ ${s.l}❌` + (s.d ? ` ${s.d}➖` : "") + ` · ${s.wr}%`);
    const ch = [];
    if (s.ladderN) ch.push(`${sgn(s.ladder)} 🏆`);
    if (s.polN) ch.push(`${sgn(s.pol)} ${polIcon(prof.pol.lg)}`);
    if (ch.length) lines.push("📈 " + ch.join("  ·  "));
  } else lines.push("📊 Сегодня боёв ещё нет");
  if (row.streak >= 2) lines.push(`🔥 Серия побед: <b>${row.streak}</b>`);
  lines.push("", "Выбери раздел 👇");
  return { text: lines.join("\n") + footer(row, stale), kb: nav("h", [{ text: "🔄 Обновить", callback_data: "h!" }, { text: "🔗 Сменить тег", callback_data: "x" }]) };
}

function plural(n, a, b, c) { const m = n % 100, k = n % 10; return m >= 11 && m <= 14 ? c : k === 1 ? a : k >= 2 && k <= 4 ? b : c; }

async function screenProfile(env, user, force) {
  const { row, prof, stale } = await load(env, user.tag, force);
  const recent = await all(env, "SELECT res,cnt FROM battles WHERE tag=? AND cnt=1 ORDER BY t DESC LIMIT 25", user.tag);
  const rw = recent.filter((r) => r.res === "w").length;
  const wrAll = pct(prof.w, (prof.w || 0) + (prof.l || 0));
  const wrRec = pct(rw, recent.length);
  const L = [
    `👤 <b>${esc(prof.name)}</b>  <code>#${esc(prof.tag)}</code>`,
    `⭐ Уровень <b>${prof.exp || "—"}</b>` + (prof.clan ? `  ·  🏰 ${esc(prof.clan.name)}` : ""), LINE,
    `🏆 Кубки  <b>${num(prof.tr)}</b>   <i>рекорд ${num(prof.best)}</i>`,
  ];
  const pl = polLine(prof.pol, prof.lastPol);
  if (pl) L.push(pl);
  if (prof.bestPol && prof.bestPol.lg >= 10) L.push(`🥇 Лучший сезон: ${num(prof.bestPol.tr)} медалей`);
  L.push(LINE);
  if (wrAll != null) L.push(`📈 Винрейт  <b>${wrAll}%</b>  ${bar(wrAll)}`, `     ${num(prof.w)} побед · ${num(prof.l)} поражений`);
  if (wrRec != null) L.push(`⚡ Последние ${recent.length}: <b>${wrRec}%</b>  ${bar(wrRec)}`);
  const sk = row.streak >= 2 ? `🔥 Серия побед <b>${row.streak}</b>` : row.streak <= -2 ? `🧊 Серия поражений <b>${-row.streak}</b>` : "";
  if (sk) L.push(sk + (row.best_streak > 2 ? `   <i>лучшая замеченная: ${row.best_streak}</i>` : ""));
  else if (row.best_streak > 2) L.push(`🔥 Лучшая замеченная серия побед: <b>${row.best_streak}</b>`);
  if (prof.tc != null) L.push(`👑 Побед с тремя коронами: <b>${num(prof.tc)}</b>`);
  if (prof.deck.length) {
    L.push(LINE, `🃏 <b>Основная колода</b>  ⚡ ${deckAvg(prof.deck)}`);
    L.push("<blockquote>" + prof.deck.map((c) => `${c.evo ? "✨" : "▫️"} ${esc(c.n)}  ⚡${c.cost || "?"}  ур.${c.lvl || "?"}`).join("\n") + "</blockquote>");
    if (prof.tower) L.push(`🗼 Башня: ${esc(prof.tower)}`);
    const link = deckLink(prof.deck.map((c) => [c.n, c.id]));
    if (link) L.push(`<a href="${link}">📋 Скопировать колоду в игру</a>`);
  }
  const extra = [{ text: "🖼 Колода иконками", callback_data: "i" }, { text: "🔄 Обновить", callback_data: "p!" }];
  return { text: L.join("\n") + footer(row, stale), kb: nav("p", extra) };
}

async function screenBattles(env, user, page, force) {
  const { row, prof, stale } = await load(env, user.tag, force);
  const rows = await all(env, "SELECT * FROM battles WHERE tag=? ORDER BY t DESC LIMIT ? OFFSET ?", user.tag, PAGE + 1, page * PAGE);
  const more = rows.length > PAGE;
  const list = rows.slice(0, PAGE);
  const L = [`⚔️ <b>Лог боёв</b>  <i>страница ${page + 1}</i>`, LINE];
  if (!list.length) L.push(page ? "Дальше боёв нет." : "Боёв пока нет. Сыграй один, и он появится здесь.");
  for (const b of list) {
    const lg = /legend/i.test(b.type) ? prof.pol.lg : 0;
    let ch = "";
    if (b.tr_change != null) ch = `   ${sgn(b.tr_change)} ${/legend/i.test(b.type) ? polIcon(lg) : "🏆"}`;
    L.push(`${resIcon(b.res)} <b>${b.cr_me}:${b.cr_op}</b>  ·  ${esc(modeLabel(b))}  ·  ${hhmm(b.t)}  <i>${dayLabel(mskDayStart(b.t))}</i>${ch}`);
    L.push(`vs <b>${esc(b.opp_name || "—")}</b>` + (b.opp_clan ? ` (${esc(b.opp_clan)})` : ""));
    const my = JSON.parse(b.my_deck || "[]"), op = JSON.parse(b.opp_deck || "[]");
    const ol = deckLink(op);
    L.push("<blockquote expandable>" + `Колода соперника:\n${deckLine(op)}` + (ol ? `\n<a href="${ol}">📋 копировать</a>` : "") + `\n\nМоя колода:\n${deckLine(my)}` + "</blockquote>");
  }
  const rowBtns = [];
  if (page > 0) rowBtns.push({ text: "◀ Новее", callback_data: `b:${page - 1}` });
  rowBtns.push({ text: "🔄", callback_data: `b!:${page}` });
  if (more) rowBtns.push({ text: "Старше ▶", callback_data: `b:${page + 1}` });
  return { text: L.join("\n") + footer(row, stale), kb: nav("b", rowBtns) };
}

async function screenSummary(env, user, back, force) {
  const { row, prof, stale } = await load(env, user.tag, force);
  const start = mskDayStart(Date.now(), back);
  const rows = await all(env, "SELECT * FROM battles WHERE tag=? AND t>=? AND t<? ORDER BY t ASC", user.tag, start, start + DAY);
  const s = summarize(rows);
  const title = back === 0 ? `Сегодня, ${dayLabel(start)}` : back === 1 ? `Вчера, ${dayLabel(start)}` : dayLabel(start);
  const L = [`📊 <b>Сводка · ${title}</b>`, LINE];
  if (!s.n) {
    L.push(back === 0 ? "Сегодня боёв ещё нет." : "В этот день боёв не записано.");
    L.push("", "<i>Бот видит бои после привязки аккаунта и последние 25 боёв на момент привязки.</i>");
  } else {
    L.push(`🎮 Сыграно: <b>${s.n}</b> ${plural(s.n, "бой", "боя", "боёв")}`,
      `✅ ${s.w}   ❌ ${s.l}` + (s.d ? `   ➖ ${s.d}` : ""),
      `📈 Винрейт  <b>${s.wr}%</b>  ${bar(s.wr)}`, LINE);
    const gap = (n, all) => (all > n ? ` · у ${all - n} изменение не передано` : "");
    if (s.ladderN) L.push(`🏆 Кубки: <b>${sgn(s.ladder)}</b>  <i>за ${s.ladderN} ${plural(s.ladderN, "бой", "боя", "боёв")}${gap(s.ladderN, s.ladderAll)}</i>`);
    if (s.polN) L.push(`${polIcon(prof.pol.lg)} Path of Legends: <b>${sgn(s.pol)}</b> ${polUnit(prof.pol.lg, s.pol)}  <i>за ${s.polN} ${plural(s.polN, "бой", "боя", "боёв")}${gap(s.polN, s.polAll)}</i>`);
    if (!s.ladderN && !s.polN) L.push("🏆 Изменение кубков в этих боях не передано.");
    L.push(`🔥 Лучшая серия побед: <b>${s.bestW}</b>` + (s.bestL >= 3 ? `   🧊 худшая серия поражений: <b>${s.bestL}</b>` : ""));
    if (s.three) L.push(`👑 Побед с тремя коронами: <b>${s.three}</b>`);
    L.push(`🕒 Первый бой ${hhmm(s.first)} · последний ${hhmm(s.last)} МСК`);
    const a = advice(s, back === 0);
    if (a) L.push(LINE, `${a[0]} <b>Стоит ли продолжать?</b>`, a[1], "<i>Это простая подсказка по результатам дня, а не гарантия.</i>");
  }
  L.push("", "<i>Сводка за сутки по Москве, счётчик обнуляется в 00:00.</i>");
  const extra = [];
  if (back < 6) extra.push({ text: "◀ Раньше", callback_data: `s:${back + 1}` });
  extra.push({ text: "🔄", callback_data: `s!:${back}` });
  if (back > 0) extra.push({ text: "Позже ▶", callback_data: `s:${back - 1}` });
  return { text: L.join("\n") + footer(row, stale), kb: nav("s", extra) };
}

async function screenClan(env, user, force) {
  const { row, prof, stale } = await load(env, user.tag, force);
  if (!prof.clan) return { text: "🏰 <b>Клан</b>\n" + LINE + "\nТы сейчас не состоишь в клане." + footer(row, stale), kb: nav("c", [{ text: "🔄", callback_data: "c!" }]) };
  const ctag = prof.clan.tag;
  const ck = "clan" + ctag, hit = memo.get(ck);
  let clan, race = null, err = false;
  if (hit && Date.now() - hit.t < FRESH_MS * 3 && !force) { clan = hit.clan; race = hit.race; }
  else {
    try {
      [clan, race] = await Promise.all([
        cr(env, `/clans/${enc(ctag)}`),
        cr(env, `/clans/${enc(ctag)}/currentriverrace`).catch(() => null),
      ]);
      memo.set(ck, { t: Date.now(), clan, race });
    } catch (e) { err = true; }
  }
  if (!clan) return { text: "🏰 <b>Клан</b>\n" + LINE + "\nНе удалось получить данные клана. Попробуй позже." + footer(row, stale || err), kb: nav("c", [{ text: "🔄", callback_data: "c!" }]) };
  const members = clan.memberList || [];
  const meIdx = members.findIndex((m) => String(m.tag || "").replace("#", "") === user.tag);
  const me = meIdx >= 0 ? members[meIdx] : null;
  const L = [`🏰 <b>${esc(clan.name)}</b>  <code>#${esc(ctag)}</code>`, LINE];
  if (clan.description) L.push(`<i>${esc(String(clan.description).slice(0, 160))}</i>`);
  L.push(`👥 Участников: <b>${clan.members || members.length}</b>/50` + (clan.location && clan.location.name ? `  ·  🌍 ${esc(clan.location.name)}` : ""),
    `🏆 Очки клана: <b>${num(clan.clanScore)}</b>   ⚔️ Кубки войны: <b>${num(clan.clanWarTrophies)}</b>`,
    `🎁 Донатов в неделю: <b>${num(clan.donationsPerWeek)}</b>` + (clan.requiredTrophies ? `  ·  вход от ${num(clan.requiredTrophies)} 🏆` : ""), LINE);
  if (me) L.push(`🙋 <b>Ты</b>: ${esc(ROLES[me.role] || me.role || "участник")} · <b>${me.clanRank || meIdx + 1}</b> место · ${num(me.trophies)} 🏆 · донатов ${num(me.donations)}`);
  // Война кланов: сколько колод сыграно сегодня
  if (race && race.clan && Array.isArray(race.clan.participants)) {
    const ps = race.clan.participants;
    const mine = ps.find((p) => String(p.tag || "").replace("#", "") === user.tag);
    const used = ps.reduce((n, p) => n + (p.decksUsedToday || 0), 0);
    if (mine || used) L.push(`⚔️ <b>Война</b>: сегодня сыграно колод клана <b>${used}</b>` + (mine ? `, у тебя <b>${mine.decksUsedToday || 0}/4</b>` : ""));
  }
  const top = members.slice().sort((a, b) => (a.clanRank || 99) - (b.clanRank || 99)).slice(0, 5);
  if (top.length) {
    L.push("", "<b>Топ клана</b>");
    L.push("<blockquote>" + top.map((m, i) => `${["🥇", "🥈", "🥉", "4.", "5."][i]} ${esc(m.name)}  ·  ${num(m.trophies)} 🏆`).join("\n") + "</blockquote>");
  }
  return { text: L.join("\n") + footer(row, stale || err), kb: nav("c", [{ text: "🔄 Обновить", callback_data: "c!" }]) };
}

// ---------- обработка сообщений ----------
async function send(env, chat, text, kb) {
  return tg(env, "sendMessage", { chat_id: chat, text, parse_mode: "HTML", link_preview_options: { is_disabled: true }, ...(kb ? { reply_markup: kb } : {}) });
}
async function edit(env, chat, mid, text, kb) {
  const r = await tg(env, "editMessageText", { chat_id: chat, message_id: mid, text, parse_mode: "HTML", link_preview_options: { is_disabled: true }, reply_markup: kb });
  if (!r.ok && !/not modified/i.test(r.description || "")) return send(env, chat, text, kb);
  return r;
}

const getUser = (env, uid) => one(env, "SELECT * FROM users WHERE tg_id=?", uid);
// Пока человек пользуется ботом и подписан, считаем его активным (по cron опрашиваем только таких). Пишем не чаще раза в час.
const touch = async (env, user) => { if (user && Date.now() - user.sub_ts > 3600000) await exec(env, "UPDATE users SET sub_ts=? WHERE tg_id=?", Date.now(), user.tg_id); };

function gateKb(env) {
  return { inline_keyboard: [[{ text: "📢 Открыть канал", url: "https://t.me/" + String(env.CHANNEL).replace("@", "") }, { text: "✅ Проверить", callback_data: "chk" }]] };
}
const gateText = (env) => `Бот открыт для подписчиков канала ${esc(env.CHANNEL)}. Подпишись и нажми «Проверить».`;
const askTag = "Отправь мне свой игровой тег, например <code>#2PP0LCG</code>.\nЕго видно в профиле игры под ником.";

async function linkTag(env, chat, uid, text) {
  const tag = normTag(text);
  if (!tag) return send(env, chat, "Не похоже на тег. Он состоит из символов <code>0289PYLQGRJCUV</code>, например <code>#2PP0LCG</code>.");
  let ok;
  try { ok = await cr(env, `/players/${enc(tag)}`); }
  catch (e) { return send(env, chat, "Сервер Clash Royale сейчас не отвечает. Попробуй через минуту."); }
  if (!ok) return send(env, chat, "Игрок с таким тегом не найден. Проверь тег и отправь ещё раз.");
  await exec(env, `INSERT INTO users (tg_id,tag,created_at,sub_ts) VALUES (?,?,?,?)
    ON CONFLICT(tg_id) DO UPDATE SET tag=excluded.tag,sub_ts=excluded.sub_ts`, uid, tag, Date.now(), Date.now());
  try { await pollPlayer(env, tag, true); } catch (e) { /* профиль подтянется по cron */ }
  const s = await screenHome(env, { tag }, false).catch(() => null);
  if (!s) return send(env, chat, "Аккаунт привязан, данные подтянутся через минуту. Отправь /start.");
  await send(env, chat, "✅ Аккаунт привязан.");
  return send(env, chat, s.text, s.kb);
}

async function onMessage(env, m) {
  if (!m.from || m.chat.type !== "private") return;
  const chat = m.chat.id, uid = m.from.id, text = (m.text || "").trim();
  const admin = String(uid) === String(env.ADMIN_ID);
  if (!admin && !(await isMember(env, uid))) return send(env, chat, gateText(env), gateKb(env));
  if (admin && /^\/stat(s)?(@\w+)?$/.test(text)) {
    const u = await one(env, "SELECT COUNT(*) c FROM users"), p = await one(env, "SELECT COUNT(*) c FROM players"), b = await one(env, "SELECT COUNT(*) c FROM battles");
    return send(env, chat, `👥 Пользователей: ${u.c}\n🎮 Игроков в наблюдении: ${p.c}\n⚔️ Боёв в базе: ${b.c}`);
  }
  const user = await getUser(env, uid);
  await touch(env, user);
  if (/^\/start/.test(text) || /^\/menu/.test(text)) {
    if (!user) return send(env, chat, "<b>EURUS TRACKER</b>\nСтатистика, лог боёв и сводка дня по Clash Royale.\n\n" + askTag);
    const s = await screenHome(env, user, false).catch(() => null);
    return s ? send(env, chat, s.text, s.kb) : send(env, chat, "Сервер игры сейчас не отвечает. Попробуй через минуту.");
  }
  if (/^\/help/.test(text)) return send(env, chat, "Отправь тег игрока, и я привяжу аккаунт. Дальше всё через кнопки: профиль, лог боёв, сводка за день и клан. /menu открывает главную, /start тоже.");
  if (user ? /^#/.test(text) : true) return linkTag(env, chat, uid, text);
  const s = await screenHome(env, user, false).catch(() => null);
  return s ? send(env, chat, s.text, s.kb) : send(env, chat, "Сервер игры сейчас не отвечает. Попробуй через минуту.");
}

async function onCallback(env, cq) {
  const uid = cq.from.id, msg = cq.message, data = cq.data || "";
  if (!msg) return tg(env, "answerCallbackQuery", { callback_query_id: cq.id });
  const chat = msg.chat.id, mid = msg.message_id;
  const admin = String(uid) === String(env.ADMIN_ID);
  if (!admin && !(await isMember(env, uid, data === "chk"))) {
    await tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: data === "chk" ? "Подписки пока нет" : "", show_alert: data === "chk" });
    if (data !== "chk") await edit(env, chat, mid, gateText(env), gateKb(env));
    return;
  }
  if (data !== "chk" && data !== "i") await tg(env, "answerCallbackQuery", { callback_query_id: cq.id });
  const user = await getUser(env, uid);
  if (data === "chk") {
    await tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: "Подписка подтверждена" });
    if (user) { const s = await screenHome(env, user, false).catch(() => null); if (s) return edit(env, chat, mid, s.text, s.kb); }
    return edit(env, chat, mid, askTag);
  }
  if (!user) return send(env, chat, askTag);
  if (data === "x") return send(env, chat, "Отправь новый тег, и я перепривяжу аккаунт.\n\n" + askTag);
  const mm = /^([a-z])(!)?(?::(\d+))?$/.exec(data);
  if (!mm) return;
  const [, scr, bang, a] = mm, force = !!bang, arg = a ? parseInt(a, 10) : 0;
  if (scr === "i") {
    await tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: "Отправляю колоду" });
    const row = await one(env, "SELECT profile FROM players WHERE tag=?", user.tag);
    const prof = row && row.profile ? JSON.parse(row.profile) : null;
    const media = ((prof && prof.deck) || []).map((c) => ({ type: "photo", media: (c.evo && c.ei) || c.ic })).filter((x) => x.media);
    if (media.length >= 2) {
      media[0].caption = `🃏 Основная колода · ⚡ ${deckAvg(prof.deck)}`;
      await tg(env, "sendMediaGroup", { chat_id: chat, media });
    }
    return;
  }
  let s;
  try {
    if (scr === "p") s = await screenProfile(env, user, force);
    else if (scr === "b") s = await screenBattles(env, user, arg, force);
    else if (scr === "s") s = await screenSummary(env, user, arg, force);
    else if (scr === "c") s = await screenClan(env, user, force);
    else s = await screenHome(env, user, force);
  } catch (e) {
    return edit(env, chat, mid, "Сервер Clash Royale сейчас не отвечает. Попробуй через минуту.", nav(scr));
  }
  await touch(env, user);
  return edit(env, chat, mid, s.text, s.kb);
}

// ---------- cron ----------
const pollEvery = (idle) => (idle < 2 * 3600000 ? 4 * 60000 : idle < DAY ? 15 * 60000 : 60 * 60000);

async function cron(env) {
  const now = Date.now(), d = new Date(now);
  if (d.getUTCHours() === 21 && d.getUTCMinutes() === 0) { // 00:00 по Москве: чистим старую историю
    await exec(env, "DELETE FROM battles WHERE t<?", now - KEEP_DAYS * DAY);
    await exec(env, "DELETE FROM snaps WHERE ts<?", now - KEEP_DAYS * DAY);
  }
  const rows = await all(env, `SELECT p.tag,p.last_poll,p.last_battle FROM players p
    WHERE EXISTS (SELECT 1 FROM users u WHERE u.tag=p.tag AND u.sub_ts>?) ORDER BY p.last_poll ASC LIMIT 60`, now - 7 * DAY);
  const batch = Number(env.BATCH) || 8;
  const due = rows.filter((r) => now - r.last_poll >= pollEvery(now - r.last_battle)).slice(0, batch);
  for (const r of due) {
    try { await pollPlayer(env, r.tag, false); }
    catch (e) {
      await exec(env, "UPDATE players SET last_poll=? WHERE tag=?", Date.now(), r.tag); // не долбим сломанный тег
      if (e && e.status === 429) break;
    }
  }
}


export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname === "/tg" && req.method === "POST") {
      if (req.headers.get("x-telegram-bot-api-secret-token") !== env.WEBHOOK_SECRET) return new Response("no", { status: 403 });
      let upd;
      try { upd = await req.json(); } catch (e) { return new Response("bad", { status: 400 }); }
      try {
        if (upd.message) await onMessage(env, upd.message);
        else if (upd.callback_query) await onCallback(env, upd.callback_query);
      } catch (e) {
        const chat = (upd.message && upd.message.chat.id) || (upd.callback_query && upd.callback_query.message && upd.callback_query.message.chat.id);
        if (chat) await send(env, chat, "Что-то пошло не так. Попробуй ещё раз через минуту.");
      }
      return new Response("ok");
    }
    return new Response("eurus tracker");
  },
  async scheduled(event, env, ctx) { ctx.waitUntil(cron(env)); },
};
