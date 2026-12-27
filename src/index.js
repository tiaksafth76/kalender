function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  });
}

function nowWIB() {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(new Date());
  const map = {};
  for (const p of parts) map[p.type] = p.value;
  return `${map.year}-${map.month}-${map.day} ${map.hour}:${map.minute} WIB`;
}

function getTarifByKendaraan(kendaraan, settings) {
  if (kendaraan === 'Motor') return Number(settings.tarif_motor || 0);
  if (kendaraan === 'Mobil') return Number(settings.tarif_mobil || 0);
  return Number(settings.tarif_ikut || 0);
}

function formatTeam(p) {
  return [p.petugas, p.petugas_2, p.petugas_3].filter(Boolean).join(', ');
}

async function loadSettings(db) {
  const { results } = await db.prepare('SELECT key, value FROM settings').all();
  const obj = { tarif_motor: '20000', tarif_mobil: '50000', tarif_ikut: '0' };
  for (const row of results || []) obj[row.key] = row.value;
  return obj;
}

function checkPin(provided, env) {
  const expected = String(env.ADMIN_PIN || '1234');
  return String(provided || '').trim() === expected;
}

async function syncPlotAfterItemChange(db, plottingId) {
  const row = await db.prepare(`
    SELECT COUNT(*) AS total_cnt,
           SUM(CASE WHEN status = 'terkirim' THEN 1 ELSE 0 END) AS ok_cnt
    FROM items WHERE plotting_id = ?
  `).bind(plottingId).first();

  const total = Number((row && row.total_cnt) || 0);
  const ok = Number((row && row.ok_cnt) || 0);
  if (total > 0 && ok === total) {
    await db.prepare(`
      UPDATE plottings
      SET status = 'selesai',
          device_token = '',
          waktu_selesai = CASE WHEN waktu_selesai = '' THEN ? ELSE waktu_selesai END
      WHERE id = ?
    `).bind(nowWIB(), plottingId).run();
    return 'selesai';
  }
  const p = await db.prepare('SELECT status FROM plottings WHERE id = ?').bind(plottingId).first();
  if (p && p.status === 'selesai') {
    await db.prepare(`UPDATE plottings SET status = 'belum_tuntas', device_token = '', waktu_selesai = '' WHERE id = ?`)
      .bind(plottingId).run();
    return 'belum_tuntas';
  }
  return p ? p.status : 'tersedia';
}

function parseDelimitedLine(line, delimiter) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') { cur += '"'; i++; }
      else inQuotes = !inQuotes;
    } else if (ch === delimiter && !inQuotes) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) {
      return env.ASSETS.fetch(request);
    }

    const db = env.DB;
    if (!db) {
      return json({ error: 'Binding database D1 (DB) belum dipasang di Cloudflare Workers.' }, 500);
    }

    const path = url.pathname.replace(/^\/api\/?/, '');
    const method = request.method.toUpperCase();

    try {
      if (method === 'GET' && path === 'state') {
        const reqToken = String(request.headers.get('X-Device-Token') || url.searchParams.get('device_token') || '').trim();
        const settings = await loadSettings(db);
        const { results: couriers } = await db.prepare('SELECT id, nama, COALESCE(allow_multi, 0) AS allow_multi FROM couriers ORDER BY nama ASC').all();
        const { results: rawPlottings } = await db.prepare('SELECT * FROM plottings ORDER BY id ASC').all();
        const { results: items } = await db.prepare('SELECT * FROM items ORDER BY plotting_id ASC, urutan ASC, id ASC').all();

        // Jangan pernah kirim device_token milik HP lain ke browser — cukup kirim flag is_mine
        const plottings = (rawPlottings || []).map(p => {
          const { device_token, ...safe } = p;
          const isMine = Boolean(reqToken && device_token && reqToken === device_token && p.status === 'dalam_pengiriman');
          return { ...safe, is_mine: isMine };
        });

        return json({
          settings: {
            tarif_motor: Number(settings.tarif_motor || 0),
            tarif_mobil: Number(settings.tarif_mobil || 0),
            tarif_ikut: Number(settings.tarif_ikut || 0)
          },
          couriers: couriers || [],
          plottings,
          items: items || [],
          server_time: nowWIB()
        });
      }

      if (method !== 'POST') return json({ error: 'Endpoint tidak ditemukan.' }, 404);
      const body = await request.json().catch(() => ({}));

      // POST /api/claim (kunci device_token + cek ACC Multi-Rute)
      if (path === 'claim') {
        const plottingId = Number(body.plotting_id);
        const p1 = String(body.petugas_1 || '').trim();
        const p2Raw = String(body.petugas_2 || '').trim();
        const p3Raw = String(body.petugas_3 || '').trim();
        const p2 = p2Raw && p2Raw !== p1 ? p2Raw : '';
        const p3 = p3Raw && p3Raw !== p1 && p3Raw !== p2 ? p3Raw : '';
        const kendaraan = String(body.kendaraan || '').trim();
        const deviceToken = String(body.device_token || '').trim();
        const allowedVehicles = ['Motor', 'Mobil', 'Ikut / Bonceng'];

        if (!plottingId || !p1 || !allowedVehicles.includes(kendaraan) || !deviceToken) {
          return json({ error: 'Pilih minimal Pengantar 1, kendaraan, dan plotting.' }, 400);
        }

        const countItem = await db.prepare('SELECT COUNT(*) AS cnt FROM items WHERE plotting_id = ?').bind(plottingId).first();
        if (!countItem || Number(countItem.cnt) === 0) {
          return json({ error: 'Plotting ini belum memiliki tujuan.' }, 400);
        }

        // Cek apakah ada pengantar yang masih aktif di rute lain tanpa ACC Koordinator
        const selectedNames = [p1, p2, p3].filter(Boolean);
        const { results: activePlots } = await db.prepare(`
          SELECT id, nama_rute, petugas, petugas_2, petugas_3
          FROM plottings
          WHERE status = 'dalam_pengiriman'
        `).all();

        for (const nama of selectedNames) {
          const namaLow = nama.toLowerCase();
          const busyPlot = (activePlots || []).find(ap => {
            const members = [ap.petugas, ap.petugas_2, ap.petugas_3].filter(Boolean).map(m => m.toLowerCase());
            return members.includes(namaLow);
          });

          if (busyPlot) {
            const cRow = await db.prepare('SELECT COALESCE(allow_multi, 0) AS allow_multi FROM couriers WHERE LOWER(nama) = LOWER(?)').bind(nama).first();
            const hasAcc = Number((cRow && cRow.allow_multi) || 0) === 1;
            if (!hasAcc) {
              return json({
                error: `${nama} masih membawa ${busyPlot.nama_rute}. Untuk ambil lebih dari 1 plotting harus ACC Koordinator terlebih dahulu.`
              }, 409);
            }
          }
        }

        const settings = await loadSettings(db);
        const tarif = getTarifByKendaraan(kendaraan, settings);

        const res = await db.prepare(`
          UPDATE plottings
          SET status = 'dalam_pengiriman',
              petugas = ?,
              petugas_2 = ?,
              petugas_3 = ?,
              kendaraan = ?,
              tarif_snapshot = ?,
              device_token = ?,
              waktu_ambil = ?,
              waktu_selesai = ''
          WHERE id = ? AND status IN ('tersedia', 'belum_tuntas')
        `).bind(p1, p2, p3, kendaraan, tarif, deviceToken, nowWIB(), plottingId).run();

        if (!res.meta || res.meta.changes === 0) {
          return json({ error: 'Plotting ini sedang Dalam Pengiriman atau sudah Selesai.' }, 409);
        }

        return json({ ok: true, plotting_id: plottingId });
      }

      // POST /api/update-item (wajib HP pemilik rute)
      if (path === 'update-item') {
        const itemId = Number(body.item_id);
        const status = String(body.status || '').trim();
        const catatan = String(body.catatan || '').trim();
        const deviceToken = String(body.device_token || '').trim();

        if (!itemId || !['terkirim', 'tunda'].includes(status)) {
          return json({ error: 'Data status tidak valid.' }, 400);
        }

        const item = await db.prepare('SELECT * FROM items WHERE id = ?').bind(itemId).first();
        if (!item) return json({ error: 'Tujuan tidak ditemukan.' }, 404);
        if (Number(item.locked) === 1 || item.status === 'terkirim') {
          return json({ error: 'Titik ini sudah terkirim dan terkunci.' }, 409);
        }

        const plot = await db.prepare('SELECT * FROM plottings WHERE id = ?').bind(item.plotting_id).first();
        if (!plot || plot.status !== 'dalam_pengiriman') {
          return json({ error: 'Rute ini belum dimulai. Ambil rute dulu di tab Masuk.' }, 409);
        }

        if (!deviceToken || plot.device_token !== deviceToken) {
          return json({ error: `Akses ditolak. Rute ini sedang dikerjakan oleh ${formatTeam(plot)} dari HP lain.` }, 403);
        }

        const lockedFlag = status === 'terkirim' ? 1 : 0;
        const ts = nowWIB();
        await db.prepare(`
          UPDATE items
          SET status = ?, locked = ?, catatan = ?, petugas_nama = ?, kendaraan_nama = ?, waktu_update = ?
          WHERE id = ? AND locked = 0
        `).bind(status, lockedFlag, catatan, formatTeam(plot), plot.kendaraan, ts, itemId).run();

        return json({ ok: true, waktu_update: ts });
      }

      // POST /api/finish-route (wajib HP pemilik rute)
      if (path === 'finish-route') {
        const plottingId = Number(body.plotting_id);
        const deviceToken = String(body.device_token || '').trim();
        if (!plottingId) return json({ error: 'Plotting tidak valid.' }, 400);

        const plot = await db.prepare('SELECT * FROM plottings WHERE id = ?').bind(plottingId).first();
        if (!plot) return json({ error: 'Plotting tidak ditemukan.' }, 404);
        if (plot.status !== 'dalam_pengiriman') {
          return json({ error: 'Plotting ini tidak sedang dalam pengiriman.' }, 409);
        }

        if (!deviceToken || plot.device_token !== deviceToken) {
          return json({ error: `Hanya tim ${formatTeam(plot)} dari HP pengambil rute yang bisa mengakhiri pengiriman ini.` }, 403);
        }

        const row = await db.prepare(`
          SELECT COUNT(*) AS total_cnt,
                 SUM(CASE WHEN status = 'terkirim' THEN 1 ELSE 0 END) AS ok_cnt
          FROM items WHERE plotting_id = ?
        `).bind(plottingId).first();

        const total = Number((row && row.total_cnt) || 0);
        const ok = Number((row && row.ok_cnt) || 0);
        const team = formatTeam(plot);
        const nextStatus = total > 0 && ok === total ? 'selesai' : 'belum_tuntas';

        await db.prepare(`
          UPDATE plottings
          SET status = ?, device_token = '', waktu_selesai = ?
          WHERE id = ?
        `).bind(nextStatus, nowWIB(), plottingId).run();

        return json({ ok: true, status: nextStatus, team, ok_cnt: ok, total_cnt: total });
      }

      // Semua endpoint /api/admin/* wajib PIN
      if (path.startsWith('admin/')) {
        if (!checkPin(body.pin, env)) {
          return json({ error: 'PIN Koordinator salah.' }, 401);
        }
      }

      if (path === 'admin/verify-pin') return json({ ok: true });

      if (path === 'admin/import-couriers') {
        const raw = String(body.text || '').trim();
        if (!raw) return json({ error: 'Daftar nama masih kosong.' }, 400);
        const lines = raw.split(/\r?\n|,/).map(s => s.trim().replace(/\s+/g, ' ')).filter(Boolean);
        let added = 0;
        for (const nama of lines) {
          const exists = await db.prepare('SELECT id FROM couriers WHERE LOWER(nama) = LOWER(?)').bind(nama).first();
          if (!exists) {
            await db.prepare('INSERT INTO couriers (nama, allow_multi, created_at) VALUES (?, 0, ?)').bind(nama, nowWIB()).run();
            added++;
          }
        }
        return json({ ok: true, added });
      }

      if (path === 'admin/toggle-multi') {
        const id = Number(body.id);
        const allow = Number(body.allow_multi) === 1 ? 1 : 0;
        await db.prepare('UPDATE couriers SET allow_multi = ? WHERE id = ?').bind(allow, id).run();
        return json({ ok: true, allow_multi: allow });
      }

      if (path === 'admin/delete-courier') {
        const id = Number(body.id);
        await db.prepare('DELETE FROM couriers WHERE id = ?').bind(id).run();
        return json({ ok: true });
      }

      if (path === 'admin/create-plotting') {
        const namaRute = String(body.nama_rute || '').trim();
        const area = String(body.area || '').trim();
        if (!namaRute) return json({ error: 'Nama plotting wajib diisi.' }, 400);
        const res = await db.prepare(`
          INSERT INTO plottings (nama_rute, area, status, device_token, created_at)
          VALUES (?, ?, 'tersedia', '', ?)
        `).bind(namaRute, area, nowWIB()).run();
        return json({ ok: true, id: res.meta.last_row_id });
      }

      if (path === 'admin/add-item') {
        const plottingId = Number(body.plotting_id);
        const jenis = body.jenis === 'Lembaga' ? 'Lembaga' : 'Rumah';
        const nama = String(body.nama || '').trim();
        const area = String(body.area || '').trim();
        const noWa = String(body.no_wa || '').trim();
        const jumlah = Math.max(1, Number(body.jumlah || 1));
        if (!plottingId || !nama) return json({ error: 'Plotting dan nama tujuan wajib diisi.' }, 400);

        const maxRow = await db.prepare('SELECT COALESCE(MAX(urutan), 0) AS mx FROM items WHERE plotting_id = ?').bind(plottingId).first();
        const nextUrutan = Number((maxRow && maxRow.mx) || 0) + 1;
        const res = await db.prepare(`
          INSERT INTO items (plotting_id, urutan, jenis, nama, area, no_wa, jumlah, status, locked)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'belum', 0)
        `).bind(plottingId, nextUrutan, jenis, nama, area, noWa, jumlah).run();
        await syncPlotAfterItemChange(db, plottingId);
        return json({ ok: true, id: res.meta.last_row_id });
      }

      if (path === 'admin/edit-item') {
        const id = Number(body.id);
        const jenis = body.jenis === 'Lembaga' ? 'Lembaga' : 'Rumah';
        const nama = String(body.nama || '').trim();
        const area = String(body.area || '').trim();
        const noWa = String(body.no_wa || '').trim();
        const jumlah = Math.max(1, Number(body.jumlah || 1));
        const urutan = Math.max(1, Number(body.urutan || 1));
        if (!id || !nama) return json({ error: 'Nama tujuan wajib diisi.' }, 400);
        await db.prepare(`
          UPDATE items SET urutan = ?, jenis = ?, nama = ?, area = ?, no_wa = ?, jumlah = ? WHERE id = ?
        `).bind(urutan, jenis, nama, area, noWa, jumlah, id).run();
        return json({ ok: true });
      }

      if (path === 'admin/delete-item') {
        const id = Number(body.id);
        const item = await db.prepare('SELECT plotting_id FROM items WHERE id = ?').bind(id).first();
        if (item) {
          await db.prepare('DELETE FROM items WHERE id = ?').bind(id).run();
          await syncPlotAfterItemChange(db, item.plotting_id);
        }
        return json({ ok: true });
      }

      if (path === 'admin/import-csv') {
        const raw = String(body.csv || '').trim();
        if (!raw) return json({ error: 'Data CSV / Sheets masih kosong.' }, 400);
        const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        const delimiter = lines[0].includes('\t') ? '\t' : (lines[0].includes(';') && !lines[0].includes(',') ? ';' : ',');

        const { results: existingPlots } = await db.prepare('SELECT id, nama_rute FROM plottings').all();
        const plotMap = {};
        for (const p of existingPlots || []) plotMap[p.nama_rute.toLowerCase()] = p.id;

        let imported = 0;
        let createdPlots = 0;
        for (let idx = 0; idx < lines.length; idx++) {
          const cols = parseDelimitedLine(lines[idx], delimiter);
          if (cols.length < 3) continue;
          const col0 = (cols[0] || '').toLowerCase();
          if (idx === 0 && (col0 === 'plotting' || col0 === 'rute' || col0 === 'nama plotting')) continue;

          const namaPlot = String(cols[0] || '').trim();
          const jenis = String(cols[1] || '').trim().toLowerCase().startsWith('lemb') ? 'Lembaga' : 'Rumah';
          const namaTujuan = String(cols[2] || '').trim();
          const area = String(cols[3] || '').trim();
          const noWa = String(cols[4] || '').trim();
          const jumlah = Math.max(1, Number(String(cols[5] || '1').replace(/[^0-9]/g, '')) || 1);
          if (!namaPlot || !namaTujuan) continue;

          let plotId = plotMap[namaPlot.toLowerCase()];
          if (!plotId) {
            const pRes = await db.prepare(`
              INSERT INTO plottings (nama_rute, area, status, device_token, created_at)
              VALUES (?, ?, 'tersedia', '', ?)
            `).bind(namaPlot, area, nowWIB()).run();
            plotId = pRes.meta.last_row_id;
            plotMap[namaPlot.toLowerCase()] = plotId;
            createdPlots++;
          }

          const maxRow = await db.prepare('SELECT COALESCE(MAX(urutan), 0) AS mx FROM items WHERE plotting_id = ?').bind(plotId).first();
          const nextUrutan = Number((maxRow && maxRow.mx) || 0) + 1;
          await db.prepare(`
            INSERT INTO items (plotting_id, urutan, jenis, nama, area, no_wa, jumlah, status, locked)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'belum', 0)
          `).bind(plotId, nextUrutan, jenis, namaTujuan, area, noWa, jumlah).run();
          await syncPlotAfterItemChange(db, plotId);
          imported++;
        }
        return json({ ok: true, imported, created_plots: createdPlots });
      }

      if (path === 'admin/unlock-item') {
        const itemId = Number(body.item_id);
        const item = await db.prepare('SELECT * FROM items WHERE id = ?').bind(itemId).first();
        if (!item) return json({ error: 'Titik tidak ditemukan.' }, 404);
        await db.prepare(`
          UPDATE items SET status = 'belum', locked = 0, catatan = '', petugas_nama = '', kendaraan_nama = '', waktu_update = ''
          WHERE id = ?
        `).bind(itemId).run();
        await syncPlotAfterItemChange(db, item.plotting_id);
        return json({ ok: true });
      }

      if (path === 'admin/force-release') {
        const plottingId = Number(body.plotting_id);
        await db.prepare(`
          UPDATE plottings
          SET status = 'belum_tuntas', device_token = '', waktu_selesai = ?
          WHERE id = ? AND status = 'dalam_pengiriman'
        `).bind(nowWIB(), plottingId).run();
        return json({ ok: true });
      }

      if (path === 'admin/settings') {
        await db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('tarif_motor', ?)`).bind(String(Math.max(0, Number(body.tarif_motor || 0)))).run();
        await db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('tarif_mobil', ?)`).bind(String(Math.max(0, Number(body.tarif_mobil || 0)))).run();
        await db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('tarif_ikut', ?)`).bind(String(Math.max(0, Number(body.tarif_ikut || 0)))).run();
        return json({ ok: true });
      }

      return json({ error: 'Endpoint tidak ditemukan.' }, 404);
    } catch (err) {
      return json({ error: err && err.message ? err.message : 'Terjadi kesalahan server.' }, 500);
    }
  }
};
