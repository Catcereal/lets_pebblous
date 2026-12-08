// ==========================================================
// lets_pebblous — Cloudflare Worker
//
// 웹페이지(Pebble 폴더)는 Cloudflare가 그대로 내보내고,
// 아래 주소만 이 코드가 처리합니다.
//
//   POST /api/seminar             패션 세미나 신청 저장
//   GET  /event-sheet             신청 현황 표 (Fashion Seminar) — 비밀번호 필요
//   GET  /event-sheet/csv         같은 표를 엑셀용 CSV 파일로 내려받기
//   POST /event-sheet/login       비밀번호 확인
//   POST /event-sheet/logout      로그아웃
//   POST /event-sheet/delete      신청 정보 전체 삭제 (강연 후 파기)
//
// 🔒 /event-sheet 비밀번호는 코드가 아니라 Cloudflare에 'SHEET_PASSWORD' 라는
//    Secret(비밀 값)으로 넣습니다. 설정 전에는 표가 열리지 않습니다.
//    Cloudflare 대시보드 → Workers & Pages → lets-pebblous → Settings
//    → Variables and Secrets → Add → Type: Secret, Name: SHEET_PASSWORD
//
// 신청 데이터는 Cloudflare Durable Object(SQLite)에
// "Fashion Seminar" 라는 이름의 표로 저장됩니다.
// ==========================================================
import { DurableObject } from 'cloudflare:workers';

const TABLE = 'Fashion Seminar';
const SEMINAR_YEAR = 2026; // 연령대 계산 기준 (강연 연도)

const SESSION_COOKIE = 'pebblous_sheet';
const SESSION_SECONDS = 12 * 60 * 60; // 로그인 유지 12시간
const MAX_TRIES = 10;                 // 비밀번호를 이만큼 틀리면
const LOCK_MS = 15 * 60 * 1000;       // 15분 동안 로그인 막기

const SIDO = [
  '서울', '경기', '인천', '부산', '대구', '광주', '대전', '울산', '세종',
  '강원', '충북', '충남', '전북', '전남', '경북', '경남', '제주', '해외·기타',
];
const COLS = ['번호', '이름', '연락처', '출생연도', '거주지', '개인정보 동의', '신청일시'];

// ---------- 저장소 (Durable Object + SQLite) ----------
export class SeminarStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS "${TABLE}" (
      "번호"         INTEGER PRIMARY KEY,
      "이름"         TEXT NOT NULL,
      "연락처"       TEXT NOT NULL UNIQUE,
      "출생연도"     INTEGER NOT NULL,
      "거주지"       TEXT NOT NULL,
      "개인정보 동의" TEXT NOT NULL,
      "신청일시"     TEXT NOT NULL
    )`);
    // 비밀번호 무차별 대입을 막기 위한 실패 기록
    this.sql.exec(`CREATE TABLE IF NOT EXISTS login_attempts (
      ip TEXT PRIMARY KEY, tries INTEGER NOT NULL, first_at INTEGER NOT NULL
    )`);
  }

  add(e) {
    const dup = this.sql.exec(`SELECT 1 FROM "${TABLE}" WHERE "연락처" = ?`, e.phone).toArray();
    if (dup.length) return { ok: false, reason: 'duplicate' };
    this.sql.exec(
      `INSERT INTO "${TABLE}" ("이름", "연락처", "출생연도", "거주지", "개인정보 동의", "신청일시")
       VALUES (?, ?, ?, ?, ?, ?)`,
      e.name, e.phone, e.birthYear, e.region, e.consent, e.createdAt,
    );
    return { ok: true };
  }

  list() {
    return this.sql.exec(`SELECT * FROM "${TABLE}" ORDER BY "번호"`).toArray();
  }

  clear() {
    this.sql.exec(`DELETE FROM "${TABLE}"`);
    return { ok: true };
  }

  loginAllowed(ip) {
    const r = this.sql.exec('SELECT tries, first_at FROM login_attempts WHERE ip = ?', ip).toArray()[0];
    return !(r && r.tries >= MAX_TRIES && Date.now() - r.first_at < LOCK_MS);
  }

  loginFailed(ip) {
    const now = Date.now();
    const r = this.sql.exec('SELECT first_at FROM login_attempts WHERE ip = ?', ip).toArray()[0];
    if (!r || now - r.first_at >= LOCK_MS) {
      this.sql.exec('INSERT OR REPLACE INTO login_attempts (ip, tries, first_at) VALUES (?, 1, ?)', ip, now);
    } else {
      this.sql.exec('UPDATE login_attempts SET tries = tries + 1 WHERE ip = ?', ip);
    }
  }

  loginSucceeded(ip) {
    this.sql.exec('DELETE FROM login_attempts WHERE ip = ?', ip);
  }
}

const store = (env) => env.SEMINAR.get(env.SEMINAR.idFromName('fashion-seminar-2026-12-11'));

// ---------- 라우팅 ----------
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (path === '/api/seminar') {
      if (request.method !== 'POST') return json({ ok: false, message: '잘못된 요청입니다.' }, 405);
      return apply(request, env);
    }
    if (path === '/event-sheet.csv') return redirect('/event-sheet/csv');
    if (path === '/event-sheet' || path.startsWith('/event-sheet/')) return eventSheet(request, env, path);
    return env.ASSETS.fetch(request);
  },
};

// ---------- 신청 저장 ----------
async function apply(request, env) {
  if (!sameOrigin(request)) return json({ ok: false, message: '잘못된 요청입니다.' }, 403);
  if (Number(request.headers.get('Content-Length') || 0) > 4096) return json({ ok: false, message: '요청이 너무 큽니다.' }, 413);

  let body;
  try { body = await request.json(); } catch { return json({ ok: false, message: '잘못된 요청입니다.' }, 400); }
  if (body.website) return json({ ok: true }); // 스팸 봇용 숨은 칸

  const name = String(body.name ?? '').trim().replace(/\s+/g, ' ');
  const digits = String(body.phone ?? '').replace(/\D/g, '');
  const birthYear = Number(body.birthYear);
  const sido = String(body.sido ?? '').trim();
  const sigungu = String(body.sigungu ?? '').trim().replace(/\s+/g, ' ');

  if (!name || name.length > 30) return json({ ok: false, field: 'name', message: '이름을 확인해 주세요.' }, 400);
  if (!/^01[016789]\d{7,8}$/.test(digits)) return json({ ok: false, field: 'phone', message: '연락처를 010-1234-5678 형식으로 입력해 주세요.' }, 400);
  if (!Number.isInteger(birthYear) || birthYear < 1930 || birthYear > SEMINAR_YEAR - 10) return json({ ok: false, field: 'birthYear', message: '출생연도를 선택해 주세요.' }, 400);
  if (!SIDO.includes(sido)) return json({ ok: false, field: 'sido', message: '거주지(시·도)를 선택해 주세요.' }, 400);
  if (!sigungu || sigungu.length > 20) return json({ ok: false, field: 'sigungu', message: '거주지(시·군·구)를 입력해 주세요.' }, 400);
  if (body.consent !== true) return json({ ok: false, field: 'consent', message: '개인정보 수집·이용에 동의해 주세요.' }, 400);

  const phone = digits.length === 11
    ? `${digits.slice(0, 3)}-${digits.slice(3, 7)}-${digits.slice(7)}`
    : `${digits.slice(0, 3)}-${digits.slice(3, 6)}-${digits.slice(6)}`;

  const result = await store(env).add({
    name,
    phone,
    birthYear,
    region: `${sido} ${sigungu}`,
    consent: '동의',
    createdAt: kstNow(),
  });
  if (!result.ok) return json({ ok: false, field: 'phone', message: '이미 이 연락처로 신청하셨어요.' }, 409);
  return json({ ok: true });
}

// ---------- /event-sheet (비밀번호 보호) ----------
async function eventSheet(request, env, path) {
  const password = env.SHEET_PASSWORD;
  if (!password) return html(notConfiguredPage(), 503);

  const method = request.method;
  const isGet = method === 'GET' || method === 'HEAD';

  if (path === '/event-sheet/login') {
    if (method !== 'POST') return redirect('/event-sheet');
    return login(request, env, password);
  }
  if (path === '/event-sheet/logout') {
    if (method !== 'POST' || !sameOrigin(request)) return redirect('/event-sheet');
    return redirect('/event-sheet', clearCookie());
  }

  const authed = await validSession(request, password);
  if (!authed) return isGet && path === '/event-sheet' ? html(loginPage(), 401) : redirect('/event-sheet');

  if (path === '/event-sheet' && isGet) {
    const rows = await store(env).list();
    return html(sheetPage(rows, new URL(request.url).searchParams.has('deleted')));
  }
  if (path === '/event-sheet/csv' && isGet) {
    return csv(await store(env).list());
  }
  if (path === '/event-sheet/delete' && method === 'POST') {
    if (!sameOrigin(request)) return new Response('Forbidden', { status: 403 });
    const form = await request.formData().catch(() => null);
    if (String(form?.get('confirm') ?? '').trim() !== '삭제') return redirect('/event-sheet');
    await store(env).clear();
    return redirect('/event-sheet?deleted=1');
  }
  return redirect('/event-sheet');
}

async function login(request, env, password) {
  if (!sameOrigin(request)) return new Response('Forbidden', { status: 403 });
  const ip = request.headers.get('CF-Connecting-IP') || 'local';
  const s = store(env);
  if (!(await s.loginAllowed(ip))) {
    return html(loginPage('비밀번호를 여러 번 틀려서 잠시 잠겼어요. 15분 뒤에 다시 시도해 주세요.'), 429);
  }
  const form = await request.formData().catch(() => null);
  const input = String(form?.get('password') ?? '');
  if (!input || input.length > 200 || !(await samePassword(input, password))) {
    await s.loginFailed(ip);
    return html(loginPage('비밀번호가 맞지 않아요.'), 401);
  }
  await s.loginSucceeded(ip);
  return redirect('/event-sheet', sessionCookie(await makeSession(password)));
}

// ---------- 로그인 세션 (서명된 쿠키) ----------
const enc = new TextEncoder();
const hmacKey = (password) => crypto.subtle.importKey(
  'raw', enc.encode(`event-sheet:${password}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'],
);
const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64url = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));

async function makeSession(password) {
  const exp = String(Date.now() + SESSION_SECONDS * 1000);
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(password), enc.encode(exp));
  return `${exp}.${b64url(sig)}`;
}

async function validSession(request, password) {
  const value = getCookie(request, SESSION_COOKIE);
  if (!value) return false;
  const [exp, sig] = value.split('.');
  if (!exp || !sig || !(Number(exp) > Date.now())) return false;
  try {
    return await crypto.subtle.verify('HMAC', await hmacKey(password), fromB64url(sig), enc.encode(exp));
  } catch {
    return false;
  }
}

async function samePassword(a, b) {
  const [ha, hb] = await Promise.all([a, b].map((s) => crypto.subtle.digest('SHA-256', enc.encode(s))));
  return crypto.subtle.timingSafeEqual(ha, hb);
}

const sessionCookie = (v) => `${SESSION_COOKIE}=${v}; Path=/event-sheet; Max-Age=${SESSION_SECONDS}; HttpOnly; Secure; SameSite=Strict`;
const clearCookie = () => `${SESSION_COOKIE}=; Path=/event-sheet; Max-Age=0; HttpOnly; Secure; SameSite=Strict`;

function getCookie(request, name) {
  const header = request.headers.get('Cookie') || '';
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return '';
}

// ---------- 페이지 ----------
function shell(title, body, css = '') {
  return `<!DOCTYPE html>
<html lang="ko">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="robots" content="noindex, nofollow">
  <title>${title} | lets_pebblous</title>
  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="https://cdn.jsdelivr.net/gh/orioncactus/pretendard@v1.3.9/dist/web/static/pretendard.min.css">
  <link rel="stylesheet" href="/site.css">
  <style>
    .gate { min-height: 100vh; display: grid; place-items: center; padding: 40px 20px; }
    .gate-card { width: 100%; max-width: 400px; padding: 40px 34px 34px; border-radius: 28px; background: var(--paper); box-shadow: 0 30px 60px -36px rgba(40,36,30,.3), 0 0 0 1px rgba(0,0,0,.04); }
    .gate-card img { height: 20px; width: auto; }
    .gate-card h1 { margin-top: 30px; font-size: 1.6rem; font-weight: 700; letter-spacing: -.04em; }
    .gate-card p { margin-top: 8px; font-size: .92rem; color: var(--sub); line-height: 1.7; }
    .gate-card form { margin-top: 26px; display: grid; gap: 12px; }
    .gate-card input { height: 52px; padding: 0 16px; border: 1.5px solid var(--line); border-radius: 14px; background: var(--bg); font: inherit; font-size: 1rem; }
    .gate-card input:focus { outline: none; border-color: var(--pebble); background: #fff; }
    .gate-card .btn { width: 100%; }
    .gate-card .err { margin-top: 18px; padding: 12px 14px; border-radius: 12px; background: #F8E9E7; color: #A8443B; font-size: .88rem; font-weight: 600; }
    ${css}
  </style>
</head>
<body>
${body}
</body>
</html>`;
}

function loginPage(error = '') {
  return shell('신청 현황 로그인', `
  <main class="gate">
    <div class="gate-card">
      <img src="/logo-wordmark.png" alt="pebblous" width="1335" height="298">
      <h1>Fashion Seminar</h1>
      <p>신청 현황은 관리자만 볼 수 있어요.<br>비밀번호를 입력해 주세요.</p>
      ${error ? `<p class="err" role="alert">${esc(error)}</p>` : ''}
      <form method="post" action="/event-sheet/login">
        <input type="password" name="password" autocomplete="current-password" placeholder="비밀번호" aria-label="비밀번호" required autofocus>
        <button class="btn btn-ink" type="submit">들어가기</button>
      </form>
    </div>
  </main>`);
}

function notConfiguredPage() {
  return shell('신청 현황', `
  <main class="gate">
    <div class="gate-card">
      <img src="/logo-wordmark.png" alt="pebblous" width="1335" height="298">
      <h1>잠겨 있어요</h1>
      <p>관리자 비밀번호가 아직 설정되지 않아 신청 현황을 열 수 없어요.<br>
        (관리자: Cloudflare에서 SHEET_PASSWORD 비밀 값을 추가해 주세요)</p>
    </div>
  </main>`);
}

function sheetPage(rows, deleted) {
  const ages = count(rows, (r) => ageGroup(r['출생연도']), ['10대', '20대', '30대', '40대', '50대 이상']);
  const regions = count(rows, (r) => String(r['거주지']).split(' ')[0], SIDO);

  const bars = (list) => {
    const max = Math.max(1, ...list.map(([, n]) => n));
    return list.filter(([, n]) => n > 0).map(([k, n]) => `
      <li><span>${esc(k)}</span><i style="--w:${Math.round((n / max) * 100)}%"></i><b>${n}</b></li>`).join('')
      || '<li class="none">아직 데이터가 없어요</li>';
  };

  const body = rows.length
    ? rows.map((r) => `<tr>${COLS.map((c) => `<td>${esc(r[c])}</td>`).join('')}</tr>`).join('')
    : `<tr><td colspan="${COLS.length}" class="empty">아직 신청이 없어요.</td></tr>`;

  return shell('Fashion Seminar · 신청 현황', `
  <main class="sheet">
    <div class="wrap">
      <div class="sheet-head">
        <div>
          <p class="eyebrow dot">Event Sheet</p>
          <h1>Fashion Seminar</h1>
          <p>패션쇼핑몰 랭킹에서 옷 사면 안되는 이유 · 2026.12.11(금) 19:30 · 서울창업허브 공덕</p>
        </div>
        <div class="btns">
          <a class="btn btn-line" href="/event-sheet">새로고침</a>
          <a class="btn btn-ink" href="/event-sheet/csv">CSV 내려받기</a>
          <form method="post" action="/event-sheet/logout"><button class="btn btn-line" type="submit">로그아웃</button></form>
        </div>
      </div>

      ${deleted ? '<p class="flash" role="status">모든 신청 정보를 삭제했어요.</p>' : ''}

      <section class="stats" aria-label="집계">
        <div class="stat"><h2>Total</h2><p class="total">${rows.length}<small>명</small></p></div>
        <div class="stat"><h2>연령대</h2><ul>${bars(ages)}</ul></div>
        <div class="stat"><h2>거주지 (시·도)</h2><ul>${bars(regions)}</ul></div>
      </section>

      <section class="table-wrap" aria-label="Fashion Seminar 신청자 표">
        <h2 class="table-title">Fashion Seminar <span>신청 ${rows.length}건 · 신청 순</span></h2>
        <table>
          <thead><tr>${COLS.map((c) => `<th scope="col">${c}</th>`).join('')}</tr></thead>
          <tbody>${body}</tbody>
        </table>
      </section>

      <section class="purge" aria-labelledby="purgeTitle">
        <div>
          <h2 id="purgeTitle">강연 후 데이터 파기</h2>
          <p>신청 때 안내한 대로 강연이 끝나면 모든 신청 정보를 삭제해 주세요. 삭제하면 되돌릴 수 없어요.<br>
            통계가 필요하면 먼저 CSV로 내려받아 두세요. 연령대는 ${SEMINAR_YEAR}년 기준 나이로 계산했어요.</p>
        </div>
        <form method="post" action="/event-sheet/delete">
          <input name="confirm" placeholder="확인을 위해 &quot;삭제&quot; 입력" aria-label="확인을 위해 삭제 라고 입력" pattern="삭제" required autocomplete="off">
          <button class="btn btn-danger" type="submit">전체 삭제</button>
        </form>
      </section>
    </div>
  </main>`, `
    .sheet { padding: 72px 0 80px; }
    .sheet-head { display: flex; flex-wrap: wrap; align-items: flex-end; justify-content: space-between; gap: 20px; }
    .sheet-head h1 { margin-top: 16px; font-size: clamp(2rem, 4.4vw, 3rem); font-weight: 700; letter-spacing: -.04em; line-height: 1.2; }
    .sheet-head p { margin-top: 10px; color: var(--sub); }
    .sheet-head .btns { display: flex; gap: 10px; flex-wrap: wrap; }
    .btn { height: 46px; font-size: .9rem; }
    .flash { margin-top: 28px; padding: 14px 18px; border-radius: 14px; background: var(--pebble-tint); font-weight: 600; }
    .stats { display: grid; grid-template-columns: 220px 1fr 1fr; gap: 16px; margin-top: 40px; }
    .stat { background: var(--paper); border: 1px solid var(--line); border-radius: 20px; padding: 22px 24px; }
    .stat h2 { font-size: .72rem; font-weight: 600; letter-spacing: .24em; text-transform: uppercase; color: var(--pebble); }
    .stat .total { margin-top: 8px; font-size: 3rem; font-weight: 700; letter-spacing: -.04em; line-height: 1; }
    .stat .total small { font-size: 1rem; font-weight: 600; margin-left: 4px; color: var(--sub); }
    .stat ul { list-style: none; margin-top: 14px; display: grid; gap: 8px; }
    .stat li { display: grid; grid-template-columns: 76px 1fr 28px; align-items: center; gap: 10px; font-size: .86rem; }
    .stat li i { height: 8px; border-radius: 999px; background: var(--pebble-tint); position: relative; overflow: hidden; }
    .stat li i::after { content: ""; position: absolute; inset: 0 auto 0 0; width: var(--w); background: var(--pebble); border-radius: inherit; }
    .stat li b { text-align: right; font-weight: 700; }
    .stat li.none { display: block; color: var(--mute); }
    .table-wrap { margin-top: 24px; background: var(--paper); border: 1px solid var(--line); border-radius: 20px; overflow-x: auto; }
    .table-title { display: flex; align-items: baseline; gap: 10px; padding: 20px 24px 14px; font-size: 1.05rem; font-weight: 700; letter-spacing: -.02em; }
    .table-title span { font-size: .8rem; font-weight: 500; color: var(--mute); }
    table { width: 100%; min-width: 720px; border-collapse: collapse; font-size: .9rem; }
    th, td { padding: 13px 18px; text-align: left; border-top: 1px solid var(--line); white-space: nowrap; }
    th { background: var(--bg); font-size: .78rem; font-weight: 600; color: var(--sub); }
    td:first-child, th:first-child { padding-left: 24px; color: var(--mute); }
    tbody tr:hover { background: #FAFAF8; }
    td.empty { text-align: center; color: var(--mute); padding: 48px 0; }
    .purge { margin-top: 24px; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 18px 28px; padding: 24px 26px; border-radius: 20px; border: 1px solid #EBCFCB; background: #FBF4F3; }
    .purge h2 { font-size: 1rem; font-weight: 700; letter-spacing: -.02em; }
    .purge p { margin-top: 6px; font-size: .84rem; line-height: 1.7; color: var(--sub); }
    .purge form { display: flex; gap: 8px; flex-wrap: wrap; }
    .purge input { height: 46px; width: 190px; padding: 0 14px; border: 1.5px solid #E2C3BE; border-radius: 12px; background: #fff; font: inherit; font-size: .9rem; }
    .purge input:focus { outline: none; border-color: #C2554B; }
    .btn-danger { background: #C2554B; color: #fff; }
    .btn-danger:hover { background: #A8443B; }
    @media (max-width: 860px) { .stats { grid-template-columns: 1fr; } }
  `);
}

function csv(rows) {
  const cell = (v) => {
    let s = String(v ?? '');
    if (/^[=+\-@]/.test(s)) s = `'${s}`; // 엑셀 수식으로 해석되지 않도록
    return `"${s.replace(/"/g, '""')}"`;
  };
  const text = '﻿' + [COLS.map(cell).join(','), ...rows.map((r) => COLS.map((c) => cell(r[c])).join(','))].join('\r\n');
  const headers = privateHeaders('text/csv; charset=utf-8');
  headers.set('Content-Disposition', 'attachment; filename="fashion-seminar.csv"');
  return new Response(text, { headers });
}

// ---------- helpers ----------
function ageGroup(year) {
  const age = SEMINAR_YEAR - Number(year);
  if (age < 20) return '10대';
  if (age < 30) return '20대';
  if (age < 40) return '30대';
  if (age < 50) return '40대';
  return '50대 이상';
}

function count(rows, keyOf, order) {
  const m = new Map(order.map((k) => [k, 0]));
  for (const r of rows) { const k = keyOf(r); m.set(k, (m.get(k) || 0) + 1); }
  return [...m.entries()];
}

function kstNow() {
  const d = new Date(Date.now() + 9 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

function sameOrigin(request) {
  const origin = request.headers.get('Origin');
  return !origin || origin === new URL(request.url).origin;
}

function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function privateHeaders(type) {
  return new Headers({
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Robots-Tag': 'noindex, nofollow',
    // no-referrer 로 두면 브라우저가 폼 제출 때 Origin 을 null 로 보내 로그인이 막혀요.
    'Referrer-Policy': 'same-origin',
  });
}

function html(body, status = 200) {
  return new Response(body, { status, headers: privateHeaders('text/html; charset=utf-8') });
}

function redirect(location, cookie) {
  const headers = privateHeaders('text/plain; charset=utf-8');
  headers.set('Location', location);
  if (cookie) headers.set('Set-Cookie', cookie);
  return new Response(null, { status: 303, headers });
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}
