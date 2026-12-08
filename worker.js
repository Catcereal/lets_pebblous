// ==========================================================
// lets_pebblous — Cloudflare Worker
//
// 웹페이지(Pebble 폴더)는 Cloudflare가 그대로 내보내고,
// 아래 주소만 이 코드가 처리합니다.
//
//   POST /api/seminar      패션 세미나 신청 저장
//   GET  /event-sheet      신청 현황 표 (Fashion Seminar)
//   GET  /event-sheet.csv  같은 표를 엑셀용 CSV 파일로 내려받기
//
// 신청 데이터는 Cloudflare Durable Object(SQLite)에
// "Fashion Seminar" 라는 이름의 표로 저장됩니다.
// ==========================================================
import { DurableObject } from 'cloudflare:workers';

const TABLE = 'Fashion Seminar';
const SEMINAR_YEAR = 2026; // 연령대 계산 기준 (강연 연도)

const SIDO = [
  '서울', '경기', '인천', '부산', '대구', '광주', '대전', '울산', '세종',
  '강원', '충북', '충남', '전북', '전남', '경북', '경남', '제주', '해외·기타',
];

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
    if (path === '/event-sheet' || path === '/event-sheet.csv') {
      if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method Not Allowed', { status: 405 });
      const rows = await store(env).list();
      return path.endsWith('.csv') ? csv(rows) : sheet(rows);
    }
    return env.ASSETS.fetch(request);
  },
};

// ---------- 신청 저장 ----------
async function apply(request, env) {
  const url = new URL(request.url);
  const origin = request.headers.get('Origin');
  if (origin && new URL(origin).host !== url.host) return json({ ok: false, message: '잘못된 요청입니다.' }, 403);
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

// ---------- /event-sheet : 신청 현황 표 ----------
function sheet(rows) {
  const cols = ['번호', '이름', '연락처', '출생연도', '거주지', '개인정보 동의', '신청일시'];
  const ages = count(rows, (r) => ageGroup(r['출생연도']), ['10대', '20대', '30대', '40대', '50대 이상']);
  const regions = count(rows, (r) => String(r['거주지']).split(' ')[0], SIDO);

  const bars = (list) => {
    const max = Math.max(1, ...list.map(([, n]) => n));
    return list.filter(([, n]) => n > 0).map(([k, n]) => `
      <li><span>${esc(k)}</span><i style="--w:${Math.round((n / max) * 100)}%"></i><b>${n}</b></li>`).join('')
      || '<li class="none">아직 데이터가 없어요</li>';
  };

  const body = rows.length
    ? rows.map((r) => `<tr>${cols.map((c) => `<td>${esc(r[c])}</td>`).join('')}</tr>`).join('')
    : `<tr><td colspan="${cols.length}" class="empty">아직 신청이 없어요.</td></tr>`;

  const html = `<!DOCTYPE html>
<html lang="ko">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="robots" content="noindex, nofollow">
  <title>Fashion Seminar · 신청 현황 | lets_pebblous</title>
  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="https://cdn.jsdelivr.net/gh/orioncactus/pretendard@v1.3.9/dist/web/static/pretendard.min.css">
  <link rel="stylesheet" href="/site.css">
  <style>
    .sheet { padding: 72px 0 0; }
    .sheet-head { display: flex; flex-wrap: wrap; align-items: flex-end; justify-content: space-between; gap: 20px; }
    .sheet-head h1 { margin-top: 16px; font-size: clamp(2rem, 4.4vw, 3rem); font-weight: 700; letter-spacing: -.04em; line-height: 1.2; }
    .sheet-head p { margin-top: 10px; color: var(--sub); }
    .sheet-head .btns { display: flex; gap: 10px; flex-wrap: wrap; }
    .btn { height: 46px; font-size: .9rem; }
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
    .note { margin: 18px 4px 80px; font-size: .82rem; color: var(--mute); line-height: 1.7; }
    @media (max-width: 860px) { .stats { grid-template-columns: 1fr; } }
  </style>
</head>
<body>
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
          <a class="btn btn-ink" href="/event-sheet.csv">CSV 내려받기</a>
        </div>
      </div>

      <section class="stats" aria-label="집계">
        <div class="stat"><h2>Total</h2><p class="total">${rows.length}<small>명</small></p></div>
        <div class="stat"><h2>연령대</h2><ul>${bars(ages)}</ul></div>
        <div class="stat"><h2>거주지 (시·도)</h2><ul>${bars(regions)}</ul></div>
      </section>

      <section class="table-wrap" aria-label="Fashion Seminar 신청자 표">
        <h2 class="table-title">Fashion Seminar <span>신청 ${rows.length}건 · 신청 순</span></h2>
        <table>
          <thead><tr>${cols.map((c) => `<th scope="col">${c}</th>`).join('')}</tr></thead>
          <tbody>${body}</tbody>
        </table>
      </section>

      <p class="note">이 페이지는 사이트 메뉴에 노출되지 않습니다. 연령대는 ${SEMINAR_YEAR}년 기준 나이로 계산했어요.<br>
        신청 시 안내한 대로, 수집한 개인정보는 통계 목적으로만 사용하고 강연이 끝나면 파기해 주세요.</p>
    </div>
  </main>
</body>
</html>`;
  return new Response(html, { headers: privateHeaders('text/html; charset=utf-8') });
}

function csv(rows) {
  const cols = ['번호', '이름', '연락처', '출생연도', '거주지', '개인정보 동의', '신청일시'];
  const cell = (v) => {
    let s = String(v ?? '');
    if (/^[=+\-@]/.test(s)) s = `'${s}`; // 엑셀 수식으로 해석되지 않도록
    return `"${s.replace(/"/g, '""')}"`;
  };
  const text = '﻿' + [cols.map(cell).join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\r\n');
  const headers = privateHeaders('text/csv; charset=utf-8');
  headers.set('Content-Disposition', `attachment; filename="fashion-seminar.csv"`);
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

function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function privateHeaders(type) {
  return new Headers({
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Robots-Tag': 'noindex, nofollow',
    'Referrer-Policy': 'no-referrer',
  });
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}
