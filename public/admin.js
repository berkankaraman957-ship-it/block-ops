// BLOCK OPS admin page: talks to /api/admin/* with the X-Admin-Token header. Everything shown is
// escaped (names and report texts come from players).
(() => {
  const $ = (id) => document.getElementById(id);
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const when = (iso) => { if (!iso) return ''; const d = new Date(iso); return d.toLocaleString('tr-TR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }); };
  const KEY = 'blockops.admin';
  let token = '';
  try { token = sessionStorage.getItem(KEY) || ''; } catch { token = ''; }

  async function api(path, body) {
    const res = await fetch(path, { method: body ? 'POST' : 'GET', headers: Object.assign({ 'X-Admin-Token': token }, body ? { 'Content-Type': 'application/json' } : {}), body: body ? JSON.stringify(body) : undefined });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { const e = new Error(data.err || ('HTTP ' + res.status)); e.status = res.status; throw e; }
    return data;
  }
  const table = (cols, rows) => rows.length
    ? `<table><tr>${cols.map((c) => `<th>${esc(c)}</th>`).join('')}</tr>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</table>`
    : '<div class="empty">Kayıt yok</div>';
  const banLink = (code) => code ? `<code>${esc(code)}</code> <button data-ban="${esc(code)}">banla</button>` : '<span class="mut">misafir</span>';

  function render(d) {
    $('ver').textContent = 'v' + d.version;
    $('upd').textContent = 'güncellendi ' + new Date().toLocaleTimeString('tr-TR');
    const humans = d.rooms.reduce((a, r) => a + r.humans, 0);
    $('now').innerHTML = [
      ['Çevrimiçi oyuncu', humans], ['Aktif oda', d.rooms.length], ['Şüpheli işaret', d.flags.length], ['Banlı hesap', d.bans.length],
      ['Medyan FPS', d.perf.median == null ? '—' : d.perf.median], ['FPS örneği (7 gün)', d.perf.n]
    ].map(([k, v]) => `<div class="stat"><b>${esc(v)}</b><span>${esc(k)}</span></div>`).join('') +
      (d.rooms.length ? `<div style="grid-column:1/-1">${table(['Oda', 'Mod', 'Harita', 'Faz', 'Skor', 'Oyuncular'], d.rooms.map((r) => [
        esc(r.id), esc(r.mode), esc(r.map), esc(r.phase), `${r.score.T}–${r.score.CT}`,
        r.players.map((p) => `${esc(p.name)} <span class="mut">${esc(p.team)} ${p.k}/${p.d}</span>${p.code ? ' <code>' + esc(p.code) + '</code>' : ''}`).join('<br>')]))}</div>` : '');
    $('flags').innerHTML = table(['Zaman', 'Oyuncu', 'Neden', 'Mod', 'Hesap'], d.flags.map((f) => [
      esc(when(f.at)), esc(f.name), `<span class="flag">${esc(f.why)}</span>`, esc(f.mode), banLink(f.code)]));
    $('reports').innerHTML = table(['Zaman', 'Bildirilen', 'Neden', 'Bildiren', 'Hesap'], d.reports.map((r) => [
      esc(when(r.created_at)), esc(r.target_name), r.reporter === 'sistem' ? `<span class="flag">${esc(r.reason)}</span>` : esc(r.reason),
      r.reporter === 'sistem' ? '<span class="mut">otomatik</span>' : esc(r.reporter.startsWith('misafir:') ? 'misafir' : r.reporter), banLink(r.target)]));
    $('bans').innerHTML = table(['Hesap', 'Sebep', 'Bitiş', ''], d.bans.map((b) => [
      `<code>${esc(b.code)}</code>`, esc(b.reason), b.until ? esc(when(b.until)) : 'süresiz', `<button data-unban="${esc(b.code)}">kaldır</button>`]));
    const g = (o) => table(['', 'Örnek', 'Medyan FPS', 'En kötü %10'], Object.entries(o).map(([k, v]) => [esc(k), v.n, v.median, v.p10]));
    $('perf').innerHTML = d.perf.n
      ? `<p class="mut">Tüm oyuncular: medyan ${d.perf.median} FPS, en kötü %10: ${d.perf.p10} FPS</p><h2>Cihaz</h2>${g(d.perf.byDevice)}<h2 style="margin-top:12px">Kalite</h2>${g(d.perf.byTier)}<h2 style="margin-top:12px">Harita</h2>${g(d.perf.byMap)}`
      : '<div class="empty">Henüz veri yok — oyuncular maçta birkaç dakika geçirince gelir (sunucu yeniden başlayınca sıfırlanır).</div>';
  }

  async function load() {
    try { render(await api('/api/admin/data')); }
    catch (e) {
      if (e.status === 401 || e.status === 404 || e.status === 429) { showLogin(e.message); return; }
      $('upd').textContent = 'hata: ' + e.message;
    }
  }
  function showLogin(msg) { $('app').hidden = true; $('login').hidden = false; $('loginErr').textContent = msg || ''; }
  function showApp() { $('login').hidden = true; $('app').hidden = false; load(); }

  $('go').addEventListener('click', () => { token = $('tok').value.trim(); try { sessionStorage.setItem(KEY, token); } catch { /* ignore */ } showApp(); });
  $('tok').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('go').click(); });
  $('logout').addEventListener('click', () => { token = ''; try { sessionStorage.removeItem(KEY); } catch { /* ignore */ } showLogin(''); });
  $('refresh').addEventListener('click', load);
  $('banBtn').addEventListener('click', async () => {
    $('banErr').textContent = '';
    const code = $('banCode').value.trim().toUpperCase();
    if (!code) { $('banErr').textContent = 'Oyuncu kodu gir'; return; }
    if (!confirm(`${code} banlansın mı? (${$('banDays').selectedOptions[0].text})`)) return;
    try { await api('/api/admin/ban', { code, reason: $('banReason').value.trim(), days: +$('banDays').value }); $('banCode').value = ''; $('banReason').value = ''; load(); }
    catch (e) { $('banErr').textContent = e.message; }
  });
  document.addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-ban]');
    if (b) { $('banCode').value = b.dataset.ban; $('banReason').focus(); $('banCode').scrollIntoView({ block: 'center' }); return; }
    const u = e.target.closest('button[data-unban]');
    if (u && confirm(u.dataset.unban + ' banı kaldırılsın mı?')) { try { await api('/api/admin/unban', { code: u.dataset.unban }); load(); } catch (err) { alert(err.message); } }
  });
  setInterval(() => { if (!$('app').hidden) load(); }, 30000);
  if (token) showApp(); else showLogin('');
})();
