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

function normalizeName(name) {
  return String(name || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function getTarifByKendaraan(kendaraan, settings) {
  if (kendaraan === 'Motor') return Number(settings.tarif_motor || 0);
  if (kendaraan === 'Mobil') return Number(settings.tarif_mobil || 0);
  return Number(settings.tarif_ikut || 0);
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

async function refreshPlottingStatus(db, plottingId) {
  const row = await db.prepare(`
    SELECT
      SUM(CASE WHEN status = 'belum' THEN 1 ELSE 0 END) AS belum_cnt
    FROM items
    WHERE plotting_id = ?
  `).bind(plottingId).first();

  const p = await db.prepare('SELECT status, petugas FROM plottings WHERE id = ?').bind(plottingId).first();
  if (!p) return;

  const belum = Number((row && row.belum_cnt) || 0);
  if (!p.petugas) {
    await db.prepare(`UPDATE plottings SET status = 'tersedia', waktu_selesai = '' WHERE id = ?`)
      .bind(plottingId).run();
  } else if (belum === 0) {
    await db.prepare(`UPDATE plottings SET status = 'selesai', waktu_selesai = CASE WHEN waktu_selesai = '' THEN ? ELSE waktu_selesai END WHERE id = ?`)
      .bind(nowWIB(), plottingId).run();
  } else {
    await db.prepare(`UPDATE plottings SET status = 'dalam_pengiriman', waktu_selesai = '' WHERE id = ?`)
      .bind(plottingId).run();
  }
}

export async function onRequest(context) {
  const { request, env } = context;
  const db = env.DB;
  if (!db) {
    return json({ error: 'Binding database D1 (DB) belum dipasang di Cloudflare Pages.' }, 500);
  }

  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/?/, '');
  const method = request.method.toUpperCase();

  try {
    // GET /api/state
    if (method === 'GET' && path === 'state') {
      const settings = await loadSettings(db);
      const { results: plottings } = await db.prepare(
        'SELECT * FROM plottings ORDER BY id ASC'
      ).all();
      const { results: items } = await db.prepare(
        'SELECT * FROM items ORDER BY plotting_id ASC, urutan ASC, id ASC'
      ).all();

      return json({
        settings: {
          tarif_motor: Number(settings.tarif_motor || 0),
          tarif_mobil: Number(settings.tarif_mobil || 0),
          tarif_ikut: Number(settings.tarif_ikut || 0)
        },
        plottings: plottings || [],
        items: items || [],
        server_time: nowWIB()
      });
    }

    if (method !== 'POST') {
      return json({ error: 'Endpoint tidak ditemukan.' }, 404);
    }

    const body = await request.json().catch(() => ({}));

    // POST /api/claim
    if (path === 'claim') {
      const plottingId = Number(body.plotting_id);
      const nama = String(body.nama || '').trim().replace(/\s+/g, ' ');
      const kendaraan = String(body.kendaraan || '').trim();
      const allowedVehicles = ['Motor', 'Mobil', 'Ikut / Bonceng'];

      if (!plottingId || !nama || !allowedVehicles.includes(kendaraan)) {
        return json({ error: 'Nama, kendaraan, dan plotting wajib diisi.' }, 400);
      }

      const key = normalizeName(nama);
      const activePlot = await db.prepare(`
        SELECT p.id, p.nama_rute,
          (SELECT COUNT(*) FROM items i WHERE i.plotting_id = p.id AND i.status = 'belum') AS sisa
        FROM plottings p
        WHERE p.petugas_key = ? AND p.status = 'dalam_pengiriman'
        LIMIT 1
      `).bind(key).first();

      if (activePlot) {
        return json({
          error: `Kamu masih punya rute aktif: ${activePlot.nama_rute} (sisa ${activePlot.sisa} titik belum dikunjungi). Selesaikan dulu sebelum ambil rute lain.`,
          active_plotting_id: activePlot.id
        }, 409);
      }

      const countItem = await db.prepare(
        'SELECT COUNT(*) AS cnt FROM items WHERE plotting_id = ?'
      ).bind(plottingId).first();
      if (!countItem || Number(countItem.cnt) === 0) {
        return json({ error: 'Plotting ini belum memiliki tujuan.' }, 400);
      }

      const settings = await loadSettings(db);
      const tarif = getTarifByKendaraan(kendaraan, settings);

      // Atomic conditional update anti-tabrakan 2 orang di detik yang sama
      const res = await db.prepare(`
        UPDATE plottings
        SET status = 'dalam_pengiriman',
            petugas = ?,
            petugas_key = ?,
            kendaraan = ?,
            tarif_snapshot = ?,
            waktu_ambil = ?,
            waktu_selesai = ''
        WHERE id = ? AND status = 'tersedia'
      `).bind(nama, key, kendaraan, tarif, nowWIB(), plottingId).run();

      if (!res.meta || res.meta.changes === 0) {
        return json({ error: 'Rute ini baru saja diambil petugas lain atau sudah selesai.' }, 409);
      }

      return json({ ok: true, plotting_id: plottingId });
    }

    // POST /api/update-item (terkirim / tunda -> langsung terkunci)
    if (path === 'update-item') {
      const itemId = Number(body.item_id);
      const status = String(body.status || '').trim();
      const catatan = String(body.catatan || '').trim();
      const petugas = String(body.petugas || '').trim();

      if (!itemId || !['terkirim', 'tunda'].includes(status)) {
        return json({ error: 'Data status tidak valid.' }, 400);
      }

      const item = await db.prepare('SELECT * FROM items WHERE id = ?').bind(itemId).first();
      if (!item) return json({ error: 'Tujuan tidak ditemukan.' }, 404);

      if (Number(item.locked) === 1) {
        return json({ error: 'Status titik ini sudah dikunci. Hubungi Koordinator jika perlu koreksi.' }, 409);
      }

      const plot = await db.prepare('SELECT * FROM plottings WHERE id = ?').bind(item.plotting_id).first();
      if (!plot || plot.status !== 'dalam_pengiriman') {
        return json({ error: 'Ambil rute ini terlebih dahulu sebelum mengisi status.' }, 409);
      }

      if (petugas && normalizeName(petugas) !== plot.petugas_key) {
        return json({ error: `Rute ini sedang dikerjakan oleh ${plot.petugas}.` }, 403);
      }

      const ts = nowWIB();
      const res = await db.prepare(`
        UPDATE items
        SET status = ?, locked = 1, catatan = ?, waktu_update = ?
        WHERE id = ? AND locked = 0
      `).bind(status, catatan, ts, itemId).run();

      if (!res.meta || res.meta.changes === 0) {
        return json({ error: 'Titik ini baru saja diisi dan dikunci.' }, 409);
      }

      await refreshPlottingStatus(db, item.plotting_id);
      return json({ ok: true, waktu_update: ts });
    }

    // Semua endpoint /api/admin/* wajib PIN Koordinator
    if (path.startsWith('admin/')) {
      if (!checkPin(body.pin, env)) {
        return json({ error: 'PIN Koordinator salah.' }, 401);
      }
    }

    // POST /api/admin/verify-pin
    if (path === 'admin/verify-pin') {
      return json({ ok: true });
    }

    // POST /api/admin/create-plotting
    if (path === 'admin/create-plotting') {
      const namaRute = String(body.nama_rute || '').trim();
      const area = String(body.area || '').trim();
      if (!namaRute) return json({ error: 'Nama plotting wajib diisi.' }, 400);

      const res = await db.prepare(`
        INSERT INTO plottings (nama_rute, area, is_retry, status, created_at)
        VALUES (?, ?, 0, 'tersedia', ?)
      `).bind(namaRute, area, nowWIB()).run();

      return json({ ok: true, id: res.meta.last_row_id });
    }

    // POST /api/admin/add-item
    if (path === 'admin/add-item') {
      const plottingId = Number(body.plotting_id);
      const jenis = body.jenis === 'Lembaga' ? 'Lembaga' : 'Rumah';
      const nama = String(body.nama || '').trim();
      const area = String(body.area || '').trim();
      const noWa = String(body.no_wa || '').trim();
      const jumlah = Math.max(1, Number(body.jumlah || 1));
      const urutan = Number(body.urutan || 0);

      if (!plottingId || !nama) {
        return json({ error: 'Plotting dan nama tujuan wajib diisi.' }, 400);
      }

      const maxRow = await db.prepare(
        'SELECT COALESCE(MAX(urutan), 0) AS mx FROM items WHERE plotting_id = ?'
      ).bind(plottingId).first();
      const nextUrutan = urutan > 0 ? urutan : Number((maxRow && maxRow.mx) || 0) + 1;

      const res = await db.prepare(`
        INSERT INTO items (plotting_id, is_latest, urutan, jenis, nama, area, no_wa, jumlah, status, locked)
        VALUES (?, 1, ?, ?, ?, ?, ?, ?, 'belum', 0)
      `).bind(plottingId, nextUrutan, jenis, nama, area, noWa, jumlah).run();

      const newId = res.meta.last_row_id;
      await db.prepare('UPDATE items SET ref_root_id = ? WHERE id = ?').bind(newId, newId).run();
      await refreshPlottingStatus(db, plottingId);
      return json({ ok: true, id: newId });
    }

    // POST /api/admin/create-retry (buat Plotting Ulang dari titik Tunda terbaru)
    if (path === 'admin/create-retry') {
      const itemIds = Array.isArray(body.item_ids)
        ? body.item_ids.map(Number).filter(Boolean)
        : [];
      const namaRute = String(body.nama_rute || '').trim() || `Plotting Ulang (${nowWIB().slice(0, 10)})`;

      if (itemIds.length === 0) {
        return json({ error: 'Pilih minimal 1 titik Tunda untuk diulang.' }, 400);
      }

      const placeholders = itemIds.map(() => '?').join(',');
      const { results: sourceItems } = await db.prepare(`
        SELECT * FROM items
        WHERE id IN (${placeholders}) AND is_latest = 1 AND status = 'tunda'
        ORDER BY urutan ASC, id ASC
      `).bind(...itemIds).all();

      if (!sourceItems || sourceItems.length === 0) {
        return json({ error: 'Tidak ada titik Tunda valid yang dipilih.' }, 400);
      }

      const plotRes = await db.prepare(`
        INSERT INTO plottings (nama_rute, area, is_retry, status, created_at)
        VALUES (?, 'Ulang Titik Tunda', 1, 'tersedia', ?)
      `).bind(namaRute, nowWIB()).run();
      const newPlotId = plotRes.meta.last_row_id;

      let seq = 1;
      for (const s of sourceItems) {
        const rootId = s.ref_root_id || s.id;
        await db.prepare('UPDATE items SET is_latest = 0 WHERE id = ?').bind(s.id).run();
        await db.prepare(`
          INSERT INTO items (plotting_id, ref_root_id, is_latest, urutan, jenis, nama, area, no_wa, jumlah, status, locked)
          VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, 'belum', 0)
        `).bind(newPlotId, rootId, seq++, s.jenis, s.nama, s.area, s.no_wa, s.jumlah).run();
      }

      return json({ ok: true, plotting_id: newPlotId, count: sourceItems.length });
    }

    // POST /api/admin/unlock-item (koreksi darurat Koordinator)
    if (path === 'admin/unlock-item') {
      const itemId = Number(body.item_id);
      const item = await db.prepare('SELECT * FROM items WHERE id = ?').bind(itemId).first();
      if (!item) return json({ error: 'Titik tidak ditemukan.' }, 404);
      if (Number(item.is_latest) !== 1) {
        return json({ error: 'Titik ini sudah ada di Plotting Ulang yang lebih baru.' }, 409);
      }

      await db.prepare(`
        UPDATE items SET status = 'belum', locked = 0, catatan = '', waktu_update = ''
        WHERE id = ?
      `).bind(itemId).run();

      await refreshPlottingStatus(db, item.plotting_id);
      return json({ ok: true });
    }

    // POST /api/admin/release-plotting (lepas paksa rute darurat)
    if (path === 'admin/release-plotting') {
      const plottingId = Number(body.plotting_id);
      const plot = await db.prepare('SELECT * FROM plottings WHERE id = ?').bind(plottingId).first();
      if (!plot) return json({ error: 'Plotting tidak ditemukan.' }, 404);

      const doneRow = await db.prepare(
        `SELECT COUNT(*) AS cnt FROM items WHERE plotting_id = ? AND status != 'belum'`
      ).bind(plottingId).first();
      if (Number((doneRow && doneRow.cnt) || 0) > 0) {
        return json({ error: 'Rute yang sudah ada titik Terkirim/Tunda tidak bisa dilepas penuh.' }, 409);
      }

      await db.prepare(`
        UPDATE plottings
        SET status = 'tersedia', petugas = '', petugas_key = '', kendaraan = '', tarif_snapshot = 0, waktu_ambil = '', waktu_selesai = ''
        WHERE id = ?
      `).bind(plottingId).run();

      return json({ ok: true });
    }

    // POST /api/admin/settings
    if (path === 'admin/settings') {
      const motor = Math.max(0, Number(body.tarif_motor || 0));
      const mobil = Math.max(0, Number(body.tarif_mobil || 0));
      const ikut = Math.max(0, Number(body.tarif_ikut || 0));

      await db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('tarif_motor', ?)`).bind(String(motor)).run();
      await db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('tarif_mobil', ?)`).bind(String(mobil)).run();
      await db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('tarif_ikut', ?)`).bind(String(ikut)).run();

      return json({ ok: true });
    }

    return json({ error: 'Endpoint tidak ditemukan.' }, 404);
  } catch (err) {
    return json({ error: err && err.message ? err.message : 'Terjadi kesalahan server.' }, 500);
  }
}
