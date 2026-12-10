// ==========================================================
// lets_pebblous — Cloudflare Worker
//
// 웹페이지(Pebble 폴더)는 Cloudflare가 그대로 내보내고,
// 아래 주소만 이 코드가 처리합니다.
//
//   POST /api/seminar               패션 세미나 신청 저장
//   POST /api/inner-styling         이너 스타일링 설문 결과 저장
//
//   관리자 페이지 (비밀번호 필요)
//   GET  /event-sheet               세미나 신청 현황 표 (Fashion Seminar)
//   GET  /event-sheet/csv           같은 표를 엑셀용 CSV 파일로 내려받기
//   GET  /eneagram-result           이너 스타일링 결과 표 (Inner Styling)
//                                   — 표 상자 안에서 내리면 50건씩 더 불러옵니다
//   GET  /eneagram-result/rows      위 표가 쓰는 데이터 (JSON, 50건씩)
//   GET  /eneagram-result/csv       같은 표를 CSV 파일로 내려받기
//   POST <관리자 주소>/login         비밀번호 확인
//   POST <관리자 주소>/logout        로그아웃
//   POST <관리자 주소>/delete        표의 데이터 전체 삭제
//
// 🔒 비밀번호는 코드가 아니라 Cloudflare에 'SHEET_PASSWORD' 라는
//    Secret(비밀 값)으로 넣습니다. 두 관리자 페이지가 같은 비밀번호를 쓰고,
//    설정 전에는 열리지 않습니다.
//    Cloudflare 대시보드 → Workers & Pages → lets-pebblous → Settings
//    → Variables and Secrets → Add → Type: Secret, Name: SHEET_PASSWORD
//
// 데이터는 Cloudflare Durable Object(SQLite) 한 곳에
// "Fashion Seminar", "Inner Styling" 이라는 이름의 표로 저장됩니다.
// ==========================================================
import { DurableObject } from 'cloudflare:workers';

const SEMINAR = 'Fashion Seminar';
const INNER = 'Inner Styling';
const SEMINAR_YEAR = 2026; // 연령대 계산 기준 (강연 연도)

const SESSION_SECONDS = 12 * 60 * 60; // 로그인 유지 12시간
const MAX_TRIES = 10;                 // 비밀번호를 이만큼 틀리면
const LOCK_MS = 15 * 60 * 1000;       // 15분 동안 로그인 막기
const PAGE_SIZE = 50;                 // /eneagram-result 에서 한 번에 불러오는 줄 수
const MAX_DATES = 20;                 // 이너 스타일링 일정 개수 상한 (inner-styling.html 과 같게)

const SIDO = [
  '서울', '경기', '인천', '부산', '대구', '광주', '대전', '울산', '세종',
  '강원', '충북', '충남', '전북', '전남', '경북', '경남', '제주', '해외·기타',
];
const SEMINAR_COLS = ['번호', '이름', '연락처', '출생연도', '거주지', '개인정보 동의', '신청일시'];

// 이너 스타일링 9가지 유형 — inner-styling.html 의 innerProfiles 와 이름·키워드를 같게 유지해 주세요
const INNER_TYPES = {
  1: { name: '정갈한 원칙의 조약돌', keywords: '테일러드 셋업, 정돈된 셔츠, 모노톤 컬러' },
  2: { name: '온기를 품은 조약돌', keywords: '소프트 니트, 크림·베이지 톤, 유연한 실루엣' },
  3: { name: '선명한 성취의 조약돌', keywords: '모던 블레이저, 와이드 슬랙스, 미니멀 액세서리' },
  4: { name: '고유한 무드의 조약돌', keywords: '빈티지 텍스처, 딥 컬러 포인트, 레이어드' },
  5: { name: '사유하는 통찰의 조약돌', keywords: '구조적인 코트, 차콜·네이비 톤, 실용적 디테일' },
  6: { name: '단단한 신뢰의 조약돌', keywords: '타임리스 코트, 옥스퍼드 셔츠, 클래식 캐주얼' },
  7: { name: '자유로운 유영의 조약돌', keywords: '스트리트 캐주얼, 컬러 포인트, 가벼운 아우터' },
  8: { name: '흔들리지 않는 중심의 조약돌', keywords: '레더 재킷, 숄더 라인 아우터, 묵직한 모노톤' },
  9: { name: '조화로운 안식의 조약돌', keywords: '루즈핏 니트, 어스(Earth) 톤, 내추럴 팬츠' },
};
const TYPE_NOS = [1, 2, 3, 4, 5, 6, 7, 8, 9];
const SCORE_COLS = TYPE_NOS.map((t) => `${t}형`); // 유형별 점수 (9문항 × 1~5점 = 9~45점)
const INNER_COLS = ['번호', '이름', '연락처', '결과 유형', '스타일링 가능 일정', ...SCORE_COLS, '스타일 키워드', '신청일시'];
const INNER_INSERT = ['이름', '연락처', '유형', '결과 유형', '스타일링 가능 일정', ...SCORE_COLS, '스타일 키워드', '신청일시'];
// 날짜 칸 모양: 12.11(금) 19:00
const DATE_RE = /^\d{1,2}\.\d{1,2}\([일월화수목금토]\) \d{2}:\d{2}(:\d{2})?$/;

// ---------- 저장소 (Durable Object + SQLite) ----------
export class SeminarStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS "${SEMINAR}" (
      "번호"         INTEGER PRIMARY KEY,
      "이름"         TEXT NOT NULL,
      "연락처"       TEXT NOT NULL UNIQUE,
      "출생연도"     INTEGER NOT NULL,
      "거주지"       TEXT NOT NULL,
      "개인정보 동의" TEXT NOT NULL,
      "신청일시"     TEXT NOT NULL
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS "${INNER}" (
      "번호"              INTEGER PRIMARY KEY,
      "이름"              TEXT NOT NULL,
      "연락처"            TEXT NOT NULL UNIQUE,
      "유형"              INTEGER NOT NULL,
      "결과 유형"          TEXT NOT NULL,
      "스타일링 가능 일정"  TEXT NOT NULL,
      ${SCORE_COLS.map((c) => `"${c}" INTEGER NOT NULL`).join(',\n      ')},
      "스타일 키워드"       TEXT NOT NULL,
      "신청일시"           TEXT NOT NULL
    )`);
    // 비밀번호 무차별 대입을 막기 위한 실패 기록
    this.sql.exec(`CREATE TABLE IF NOT EXISTS login_attempts (
      ip TEXT PRIMARY KEY, tries INTEGER NOT NULL, first_at INTEGER NOT NULL
    )`);
  }

  // --- Fashion Seminar ---
  add(e) {
    const dup = this.sql.exec(`SELECT 1 FROM "${SEMINAR}" WHERE "연락처" = ?`, e.phone).toArray();
    if (dup.length) return { ok: false, reason: 'duplicate' };
    this.sql.exec(
      `INSERT INTO "${SEMINAR}" ("이름", "연락처", "출생연도", "거주지", "개인정보 동의", "신청일시")
       VALUES (?, ?, ?, ?, ?, ?)`,
      e.name, e.phone, e.birthYear, e.region, e.consent, e.createdAt,
    );
    return { ok: true };
  }

  list() {
    return this.sql.exec(`SELECT * FROM "${SEMINAR}" ORDER BY "번호"`).toArray();
  }

  clear() {
    this.sql.exec(`DELETE FROM "${SEMINAR}"`);
    return { ok: true };
  }

  // --- Inner Styling ---
  // 같은 연락처로 다시 하면 예전 기록을 지우고 새 결과로 바꿉니다.
  innerAdd(e) {
    return this.ctx.storage.transactionSync(() => {
      const replaced = this.sql.exec(`SELECT 1 FROM "${INNER}" WHERE "연락처" = ?`, e.phone).toArray().length > 0;
      this.sql.exec(`DELETE FROM "${INNER}" WHERE "연락처" = ?`, e.phone);
      this.sql.exec(
        `INSERT INTO "${INNER}" (${INNER_INSERT.map((c) => `"${c}"`).join(', ')})
         VALUES (${INNER_INSERT.map(() => '?').join(', ')})`,
        e.name, e.phone, e.type, e.typeName, e.dates, ...e.scores, e.keywords, e.createdAt,
      );
      return { ok: true, replaced };
    });
  }

  // 최신 순으로 limit 줄. before 를 주면 그 번호보다 앞선(오래된) 기록부터.
  innerPage(before, limit) {
    const rows = before > 0
      ? this.sql.exec(`SELECT * FROM "${INNER}" WHERE "번호" < ? ORDER BY "번호" DESC LIMIT ?`, before, limit + 1).toArray()
      : this.sql.exec(`SELECT * FROM "${INNER}" ORDER BY "번호" DESC LIMIT ?`, limit + 1).toArray();
    return { rows: rows.slice(0, limit), more: rows.length > limit };
  }

  innerStats() {
    return this.sql.exec(`SELECT "유형" AS t, COUNT(*) AS n FROM "${INNER}" GROUP BY "유형"`).toArray();
  }

  innerAll() {
    return this.sql.exec(`SELECT * FROM "${INNER}" ORDER BY "번호"`).toArray();
  }

  innerClear() {
    this.sql.exec(`DELETE FROM "${INNER}"`);
    return { ok: true };
  }

  // --- 로그인 실패 기록 ---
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

// ---------- 관리자 페이지 목록 ----------
const AREAS = [
  {
    base: '/event-sheet',
    cookie: 'pebblous_sheet',
    key: 'event-sheet',
    title: 'Fashion Seminar',
    intro: '신청 현황은 관리자만 볼 수 있어요.',
    clear: (s) => s.clear(),
    async view(path, url, s) {
      if (path === '/event-sheet') return html(sheetPage(await s.list(), url.searchParams.has('deleted')));
      if (path === '/event-sheet/csv') return csv(SEMINAR_COLS, await s.list(), 'fashion-seminar.csv');
      return null;
    },
  },
  {
    base: '/eneagram-result',
    cookie: 'pebblous_inner',
    key: 'eneagram-result',
    title: 'Inner Styling',
    intro: '이너 스타일링 결과는 관리자만 볼 수 있어요.',
    clear: (s) => s.innerClear(),
    async view(path, url, s) {
      if (path === '/eneagram-result') return html(innerPage(await s.innerStats(), url.searchParams.has('deleted')));
      if (path === '/eneagram-result/rows') {
        const before = Number(url.searchParams.get('before'));
        const { rows, more } = await s.innerPage(Number.isInteger(before) && before > 0 ? before : 0, PAGE_SIZE);
        return privateJson({ ok: true, rows: rows.map(innerRowOut), next: more ? rows[rows.length - 1]['번호'] : null });
      }
      if (path === '/eneagram-result/csv') return csv(INNER_COLS, await s.innerAll(), 'inner-styling.csv', innerCell);
      return null;
    },
  },
];

// ---------- 라우팅 ----------
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (path === '/api/seminar') {
      if (request.method !== 'POST') return json({ ok: false, message: '잘못된 요청입니다.' }, 405);
      return applySeminar(request, env);
    }
    if (path === '/api/inner-styling') {
      if (request.method !== 'POST') return json({ ok: false, message: '잘못된 요청입니다.' }, 405);
      return applyInner(request, env);
    }
    if (path === '/event-sheet.csv') return redirect('/event-sheet/csv');
    for (const area of AREAS) {
      if (path === area.base || path.startsWith(`${area.base}/`)) return adminArea(request, env, url, path, area);
    }
    return env.ASSETS.fetch(request);
  },
};

// ---------- 세미나 신청 저장 ----------
async function applySeminar(request, env) {
  if (!sameOrigin(request)) return json({ ok: false, message: '잘못된 요청입니다.' }, 403);
  const body = await readJson(request);
  if (body instanceof Response) return body;
  if (body.website) return json({ ok: true }); // 스팸 봇용 숨은 칸

  const name = String(body.name ?? '').trim().replace(/\s+/g, ' ');
  const digits = String(body.phone ?? '').replace(/\D/g, '');
  const birthYear = Number(body.birthYear);
  const sido = String(body.sido ?? '').trim();
  const sigungu = String(body.sigungu ?? '').trim().replace(/\s+/g, ' ');

  if (!name || name.length > 30) return json({ ok: false, field: 'name', message: '이름을 확인해 주세요.' }, 400);
  if (!phoneOk(digits)) return json({ ok: false, field: 'phone', message: '연락처를 010-1234-5678 형식으로 입력해 주세요.' }, 400);
  if (!Number.isInteger(birthYear) || birthYear < 1930 || birthYear > SEMINAR_YEAR - 10) return json({ ok: false, field: 'birthYear', message: '출생연도를 선택해 주세요.' }, 400);
  if (!SIDO.includes(sido)) return json({ ok: false, field: 'sido', message: '거주지(시·도)를 선택해 주세요.' }, 400);
  if (!sigungu || sigungu.length > 20) return json({ ok: false, field: 'sigungu', message: '거주지(시·군·구)를 입력해 주세요.' }, 400);
  if (body.consent !== true) return json({ ok: false, field: 'consent', message: '개인정보 수집·이용에 동의해 주세요.' }, 400);

  const result = await store(env).add({
    name,
    phone: formatPhone(digits),
    birthYear,
    region: `${sido} ${sigungu}`,
    consent: '동의',
    createdAt: kstNow(),
  });
  if (!result.ok) return json({ ok: false, field: 'phone', message: '이미 이 연락처로 신청하셨어요.' }, 409);
  return json({ ok: true });
}

// ---------- 이너 스타일링 결과 저장 ----------
async function applyInner(request, env) {
  if (!sameOrigin(request)) return json({ ok: false, message: '잘못된 요청입니다.' }, 403);
  const body = await readJson(request);
  if (body instanceof Response) return body;

  const name = String(body.name ?? '').trim().replace(/\s+/g, ' ');
  const digits = String(body.phone ?? '').replace(/\D/g, '');
  const dates = Array.isArray(body.dates) ? [...new Set(body.dates.map((d) => String(d).trim()))] : [];
  const scores = TYPE_NOS.map((t) => Number(body.scores?.[t]));

  if (!name || name.length > 30) return json({ ok: false, field: 'name', message: '이름을 확인해 주세요.' }, 400);
  if (!phoneOk(digits)) return json({ ok: false, field: 'phone', message: '연락처를 010-1234-5678 형식으로 입력해 주세요.' }, 400);
  if (!dates.length || dates.length > MAX_DATES || !dates.every((d) => DATE_RE.test(d))) {
    return json({ ok: false, field: 'dates', message: '스타일링 가능 일정을 확인해 주세요.' }, 400);
  }
  if (!scores.every((n) => Number.isInteger(n) && n >= 9 && n <= 45)) {
    return json({ ok: false, field: 'scores', message: '설문 점수가 올바르지 않아요. 처음부터 다시 진행해 주세요.' }, 400);
  }

  // 가장 높은 점수의 유형 (같은 점수면 번호가 작은 쪽) — inner-styling.html 과 같은 규칙
  const type = scores.indexOf(Math.max(...scores)) + 1;
  await store(env).innerAdd({
    name,
    phone: formatPhone(digits),
    type,
    typeName: INNER_TYPES[type].name,
    dates: dates.join(' · '),
    scores,
    keywords: INNER_TYPES[type].keywords,
    createdAt: kstNow(),
  });
  return json({ ok: true });
}

async function readJson(request) {
  const text = await request.text().catch(() => '');
  if (text.length > 4096) return json({ ok: false, message: '요청이 너무 큽니다.' }, 413);
  try {
    const body = JSON.parse(text);
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch { /* 아래에서 처리 */ }
  return json({ ok: false, message: '잘못된 요청입니다.' }, 400);
}

const phoneOk = (digits) => /^01[016789]\d{7,8}$/.test(digits);
const formatPhone = (digits) => (digits.length === 11
  ? `${digits.slice(0, 3)}-${digits.slice(3, 7)}-${digits.slice(7)}`
  : `${digits.slice(0, 3)}-${digits.slice(3, 6)}-${digits.slice(6)}`);

// ---------- 관리자 페이지 (비밀번호 보호) ----------
async function adminArea(request, env, url, path, area) {
  const password = env.SHEET_PASSWORD;
  if (!password) return html(notConfiguredPage(area), 503);

  const { base } = area;
  const method = request.method;
  const isGet = method === 'GET' || method === 'HEAD';

  if (path === `${base}/login`) {
    if (method !== 'POST') return redirect(base);
    return login(request, env, password, area);
  }
  if (path === `${base}/logout`) {
    if (method !== 'POST' || !sameOrigin(request)) return redirect(base);
    return redirect(base, clearCookie(area));
  }

  if (!(await validSession(request, password, area))) {
    if (isGet && path === base) return html(loginPage(area), 401);
    if (path === `${base}/rows`) return privateJson({ ok: false, login: true }, 401);
    return redirect(base);
  }

  const s = store(env);
  if (path === `${base}/delete` && method === 'POST') {
    if (!sameOrigin(request)) return new Response('Forbidden', { status: 403 });
    const form = await request.formData().catch(() => null);
    if (String(form?.get('confirm') ?? '').trim() !== '삭제') return redirect(base);
    await area.clear(s);
    return redirect(`${base}?deleted=1`);
  }
  if (isGet) {
    const res = await area.view(path, url, s);
    if (res) return res;
  }
  return redirect(base);
}

async function login(request, env, password, area) {
  if (!sameOrigin(request)) return new Response('Forbidden', { status: 403 });
  const ip = request.headers.get('CF-Connecting-IP') || 'local';
  const s = store(env);
  if (!(await s.loginAllowed(ip))) {
    return html(loginPage(area, '비밀번호를 여러 번 틀려서 잠시 잠겼어요. 15분 뒤에 다시 시도해 주세요.'), 429);
  }
  const form = await request.formData().catch(() => null);
  const input = String(form?.get('password') ?? '');
  if (!input || input.length > 200 || !(await samePassword(input, password))) {
    await s.loginFailed(ip);
    return html(loginPage(area, '비밀번호가 맞지 않아요.'), 401);
  }
  await s.loginSucceeded(ip);
  return redirect(area.base, sessionCookie(area, await makeSession(password, area)));
}

// ---------- 로그인 세션 (서명된 쿠키) ----------
const enc = new TextEncoder();
const hmacKey = (password, area) => crypto.subtle.importKey(
  'raw', enc.encode(`${area.key}:${password}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'],
);
const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64url = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));

async function makeSession(password, area) {
  const exp = String(Date.now() + SESSION_SECONDS * 1000);
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(password, area), enc.encode(exp));
  return `${exp}.${b64url(sig)}`;
}

async function validSession(request, password, area) {
  const value = getCookie(request, area.cookie);
  if (!value) return false;
  const [exp, sig] = value.split('.');
  if (!exp || !sig || !(Number(exp) > Date.now())) return false;
  try {
    return await crypto.subtle.verify('HMAC', await hmacKey(password, area), fromB64url(sig), enc.encode(exp));
  } catch {
    return false;
  }
}

async function samePassword(a, b) {
  const [ha, hb] = await Promise.all([a, b].map((s) => crypto.subtle.digest('SHA-256', enc.encode(s))));
  return crypto.subtle.timingSafeEqual(ha, hb);
}

const sessionCookie = (area, v) => `${area.cookie}=${v}; Path=${area.base}; Max-Age=${SESSION_SECONDS}; HttpOnly; Secure; SameSite=Strict`;
const clearCookie = (area) => `${area.cookie}=; Path=${area.base}; Max-Age=0; HttpOnly; Secure; SameSite=Strict`;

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

function loginPage(area, error = '') {
  return shell(`${area.title} 로그인`, `
  <main class="gate">
    <div class="gate-card">
      <img src="/logo-wordmark.png" alt="pebblous" width="1335" height="298">
      <h1>${area.title}</h1>
      <p>${area.intro}<br>비밀번호를 입력해 주세요.</p>
      ${error ? `<p class="err" role="alert">${esc(error)}</p>` : ''}
      <form method="post" action="${area.base}/login">
        <input type="password" name="password" autocomplete="current-password" placeholder="비밀번호" aria-label="비밀번호" required autofocus>
        <button class="btn btn-ink" type="submit">들어가기</button>
      </form>
    </div>
  </main>`);
}

function notConfiguredPage(area) {
  return shell(area.title, `
  <main class="gate">
    <div class="gate-card">
      <img src="/logo-wordmark.png" alt="pebblous" width="1335" height="298">
      <h1>잠겨 있어요</h1>
      <p>관리자 비밀번호가 아직 설정되지 않아 이 페이지를 열 수 없어요.<br>
        (관리자: Cloudflare에서 SHEET_PASSWORD 비밀 값을 추가해 주세요)</p>
    </div>
  </main>`);
}

function bars(list, showZero = false) {
  const max = Math.max(1, ...list.map(([, n]) => n));
  return list.filter(([, n]) => showZero || n > 0).map(([k, n]) => `
      <li><span>${esc(k)}</span><i style="--w:${Math.round((n / max) * 100)}%"></i><b>${n}</b></li>`).join('')
    || '<li class="none">아직 데이터가 없어요</li>';
}

function purgeSection(base, title, text) {
  return `
      <section class="purge" aria-labelledby="purgeTitle">
        <div>
          <h2 id="purgeTitle">${title}</h2>
          <p>${text}</p>
        </div>
        <form method="post" action="${base}/delete">
          <input name="confirm" placeholder="확인을 위해 &quot;삭제&quot; 입력" aria-label="확인을 위해 삭제 라고 입력" pattern="삭제" required autocomplete="off">
          <button class="btn btn-danger" type="submit">전체 삭제</button>
        </form>
      </section>`;
}

function sheetPage(rows, deleted) {
  const ages = count(rows, (r) => ageGroup(r['출생연도']), ['10대', '20대', '30대', '40대', '50대 이상']);
  const regions = count(rows, (r) => String(r['거주지']).split(' ')[0], SIDO);

  const body = rows.length
    ? rows.map((r) => `<tr>${SEMINAR_COLS.map((c) => `<td>${esc(r[c])}</td>`).join('')}</tr>`).join('')
    : `<tr><td colspan="${SEMINAR_COLS.length}" class="empty">아직 신청이 없어요.</td></tr>`;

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
          <thead><tr>${SEMINAR_COLS.map((c) => `<th scope="col">${c}</th>`).join('')}</tr></thead>
          <tbody>${body}</tbody>
        </table>
      </section>
      ${purgeSection('/event-sheet', '강연 후 데이터 파기',
        `신청 때 안내한 대로 강연이 끝나면 모든 신청 정보를 삭제해 주세요. 삭제하면 되돌릴 수 없어요.<br>
            통계가 필요하면 먼저 CSV로 내려받아 두세요. 연령대는 ${SEMINAR_YEAR}년 기준 나이로 계산했어요.`)}
    </div>
  </main>`, ADMIN_CSS);
}

function innerPage(stats, deleted) {
  const counts = new Map(stats.map((r) => [Number(r.t), Number(r.n)]));
  const total = [...counts.values()].reduce((a, b) => a + b, 0);
  const types = TYPE_NOS.map((t) => [`${t}형 ${shortName(t)}`, counts.get(t) || 0]);
  const lead = ['번호', '이름', '연락처', '결과 유형', '스타일링 가능 일정'];
  const tail = ['스타일 키워드', '신청일시'];

  return shell('Inner Styling · 결과', `
  <main class="sheet">
    <div class="wrap">
      <div class="sheet-head">
        <div>
          <p class="eyebrow dot">Eneagram Result</p>
          <h1>Inner Styling</h1>
          <p>이너 스타일링 설문 결과 · 81문항 · 9가지 유형</p>
        </div>
        <div class="btns">
          <a class="btn btn-line" href="/eneagram-result">새로고침</a>
          <a class="btn btn-ink" href="/eneagram-result/csv">CSV 내려받기</a>
          <form method="post" action="/eneagram-result/logout"><button class="btn btn-line" type="submit">로그아웃</button></form>
        </div>
      </div>

      ${deleted ? '<p class="flash" role="status">모든 기록을 삭제했어요.</p>' : ''}

      <section class="stats inner-stats" aria-label="집계">
        <div class="stat"><h2>Total</h2><p class="total">${total}<small>명</small></p></div>
        <div class="stat"><h2>결과 유형</h2><ul>${bars(types, true)}</ul></div>
      </section>

      <section class="table-wrap inner-wrap" aria-label="Inner Styling 결과 표">
        <h2 class="table-title">Inner Styling <span>기록 ${total}건 · 최신 순 · 표 안에서 내리면 ${PAGE_SIZE}건씩 더 불러와요</span></h2>
        <!-- 기록 부분만 따로 스크롤돼요 (머리줄은 위에 고정) -->
        <div class="table-scroll" id="tableBox" tabindex="0" aria-label="기록 목록, 스크롤해서 더 보기">
          <table class="inner">
            <thead>
              <tr>${lead.map((c) => `<th scope="col" rowspan="2">${c}</th>`).join('')}<th scope="colgroup" colspan="9" class="grp">유형별 점수</th>${tail.map((c) => `<th scope="col" rowspan="2">${c}</th>`).join('')}</tr>
              <tr class="sub">${SCORE_COLS.map((c) => `<th scope="col">${c}</th>`).join('')}</tr>
            </thead>
            <tbody id="rows"></tbody>
          </table>
          <div class="loader">
            <p id="loadStatus" role="status"></p>
            <button id="loadMore" class="btn btn-line" type="button" hidden>다시 시도</button>
          </div>
          <div id="sentinel" aria-hidden="true"></div>
        </div>
      </section>
      ${purgeSection('/eneagram-result', '데이터 파기',
        `스타일링 세션이 끝나면 모든 기록을 삭제해 주세요. 삭제하면 되돌릴 수 없어요.<br>
            필요하면 먼저 CSV로 내려받아 두세요.`)}
    </div>
  </main>
  <script>
  (() => {
    const tbody = document.getElementById('rows');
    const statusEl = document.getElementById('loadStatus');
    const retry = document.getElementById('loadMore');
    const sentinel = document.getElementById('sentinel');
    const box = document.getElementById('tableBox'); // 기록만 스크롤되는 상자
    // 두 번째 머리줄(1형~9형)이 첫 줄 바로 아래에 붙어 고정되도록 첫 줄 높이를 잽니다
    const fixHeader = () => box.style.setProperty('--h1', box.querySelector('th.grp').offsetHeight + 'px');
    fixHeader();
    addEventListener('resize', fixHeader);
    let next = 0;       // 0 = 처음부터, null = 끝까지 다 불러옴
    let loading = false;
    let failed = false;

    const cell = (text, cls) => {
      const td = document.createElement('td');
      td.textContent = text; // 글자로만 넣어서 입력값이 HTML로 해석되지 않게
      if (cls) td.className = cls;
      return td;
    };
    const rowOf = (r) => {
      const tr = document.createElement('tr');
      tr.append(cell(r.no), cell(r.name), cell(r.phone), cell(r.type + '형 · ' + r.typeName, 'type'), cell(r.dates, 'dates'));
      r.scores.forEach((s, i) => tr.append(cell(s, i + 1 === r.type ? 'score top' : 'score')));
      tr.append(cell(r.keywords), cell(r.createdAt));
      return tr;
    };
    const nearBottom = () => sentinel.getBoundingClientRect().top < box.getBoundingClientRect().bottom + 300;

    async function load() {
      if (loading || failed || next === null) return;
      loading = true;
      statusEl.textContent = '불러오는 중…';
      try {
        const res = await fetch('/eneagram-result/rows' + (next ? '?before=' + next : ''), { cache: 'no-store', headers: { Accept: 'application/json' } });
        if (res.status === 401) {
          next = null;
          statusEl.textContent = '로그인이 끝났어요. 새로고침해서 다시 로그인해 주세요.';
          return;
        }
        if (!res.ok) throw new Error(String(res.status));
        const data = await res.json();
        const frag = document.createDocumentFragment();
        data.rows.forEach((r) => frag.append(rowOf(r)));
        tbody.append(frag);
        next = data.next;
        if (!tbody.children.length) {
          const tr = document.createElement('tr');
          const td = cell('아직 기록이 없어요.', 'empty');
          td.colSpan = 16;
          tr.append(td);
          tbody.append(tr);
          statusEl.textContent = '';
        } else {
          statusEl.textContent = next === null ? '모든 기록을 불러왔어요 (' + tbody.children.length + '건).' : '';
        }
      } catch (e) {
        failed = true;
        statusEl.textContent = '불러오지 못했어요.';
        retry.hidden = false;
      } finally {
        loading = false;
      }
      if (!failed && next !== null && nearBottom()) load(); // 상자가 아직 안 찼으면 이어서
    }

    retry.addEventListener('click', () => { failed = false; retry.hidden = true; load(); });
    // 상자 안에서 바닥 300px 전에 닿으면 다음 50건
    new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) load();
    }, { root: box, rootMargin: '0px 0px 300px 0px' }).observe(sentinel);
    load();
  })();
  </script>`, ADMIN_CSS + INNER_CSS);
}

const ADMIN_CSS = `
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
    .table-title { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 10px; padding: 20px 24px 14px; font-size: 1.05rem; font-weight: 700; letter-spacing: -.02em; }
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
`;

const INNER_CSS = `
    .stats.inner-stats { grid-template-columns: 220px 1fr; }
    .inner-stats ul { grid-template-columns: repeat(auto-fill, minmax(270px, 1fr)); column-gap: 32px; }
    .inner-stats li { grid-template-columns: 150px 1fr 28px; }
    /* 기록 부분만 스크롤되는 상자 — 머리줄 두 줄은 위에 고정 */
    .table-wrap.inner-wrap { overflow: hidden; }
    .table-scroll { max-height: min(70vh, 720px); overflow: auto; }
    .table-scroll:focus-visible { outline: 2px solid var(--pebble); outline-offset: -2px; }
    table.inner { min-width: 1320px; border-collapse: separate; border-spacing: 0; }
    table.inner thead th { position: sticky; top: 0; z-index: 2; box-shadow: inset 0 -1px 0 var(--line); }
    table.inner th.grp { text-align: center; border-left: 1px solid var(--line); border-right: 1px solid var(--line); }
    table.inner tr.sub th { top: var(--h1, 38px); padding: 8px 4px; text-align: center; font-size: .74rem; }
    table.inner tr.sub th:first-child { padding-left: 4px; color: var(--sub); }
    table.inner td.type { font-weight: 600; }
    table.inner td.dates { white-space: normal; min-width: 170px; max-width: 260px; line-height: 1.6; }
    table.inner td.score { padding: 13px 4px; min-width: 42px; text-align: center; font-variant-numeric: tabular-nums; color: var(--sub); }
    table.inner td.score.top { color: var(--ink); font-weight: 700; background: var(--pebble-tint); }
    .loader { position: sticky; left: 0; display: grid; justify-items: center; gap: 10px; padding: 16px 0 20px; border-top: 1px solid var(--line); }
    .loader p { min-height: 1.4em; font-size: .84rem; color: var(--mute); }
    #sentinel { height: 1px; }
    @media (max-width: 860px) { .stats.inner-stats { grid-template-columns: 1fr; } }
`;

function csv(cols, rows, filename, valueOf = (r, c) => r[c]) {
  const cell = (v) => {
    let s = String(v ?? '');
    if (/^[=+\-@]/.test(s)) s = `'${s}`; // 엑셀 수식으로 해석되지 않도록
    return `"${s.replace(/"/g, '""')}"`;
  };
  const text = '﻿' + [cols.map(cell).join(','), ...rows.map((r) => cols.map((c) => cell(valueOf(r, c))).join(','))].join('\r\n');
  const headers = privateHeaders('text/csv; charset=utf-8');
  headers.set('Content-Disposition', `attachment; filename="${filename}"`);
  return new Response(text, { headers });
}

// ---------- helpers ----------
const innerCell = (r, c) => (c === '결과 유형' ? `${r['유형']}형 · ${r['결과 유형']}` : r[c]);

const innerRowOut = (r) => ({
  no: r['번호'],
  name: r['이름'],
  phone: r['연락처'],
  type: r['유형'],
  typeName: r['결과 유형'],
  dates: r['스타일링 가능 일정'],
  scores: SCORE_COLS.map((c) => r[c]),
  keywords: r['스타일 키워드'],
  createdAt: r['신청일시'],
});

// "정갈한 원칙의 조약돌" → "정갈한 원칙"
const shortName = (t) => INNER_TYPES[t].name.replace(/\s*조약돌$/, '').replace(/의$/, '');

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

function privateJson(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: privateHeaders('application/json; charset=utf-8') });
}
