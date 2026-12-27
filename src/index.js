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
      COUNT(*) AS total_cnt,
      SUM(CASE WHEN status = 'terkirim' THEN 1 ELSE 0 END) AS ok_cnt
    FROM items
    WHERE plotting_id = ?
  `).bind(plottingId).first();

  const total = Number((row && row.total_cnt) || 0);
  const ok = Number((row && row.ok_cnt) || 0);
  const p = await db.prepare('SELECT petugas FROM plottings WHERE id = ?').bind(plottingId).first();
  if (!p) return 'tersedia';

  let nextStatus = 'tersedia';
  if (total > 0 && ok === total) {
    nextStatus = 'selesai';
    await db.prepare(`
      UPDATE plottings
      SET status = 'selesai',
          waktu_selesai = CASE WHEN waktu_selesai = '' THEN ? ELSE waktu_selesai END
      WHERE id = ?
    `).bind(nowWIB(), plottingId).run();
  } else if (p.petugas) {
    nextStatus = 'dalam_pengiriman';
    await db.prepare(`
      UPDATE plottings
      SET status = 'dalam_pengiriman', waktu_selesai = ''
      WHERE id = ?
    `).bind(plottingId).run();
  } else {
    nextStatus = 'tersedia';
    await db.prepare(`
      UPDATE plottings
      SET status = 'tersedia', waktu_selesai = ''
      WHERE id = ?
    `).bind(plottingId).run();
  }
  return nextStatus;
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
        const settings = await loadSettings(db);
        const { results: couriers } = await db.prepare('SELECT id, nama FROM couriers ORDER BY nama ASC').all();
        const { results: plottings } = await db.prepare('SELECT * FROM plottings ORDER BY id ASC').all();
        const { results: items } = await db.prepare('SELECT * FROM items ORDER BY plotting_id ASC, urutan ASC, id ASC').all();

        return json({
          settings: {
            tarif_motor: Number(settings.tarif_motor || 0),
            tarif_mobil: Number(settings.tarif_mobil || 0),
            tarif_ikut: Number(settings.tarif_ikut || 0)
          },
          couriers: couriers || [],
          plottings: plottings || [],
          items: items || [],
          server_time: nowWIB()
        });
      }

      if (method !== 'POST') {
        return json({ error: 'Endpoint tidak ditemukan.' }, 404);
      }

      const body = await request.json().catch(() => ({}));

      // Tambah nama pengantar baru dari halaman Masuk
      if (path === 'add-courier') {
        const nama = String(body.nama || '').trim().replace(/\s+/g, ' ');
        if (!nama) return json({ error: 'Nama pengantar tidak boleh kosong.' }, 400);

        const existing = await db.prepare('SELECT id, nama FROM couriers WHERE LOWER(nama) = LOWER(?)').bind(nama).first();
        if (existing) return json({ ok: true, courier: existing, existed: true });

        const res = await db.prepare('INSERT INTO couriers (nama, created_at) VALUES (?, ?)').bind(nama, nowWIB()).run();
        return json({ ok: true, courier: { id: res.meta.last_row_id, nama } });
      }

      // Ambil atau lanjutkan plotting (selama belum 100% terkirim, bisa diambil/dituntaskan orang lain)
      if (path === 'claim') {
        const plottingId = Number(body.plotting_id);
        const nama = String(body.nama || '').trim().replace(/\s+/g, ' ');
        const kendaraan = String(body.kendaraan || '').trim();
        const allowedVehicles = ['Motor', 'Mobil', 'Ikut / Bonceng'];

        if (!plottingId || !nama || !allowedVehicles.includes(kendaraan)) {
          return json({ error: 'Nama, kendaraan, dan plotting wajib dipilih.' }, 400);
        }

        const plot = await db.prepare('SELECT * FROM plottings WHERE id = ?').bind(plottingId).first();
        if (!plot) return json({ error: 'Plotting tidak ditemukan.' }, 404);
        if (plot.status === 'selesai') {
          return json({ error: 'Plotting ini sudah selesai 100% terkirim dan terkunci.' }, 409);
        }

        const countItem = await db.prepare('SELECT COUNT(*) AS cnt FROM items WHERE plotting_id = ?').bind(plottingId).first();
        if (!countItem || Number(countItem.cnt) === 0) {
          return json({ error: 'Plotting ini belum memiliki tujuan.' }, 400);
        }

        const settings = await loadSettings(db);
        const tarif = getTarifByKendaraan(kendaraan, settings);

        await db.prepare(`
          UPDATE plottings
          SET status = 'dalam_pengiriman',
              petugas = ?,
              kendaraan = ?,
              tarif_snapshot = ?,
              waktu_ambil = ?,
              waktu_selesai = ''
          WHERE id = ? AND status != 'selesai'
        `).bind(nama, kendaraan, tarif, nowWIB(), plottingId).run();

        return json({ ok: true, plotting_id: plottingId });
      }

      // Update status titik: hanya 'terkirim' yang dikunci; 'tunda' tetap terbuka
      if (path === 'update-item') {
        const itemId = Number(body.item_id);
        const status = String(body.status || '').trim();
        const catatan = String(body.catatan || '').trim();
        const petugas = String(body.petugas || '').trim();
        const kendaraan = String(body.kendaraan || '').trim();

        if (!itemId || !['terkirim', 'tunda'].includes(status)) {
          return json({ error: 'Data status tidak valid.' }, 400);
        }
        if (!petugas) {
          return json({ error: 'Pilih nama pengantar terlebih dahulu di tab Masuk.' }, 400);
        }

        const item = await db.prepare('SELECT * FROM items WHERE id = ?').bind(itemId).first();
        if (!item) return json({ error: 'Tujuan tidak ditemukan.' }, 404);
        if (Number(item.locked) === 1 || item.status === 'terkirim') {
          return json({ error: 'Titik ini sudah terkirim dan terkunci.' }, 409);
        }

        const lockedFlag = status === 'terkirim' ? 1 : 0;
        const ts = nowWIB();
        await db.prepare(`
          UPDATE items
          SET status = ?, locked = ?, catatan = ?, petugas_nama = ?, kendaraan_nama = ?, waktu_update = ?
          WHERE id = ? AND locked = 0
        `).bind(status, lockedFlag, catatan, petugas, kendaraan, ts, itemId).run();

        // Pastikan nama/kendaraan terbaru tercatat di plotting yang sedang dikerjakan
        const settings = await loadSettings(db);
        const tarif = getTarifByKendaraan(kendaraan || 'Motor', settings);
        await db.prepare(`
          UPDATE plottings
          SET petugas = ?, kendaraan = ?, tarif_snapshot = ?
          WHERE id = ? AND status != 'selesai'
        `).bind(petugas, kendaraan || 'Motor', tarif, item.plotting_id).run();

        const plotStatus = await refreshPlottingStatus(db, item.plotting_id);
        return json({
          ok: true,
          waktu_update: ts,
          plot_status: plotStatus,
          plotting_id: item.plotting_id
        });
      }

      if (path.startsWith('admin/')) {
        if (!checkPin(body.pin, env)) {
          return json({ error: 'PIN Koordinator salah.' }, 401);
        }
      }

      if (path === 'admin/verify-pin') return json({ ok: true });

      if (path === 'admin/create-plotting') {
        const namaRute = String(body.nama_rute || '').trim();
        const area = String(body.area || '').trim();
        if (!namaRute) return json({ error: 'Nama plotting wajib diisi.' }, 400);

        const res = await db.prepare(`
          INSERT INTO plottings (nama_rute, area, status, created_at)
          VALUES (?, ?, 'tersedia', ?)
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

        if (!plottingId || !nama) {
          return json({ error: 'Plotting dan nama tujuan wajib diisi.' }, 400);
        }

        const maxRow = await db.prepare('SELECT COALESCE(MAX(urutan), 0) AS mx FROM items WHERE plotting_id = ?').bind(plottingId).first();
        const nextUrutan = Number((maxRow && maxRow.mx) || 0) + 1;

        const res = await db.prepare(`
          INSERT INTO items (plotting_id, urutan, jenis, nama, area, no_wa, jumlah, status, locked)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'belum', 0)
        `).bind(plottingId, nextUrutan, jenis, nama, area, noWa, jumlah).run();

        await refreshPlottingStatus(db, plottingId);
        return json({ ok: true, id: res.meta.last_row_id });
      }

      // Import massal CSV / Paste Excel / Google Sheets
      // Format kolom: Plotting, Jenis, Nama Tujuan, Area, No WA, Jumlah
      if (path === 'admin/import-csv') {
        const raw = String(body.csv || '').trim();
        if (!raw) return json({ error: 'Data CSV / Sheets masih kosong.' }, 400);

        const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        if (!lines.length) return json({ error: 'Tidak ada baris data.' }, 400);

        const delimiter = lines[0].includes('\t') ? '\t' : (lines[0].includes(';') && !lines[0].includes(',') ? ';' : ',');
        const { results: existingPlots } = await db.prepare('SELECT id, nama_rute FROM plottings').all();
        const plotMap = {};
        for (const p of existingPlots || []) plotMap[p.nama_rute.toLowerCase()] = p.id;

        let imported = 0;
        let createdPlots = 0;

        for (let idx = 0; idx < lines.length; idx++) {
          const cols = parseDelimitedLine(lines[idx], delimiter);
          if (cols.length < 3) continue;

          const col0Lower = (cols[0] || '').toLowerCase();
          if (idx === 0 && (col0Lower === 'plotting' || col0Lower === 'rute' || col0Lower === 'nama plotting')) {
            continue;
          }

          const namaPlot = String(cols[0] || '').trim();
          const jenisRaw = String(cols[1] || '').trim().toLowerCase();
          const jenis = jenisRaw.startsWith('lemb') ? 'Lembaga' : 'Rumah';
          const namaTujuan = String(cols[2] || '').trim();
          const area = String(cols[3] || '').trim();
          const noWa = String(cols[4] || '').trim();
          const jumlah = Math.max(1, Number(String(cols[5] || '1').replace(/[^0-9]/g, '')) || 1);

          if (!namaPlot || !namaTujuan) continue;

          let plotId = plotMap[namaPlot.toLowerCase()];
          if (!plotId) {
            const pRes = await db.prepare(`
              INSERT INTO plottings (nama_rute, area, status, created_at)
              VALUES (?, ?, 'tersedia', ?)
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

          await refreshPlottingStatus(db, plotId);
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

        await refreshPlottingStatus(db, item.plotting_id);
        return json({ ok: true });
      }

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
};
