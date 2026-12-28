function nowWIB() {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).formatToParts(new Date());
  const map = {};
  for (const p of parts) map[p.type] = p.value;
  return `${map.year}-${map.month}-${map.day} ${map.hour}:${map.minute}:${map.second} WIB`;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  });
}

function norm(s) {
  return String(s || '').trim().toLowerCase();
}

function isAdmin(req, env) {
  const pin = req.headers.get('X-Admin-Pin') || '';
  const expected = env.ADMIN_PIN || '1234';
  return pin === String(expected);
}

function getPlotMembers(plot) {
  return [plot.petugas, plot.petugas_2, plot.petugas_3]
    .map(norm)
    .filter(Boolean);
}

function isMemberOfPlot(plot, actorNames) {
  if (!Array.isArray(actorNames) || actorNames.length === 0) return false;
  const members = getPlotMembers(plot);
  if (members.length === 0) return false;
  return actorNames.map(norm).filter(Boolean).some(a => members.includes(a));
}

function cleanActorArray(val) {
  if (!Array.isArray(val)) return [];
  const seen = new Set();
  const out = [];
  for (const x of val) {
    const t = String(x || '').trim();
    const k = norm(t);
    if (t && !seen.has(k)) {
      seen.add(k);
      out.push(t);
    }
  }
  return out.slice(0, 3);
}

function splitPjList(str) {
  return String(str || '')
    .split(/[,;&/]+/)
    .map(s => s.trim())
    .filter(Boolean);
}

function parseCSVLine(line, delimiter) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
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

function detectDelimiter(text) {
  const first = (text.split(/\r?\n/).find(l => l.trim()) || '');
  const tabs = (first.match(/\t/g) || []).length;
  const semis = (first.match(/;/g) || []).length;
  const commas = (first.match(/,/g) || []).length;
  if (tabs >= semis && tabs >= commas && tabs > 0) return '\t';
  if (semis >= commas && semis > 0) return ';';
  return ',';
}

// Cari baris pool Sisa (Pre-Order / area mengandung 'sisa') yang masih berstatus 'belum'
async function findAvailableSisaPool(env) {
  return await env.DB.prepare(
    `SELECT id, plotting_id, jenis, nama, area, jumlah
     FROM items
     WHERE status = 'belum'
       AND (LOWER(TRIM(nama)) = 'pre-order' OR LOWER(area) LIKE '%sisa%')
     ORDER BY CASE WHEN LOWER(TRIM(nama)) = 'pre-order' THEN 0 ELSE 1 END, id ASC
     LIMIT 1`
  ).first();
}

// Potong stok dari Pre-Order secara atomik (hanya jika status='belum' dan stok cukup)
async function deductFromSisaPool(env, qty) {
  const pool = await findAvailableSisaPool(env);
  if (!pool) {
    return {
      ok: false,
      status: 409,
      error: 'Sisa Pre-Order berstatus Belum tidak ditemukan atau sudah habis (0). Matikan centang Ambil dari Sisa jika ini tambahan di luar 1.500.'
    };
  }

  const beforeQty = Number(pool.jumlah || 0);
  if (beforeQty < qty) {
    return {
      ok: false,
      status: 409,
      error: `Sisa Pre-Order tidak cukup (tersedia: ${beforeQty}, dibutuhkan: ${qty}). Matikan centang Ambil dari Sisa jika ini tambahan di luar 1.500.`
    };
  }

  let res;
  let afterQty = beforeQty - qty;
  if (afterQty === 0) {
    res = await env.DB.prepare(
      `DELETE FROM items WHERE id = ? AND status = 'belum' AND jumlah = ?`
    ).bind(pool.id, beforeQty).run();
  } else {
    res = await env.DB.prepare(
      `UPDATE items SET jumlah = jumlah - ? WHERE id = ? AND status = 'belum' AND jumlah >= ?`
    ).bind(qty, pool.id, qty).run();
  }

  if (!res?.meta || Number(res.meta.changes || 0) === 0) {
    return {
      ok: false,
      status: 409,
      error: 'Sisa Pre-Order baru saja berubah karena transaksi lain. Silakan segarkan halaman lalu coba lagi.'
    };
  }

  if (afterQty === 0) {
    await tryAutoFinishPlot(env, pool.plotting_id);
  }

  return {
    ok: true,
    pool_id: pool.id,
    pool_name: pool.nama,
    pool_plot_id: pool.plotting_id,
    sisa_before: beforeQty,
    sisa_after: afterQty
  };
}

// Kembalikan stok ke pool Pre-Order berstatus 'belum' (buat ulang baris jika sebelumnya habis ke 0)
async function restoreToSisaPool(env, qty) {
  const pool = await findAvailableSisaPool(env);
  if (pool) {
    await env.DB.prepare(
      `UPDATE items SET jumlah = jumlah + ? WHERE id = ?`
    ).bind(qty, pool.id).run();
    await env.DB.prepare(
      `UPDATE plottings SET status = 'belum_tuntas', waktu_selesai = '' WHERE id = ? AND status = 'selesai'`
    ).bind(pool.plotting_id).run();
    return {
      restored: true,
      restored_qty: qty,
      sisa_after: Number(pool.jumlah || 0) + qty,
      pool_name: pool.nama
    };
  }

  // Jika baris Pre-Order 'belum' sebelumnya sudah terhapus karena tepat 0
  const anyRef = await env.DB.prepare(
    `SELECT plotting_id, nama, area FROM items
     WHERE LOWER(TRIM(nama)) = 'pre-order' OR LOWER(area) LIKE '%sisa%'
     ORDER BY CASE WHEN LOWER(TRIM(nama)) = 'pre-order' THEN 0 ELSE 1 END, id DESC
     LIMIT 1`
  ).first();

  let targetPlotId = anyRef?.plotting_id || null;
  let targetNama = anyRef?.nama || 'Pre-Order';
  let targetArea = anyRef?.area || 'Promosi (SISA)';

  if (!targetPlotId) {
    const sianPlot = await env.DB.prepare(
      `SELECT id FROM plottings WHERE LOWER(TRIM(nama_rute)) = 'sian' LIMIT 1`
    ).first();
    const firstPlot = sianPlot || await env.DB.prepare(`SELECT id FROM plottings ORDER BY id ASC LIMIT 1`).first();
    targetPlotId = firstPlot?.id || null;
  }

  if (!targetPlotId) {
    return { restored: false, restored_qty: 0, sisa_after: 0 };
  }

  const maxRow = await env.DB.prepare(
    `SELECT COALESCE(MAX(urutan), 0) AS mx FROM items WHERE plotting_id = ?`
  ).bind(targetPlotId).first();

  await env.DB.prepare(
    `INSERT INTO items (plotting_id, urutan, jenis, nama, area, no_wa, jumlah, status, locked, catatan, dari_sisa)
     VALUES (?, ?, 'lembaga', ?, ?, '', ?, 'belum', 0, '', 0)`
  ).bind(targetPlotId, Number(maxRow?.mx || 0) + 1, targetNama, targetArea, qty).run();

  await env.DB.prepare(
    `UPDATE plottings SET status = 'belum_tuntas', waktu_selesai = '' WHERE id = ? AND status = 'selesai'`
  ).bind(targetPlotId).run();

  return {
    restored: true,
    restored_qty: qty,
    sisa_after: qty,
    pool_name: targetNama
  };
}

async function tryAutoFinishPlot(env, plottingId) {
  const itemStats = await env.DB.prepare(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN status != 'terkirim' THEN 1 ELSE 0 END) AS unfinished
     FROM items WHERE plotting_id = ?`
  ).bind(plottingId).first();

  const total = Number(itemStats?.total || 0);
  const unfinished = Number(itemStats?.unfinished || 0);

  if (total === 0) {
    return { auto_finished: false, waiting_acc_count: 0 };
  }

  const pendingRow = await env.DB.prepare(
    `SELECT COUNT(*) AS cnt FROM item_requests WHERE plotting_id = ? AND status = 'pending'`
  ).bind(plottingId).first();
  const pendingCount = Number(pendingRow?.cnt || 0);

  if (unfinished === 0 && pendingCount === 0) {
    const plot = await env.DB.prepare(
      `SELECT id, status, petugas, petugas_2, petugas_3 FROM plottings WHERE id = ?`
    ).bind(plottingId).first();

    if (plot && plot.status !== 'selesai') {
      const ts = nowWIB();
      await env.DB.prepare(
        `UPDATE plottings SET status = 'selesai', waktu_selesai = ?, device_token = '' WHERE id = ?`
      ).bind(ts, plottingId).run();
      return {
        auto_finished: true,
        waiting_acc_count: 0,
        waktu_selesai: ts,
        team: [plot.petugas, plot.petugas_2, plot.petugas_3].filter(Boolean)
      };
    }
  }

  if (unfinished === 0 && pendingCount > 0) {
    return { auto_finished: false, waiting_acc_count: pendingCount };
  }

  return { auto_finished: false, waiting_acc_count: pendingCount };
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;

    if (!path.startsWith('/api/')) {
      return env.ASSETS.fetch(req);
    }

    try {
      // GET /api/state
      if (req.method === 'GET' && path === '/api/state') {
        const deviceToken = (url.searchParams.get('device_token') || '').trim();
        const actorsRaw = url.searchParams.get('actors') || '';
        const actors = actorsRaw.split(',').map(s => s.trim()).filter(Boolean);
        const adminOk = isAdmin(req, env);

        const settingsRows = await env.DB.prepare(`SELECT key, value FROM settings`).all();
        const settings = { tarif_motor: '20000', tarif_mobil: '50000', tarif_ikut: '0' };
        for (const r of (settingsRows.results || [])) settings[r.key] = r.value;

        const couriersRes = await env.DB.prepare(
          `SELECT id, nama, allow_multi, created_at FROM couriers ORDER BY nama COLLATE NOCASE ASC`
        ).all();

        const plotsRes = await env.DB.prepare(
          `SELECT id, nama_rute, area, pj_rekomendasi, status, petugas, petugas_2, petugas_3, kendaraan,
                  tarif_snapshot, waktu_ambil, waktu_selesai, device_token, created_at
           FROM plottings ORDER BY id ASC`
        ).all();

        const itemsRes = await env.DB.prepare(
          `SELECT id, plotting_id, urutan, jenis, nama, area, no_wa, jumlah,
                  status, locked, catatan, petugas_nama, kendaraan_nama, waktu_update,
                  COALESCE(dari_sisa, 0) AS dari_sisa
           FROM items ORDER BY plotting_id ASC, urutan ASC, id ASC`
        ).all();

        const reqsRes = await env.DB.prepare(
          adminOk
            ? `SELECT * FROM item_requests ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, id DESC`
            : `SELECT id, plotting_id, jenis, nama, area, no_wa, jumlah, catatan, requested_by, status, admin_note, created_at, resolved_at
               FROM item_requests WHERE status IN ('pending', 'rejected') ORDER BY id DESC`
        ).all();

        const pendingMap = {};
        for (const r of (reqsRes.results || [])) {
          if (r.status === 'pending') {
            pendingMap[r.plotting_id] = (pendingMap[r.plotting_id] || 0) + 1;
          }
        }

        const plottings = (plotsRes.results || []).map(p => {
          const isMine = (
            p.status === 'dalam_pengiriman' &&
            Boolean(deviceToken) &&
            Boolean(p.device_token) &&
            p.device_token === deviceToken &&
            isMemberOfPlot(p, actors)
          );
          const { device_token, ...safe } = p;
          return {
            ...safe,
            pj_rekomendasi: safe.pj_rekomendasi || '',
            is_mine: isMine,
            pending_requests: pendingMap[p.id] || 0
          };
        });

        return json({
          ok: true,
          settings,
          couriers: couriersRes.results || [],
          plottings,
          items: itemsRes.results || [],
          item_requests: reqsRes.results || []
        });
      }

      // POST /api/claim-route
      if (req.method === 'POST' && path === '/api/claim-route') {
        const body = await req.json();
        const plotId = Number(body.plotting_id);
        const deviceToken = String(body.device_token || '').trim();
        const actors = cleanActorArray(body.actor_names);
        const kendaraan = String(body.kendaraan || 'Motor').trim();

        if (!plotId || !deviceToken || actors.length === 0) {
          return json({ ok: false, error: 'Nama pengantar, kendaraan, dan plotingan wajib dipilih.' }, 400);
        }

        const plot = await env.DB.prepare(`SELECT * FROM plottings WHERE id = ?`).bind(plotId).first();
        if (!plot) return json({ ok: false, error: 'Plotingan tidak ditemukan.' }, 404);
        if (plot.status === 'selesai') {
          return json({ ok: false, error: 'Plotingan ini sudah selesai.' }, 400);
        }
        if (plot.status === 'dalam_pengiriman') {
          const isSameOwner = plot.device_token === deviceToken && isMemberOfPlot(plot, actors);
          if (isSameOwner) {
            return json({ ok: true, plotting_id: plotId, resumed: true });
          }
          return json({ ok: false, error: 'Plotingan ini sedang diantar tim lain.' }, 409);
        }

        const activePlotsRes = await env.DB.prepare(
          `SELECT id, nama_rute, petugas, petugas_2, petugas_3 FROM plottings WHERE status = 'dalam_pengiriman'`
        ).all();
        const activePlots = activePlotsRes.results || [];

        const couriersRes = await env.DB.prepare(`SELECT nama, allow_multi FROM couriers`).all();
        const allowMultiMap = {};
        for (const c of (couriersRes.results || [])) {
          allowMultiMap[norm(c.nama)] = Number(c.allow_multi) === 1;
        }

        for (const name of actors) {
          const k = norm(name);
          const alreadyActive = activePlots.find(ap => getPlotMembers(ap).includes(k));
          if (alreadyActive && !allowMultiMap[k]) {
            return json({
              ok: false,
              error: `${name} masih aktif mengantar "${alreadyActive.nama_rute}". Minta ACC Multi-Rute ke Koordinator jika harus ambil lebih dari 1 plotingan.`
            }, 403);
          }
        }

        const sRows = await env.DB.prepare(`SELECT key, value FROM settings`).all();
        const sMap = {};
        for (const r of (sRows.results || [])) sMap[r.key] = Number(r.value || 0);
        let tarif = 0;
        const kn = norm(kendaraan);
        if (kn.includes('motor')) tarif = sMap.tarif_motor || 0;
        else if (kn.includes('mobil')) tarif = sMap.tarif_mobil || 0;
        else tarif = sMap.tarif_ikut || 0;

        const ts = nowWIB();
        await env.DB.prepare(
          `UPDATE plottings
           SET status = 'dalam_pengiriman',
               petugas = ?, petugas_2 = ?, petugas_3 = ?,
               kendaraan = ?, tarif_snapshot = ?,
               waktu_ambil = ?, waktu_selesai = '', device_token = ?
           WHERE id = ?`
        ).bind(
          actors[0] || '',
          actors[1] || '',
          actors[2] || '',
          kendaraan,
          tarif,
          ts,
          deviceToken,
          plotId
        ).run();

        return json({ ok: true, plotting_id: plotId, waktu_ambil: ts });
      }

      // POST /api/update-item (mendukung kirim sebagian qty untuk status 'terkirim')
      if (req.method === 'POST' && path === '/api/update-item') {
        const body = await req.json();
        const itemId = Number(body.id);
        const newStatus = String(body.status || '').trim().toLowerCase();
        const catatan = String(body.catatan || '').trim();
        const deviceToken = String(body.device_token || '').trim();
        const actors = cleanActorArray(body.actor_names);

        if (!itemId || !['belum', 'tunda', 'terkirim'].includes(newStatus)) {
          return json({ ok: false, error: 'Data pembaruan tujuan tidak valid.' }, 400);
        }

        const item = await env.DB.prepare(`SELECT * FROM items WHERE id = ?`).bind(itemId).first();
        if (!item) return json({ ok: false, error: 'Tujuan tidak ditemukan.' }, 404);

        const plot = await env.DB.prepare(`SELECT * FROM plottings WHERE id = ?`).bind(item.plotting_id).first();
        if (!plot || plot.status !== 'dalam_pengiriman') {
          return json({ ok: false, error: 'Plotingan ini sedang tidak aktif.' }, 403);
        }
        if (!deviceToken || plot.device_token !== deviceToken || !isMemberOfPlot(plot, actors)) {
          return json({ ok: false, error: 'Akses ditolak: rute ini milik pengantar/perangkat lain.' }, 403);
        }
        if (Number(item.locked) === 1) {
          return json({ ok: false, error: 'Tujuan ini sudah Terkirim dan terkunci. Hubungi Koordinator jika salah pencet.' }, 409);
        }

        const ts = nowWIB();
        const teamLabel = [plot.petugas, plot.petugas_2, plot.petugas_3].filter(Boolean).join(', ');
        const currentQty = Math.max(1, Number(item.jumlah || 1));

        // Kirim sebagian oleh pengantar (misal 30 dari 837 Santri)
        if (newStatus === 'terkirim' && body.qty !== undefined && body.qty !== null && String(body.qty).trim() !== '') {
          const reqQty = Math.floor(Number(body.qty));
          if (!Number.isFinite(reqQty) || reqQty < 1 || reqQty > currentQty) {
            return json({ ok: false, error: `Jumlah terkirim harus antara 1 sampai ${currentQty}.` }, 400);
          }

          if (reqQty < currentQty) {
            const remaining = currentQty - reqQty;
            await env.DB.prepare(`UPDATE items SET jumlah = ? WHERE id = ?`).bind(remaining, itemId).run();

            const maxRow = await env.DB.prepare(
              `SELECT COALESCE(MAX(urutan), 0) AS mx FROM items WHERE plotting_id = ?`
            ).bind(item.plotting_id).first();
            const splitName = catatan ? `${item.nama} — ${catatan}` : `${item.nama} (Sebagian)`;

            await env.DB.prepare(
              `INSERT INTO items (plotting_id, urutan, jenis, nama, area, no_wa, jumlah, status, locked, catatan, petugas_nama, kendaraan_nama, waktu_update, dari_sisa)
               VALUES (?, ?, ?, ?, ?, ?, ?, 'terkirim', 1, ?, ?, ?, ?, ?)`
            ).bind(
              item.plotting_id,
              Number(maxRow?.mx || 0) + 1,
              item.jenis || 'rumah',
              splitName,
              item.area || '',
              item.no_wa || '',
              reqQty,
              catatan,
              teamLabel,
              plot.kendaraan || '',
              ts,
              Number(item.dari_sisa || 0)
            ).run();

            return json({ ok: true, split: true, taken: reqQty, remaining, waktu_update: ts, auto_finished: false, waiting_acc_count: 0 });
          }
        }

        const locked = newStatus === 'terkirim' ? 1 : 0;
        await env.DB.prepare(
          `UPDATE items
           SET status = ?, locked = ?, catatan = ?, petugas_nama = ?, kendaraan_nama = ?, waktu_update = ?
           WHERE id = ?`
        ).bind(newStatus, locked, catatan, teamLabel, plot.kendaraan || '', ts, itemId).run();

        let autoInfo = { auto_finished: false, waiting_acc_count: 0 };
        if (newStatus === 'terkirim') {
          autoInfo = await tryAutoFinishPlot(env, item.plotting_id);
        }

        return json({ ok: true, split: false, waktu_update: ts, ...autoInfo });
      }

      // POST /api/finish-route
      if (req.method === 'POST' && path === '/api/finish-route') {
        const body = await req.json();
        const plotId = Number(body.plotting_id);
        const deviceToken = String(body.device_token || '').trim();
        const actors = cleanActorArray(body.actor_names);

        const plot = await env.DB.prepare(`SELECT * FROM plottings WHERE id = ?`).bind(plotId).first();
        if (!plot) return json({ ok: false, error: 'Plotingan tidak ditemukan.' }, 404);
        if (plot.status !== 'dalam_pengiriman') {
          return json({ ok: false, error: 'Plotingan ini tidak sedang dalam pengiriman.' }, 400);
        }
        if (!deviceToken || plot.device_token !== deviceToken || !isMemberOfPlot(plot, actors)) {
          return json({ ok: false, error: 'Akses ditolak: hanya tim pengambil rute yang bisa mengakhiri.' }, 403);
        }

        const stats = await env.DB.prepare(
          `SELECT COUNT(*) AS total,
                  SUM(CASE WHEN status = 'terkirim' THEN 1 ELSE 0 END) AS terkirim
           FROM items WHERE plotting_id = ?`
        ).bind(plotId).first();
        const pendingRow = await env.DB.prepare(
          `SELECT COUNT(*) AS cnt FROM item_requests WHERE plotting_id = ? AND status = 'pending'`
        ).bind(plotId).first();

        const total = Number(stats?.total || 0);
        const terkirim = Number(stats?.terkirim || 0);
        const pending = Number(pendingRow?.cnt || 0);

        const newStatus = (total > 0 && terkirim === total && pending === 0) ? 'selesai' : 'belum_tuntas';
        const ts = nowWIB();

        await env.DB.prepare(
          `UPDATE plottings SET status = ?, waktu_selesai = ?, device_token = '' WHERE id = ?`
        ).bind(newStatus, ts, plotId).run();

        return json({
          ok: true,
          status: newStatus,
          waktu_selesai: ts,
          team: [plot.petugas, plot.petugas_2, plot.petugas_3].filter(Boolean)
        });
      }

      // POST /api/request-item
      if (req.method === 'POST' && path === '/api/request-item') {
        const body = await req.json();
        const plotId = Number(body.plotting_id);
        const deviceToken = String(body.device_token || '').trim();
        const actors = cleanActorArray(body.actor_names);
        const jenis = norm(body.jenis) === 'lembaga' ? 'lembaga' : 'rumah';
        const nama = String(body.nama || '').trim();
        const area = String(body.area || '').trim();
        const no_wa = String(body.no_wa || '').trim();
        const jumlah = Math.max(1, Number(body.jumlah || 1));
        const catatan = String(body.catatan || '').trim();

        if (!plotId || !nama) {
          return json({ ok: false, error: 'Plotingan dan nama tujuan wajib diisi.' }, 400);
        }

        const plot = await env.DB.prepare(`SELECT * FROM plottings WHERE id = ?`).bind(plotId).first();
        if (!plot || plot.status !== 'dalam_pengiriman') {
          return json({ ok: false, error: 'Plotingan ini sedang tidak aktif.' }, 403);
        }
        if (!deviceToken || plot.device_token !== deviceToken || !isMemberOfPlot(plot, actors)) {
          return json({ ok: false, error: 'Akses ditolak: hanya pengantar aktif di rute ini yang dapat mengajukan tujuan.' }, 403);
        }

        const ts = nowWIB();
        const requestedBy = actors.join(', ');
        await env.DB.prepare(
          `INSERT INTO item_requests (plotting_id, jenis, nama, area, no_wa, jumlah, catatan, requested_by, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
        ).bind(plotId, jenis, nama, area, no_wa, jumlah, catatan, requestedBy, ts).run();

        return json({ ok: true, created_at: ts });
      }

      // POST /api/cancel-request
      if (req.method === 'POST' && path === '/api/cancel-request') {
        const body = await req.json();
        const reqId = Number(body.id);
        const deviceToken = String(body.device_token || '').trim();
        const actors = cleanActorArray(body.actor_names);

        const rRow = await env.DB.prepare(`SELECT * FROM item_requests WHERE id = ?`).bind(reqId).first();
        if (!rRow || rRow.status !== 'pending') {
          return json({ ok: false, error: 'Pengajuan tidak ditemukan atau sudah diproses.' }, 404);
        }

        const plot = await env.DB.prepare(`SELECT * FROM plottings WHERE id = ?`).bind(rRow.plotting_id).first();
        if (!plot || plot.device_token !== deviceToken || !isMemberOfPlot(plot, actors)) {
          return json({ ok: false, error: 'Akses ditolak.' }, 403);
        }

        await env.DB.prepare(`DELETE FROM item_requests WHERE id = ?`).bind(reqId).run();
        const autoInfo = await tryAutoFinishPlot(env, rRow.plotting_id);
        return json({ ok: true, ...autoInfo });
      }

      // ===== ADMIN / KOORDINATOR ROUTES =====
      if (path.startsWith('/api/admin/')) {
        if (!isAdmin(req, env)) {
          return json({ ok: false, error: 'PIN Koordinator salah atau kosong.' }, 401);
        }

        if (req.method === 'POST' && path === '/api/admin/verify') {
          return json({ ok: true });
        }

        if (req.method === 'POST' && path === '/api/admin/settings') {
          const b = await req.json();
          for (const key of ['tarif_motor', 'tarif_mobil', 'tarif_ikut']) {
            if (b[key] !== undefined) {
              await env.DB.prepare(
                `INSERT INTO settings (key, value) VALUES (?, ?)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value`
              ).bind(key, String(Math.max(0, Number(b[key] || 0)))).run();
            }
          }
          return json({ ok: true });
        }

        if (req.method === 'POST' && path === '/api/admin/import-couriers') {
          const b = await req.json();
          const raw = String(b.text || '');
          const names = raw.split(/[\r\n,;]+/).map(s => s.trim()).filter(Boolean);
          const ts = nowWIB();
          if (names.length === 0) return json({ ok: true, added: 0 });
          const stmts = names.map(nm =>
            env.DB.prepare(`INSERT OR IGNORE INTO couriers (nama, allow_multi, created_at) VALUES (?, 0, ?)`).bind(nm, ts)
          );
          const results = await env.DB.batch(stmts);
          const added = results.reduce((s, r) => s + (r.meta?.changes || 0), 0);
          return json({ ok: true, added });
        }

        if (req.method === 'POST' && path === '/api/admin/toggle-multi') {
          const b = await req.json();
          const id = Number(b.id);
          const allow = b.allow_multi ? 1 : 0;
          await env.DB.prepare(`UPDATE couriers SET allow_multi = ? WHERE id = ?`).bind(allow, id).run();
          return json({ ok: true });
        }

        // Hapus pengantar + otomatis cabut namanya dari pj_rekomendasi semua plotingan
        if (req.method === 'POST' && path === '/api/admin/delete-courier') {
          const b = await req.json();
          const id = Number(b.id);
          const cRow = await env.DB.prepare(`SELECT id, nama FROM couriers WHERE id = ?`).bind(id).first();
          await env.DB.prepare(`DELETE FROM couriers WHERE id = ?`).bind(id).run();

          if (cRow?.nama) {
            const target = norm(cRow.nama);
            const allPlots = (await env.DB.prepare(`SELECT id, pj_rekomendasi FROM plottings WHERE pj_rekomendasi != ''`).all()).results || [];
            const updStmts = [];
            for (const p of allPlots) {
              const list = splitPjList(p.pj_rekomendasi);
              const filtered = list.filter(nm => norm(nm) !== target);
              if (filtered.length !== list.length) {
                updStmts.push(
                  env.DB.prepare(`UPDATE plottings SET pj_rekomendasi = ? WHERE id = ?`).bind(filtered.join(', '), p.id)
                );
              }
            }
            if (updStmts.length > 0) await env.DB.batch(updStmts);
          }

          return json({ ok: true });
        }

        if (req.method === 'POST' && path === '/api/admin/create-plotting') {
          const b = await req.json();
          const nama = String(b.nama_rute || '').trim();
          const area = String(b.area || '').trim();
          const pj = String(b.pj_rekomendasi || '').trim();
          if (!nama) return json({ ok: false, error: 'Nama plotingan wajib diisi.' }, 400);
          await env.DB.prepare(
            `INSERT INTO plottings (nama_rute, area, pj_rekomendasi, status, created_at) VALUES (?, ?, ?, 'tersedia', ?)`
          ).bind(nama, area, pj, nowWIB()).run();
          return json({ ok: true });
        }

        if (req.method === 'POST' && path === '/api/admin/edit-plotting') {
          const b = await req.json();
          const id = Number(b.id);
          const nama = String(b.nama_rute || '').trim();
          const area = String(b.area || '').trim();
          const pj = String(b.pj_rekomendasi || '').trim();
          if (!id || !nama) return json({ ok: false, error: 'Nama plotingan wajib diisi.' }, 400);
          await env.DB.prepare(
            `UPDATE plottings SET nama_rute = ?, area = ?, pj_rekomendasi = ? WHERE id = ?`
          ).bind(nama, area, pj, id).run();
          return json({ ok: true });
        }

        if (req.method === 'POST' && path === '/api/admin/delete-plotting') {
          const b = await req.json();
          await env.DB.prepare(`DELETE FROM plottings WHERE id = ?`).bind(Number(b.id)).run();
          return json({ ok: true });
        }

        if (req.method === 'POST' && path === '/api/admin/reset-data') {
          const b = await req.json();
          if (String(b.confirm || '').trim() !== 'RESET') {
            return json({ ok: false, error: 'Konfirmasi RESET tidak sesuai.' }, 400);
          }
          await env.DB.batch([
            env.DB.prepare(`DELETE FROM item_requests`),
            env.DB.prepare(`DELETE FROM items`),
            env.DB.prepare(`DELETE FROM plottings`)
          ]);
          return json({ ok: true });
        }

        if (req.method === 'POST' && path === '/api/admin/force-release') {
          const b = await req.json();
          const id = Number(b.id);
          const stats = await env.DB.prepare(
            `SELECT COUNT(*) AS total, SUM(CASE WHEN status = 'terkirim' THEN 1 ELSE 0 END) AS terkirim
             FROM items WHERE plotting_id = ?`
          ).bind(id).first();
          const total = Number(stats?.total || 0);
          const terkirim = Number(stats?.terkirim || 0);
          const nextStatus = (total > 0 && terkirim === total) ? 'selesai' : (terkirim > 0 ? 'belum_tuntas' : 'tersedia');
          await env.DB.prepare(
            `UPDATE plottings SET status = ?, device_token = '', waktu_selesai = ? WHERE id = ?`
          ).bind(nextStatus, nowWIB(), id).run();
          return json({ ok: true, status: nextStatus });
        }

        // Tambah tujuan manual (opsional potong atomik dari sisa Pre-Order)
        if (req.method === 'POST' && path === '/api/admin/add-item') {
          const b = await req.json();
          const plotId = Number(b.plotting_id);
          const jenis = norm(b.jenis) === 'lembaga' ? 'lembaga' : 'rumah';
          const nama = String(b.nama || '').trim();
          const area = String(b.area || '').trim();
          const no_wa = String(b.no_wa || '').trim();
          const jumlah = Math.max(1, Math.floor(Number(b.jumlah || 1)));
          const catatan = String(b.catatan || '').trim();
          const potongSisa = Boolean(b.potong_sisa);
          if (!plotId || !nama) return json({ ok: false, error: 'Plotingan dan nama tujuan wajib diisi.' }, 400);

          let sisaInfo = null;
          if (potongSisa) {
            const ded = await deductFromSisaPool(env, jumlah);
            if (!ded.ok) return json({ ok: false, error: ded.error }, ded.status || 409);
            sisaInfo = ded;
          }

          const maxRow = await env.DB.prepare(`SELECT COALESCE(MAX(urutan), 0) AS mx FROM items WHERE plotting_id = ?`).bind(plotId).first();
          await env.DB.prepare(
            `INSERT INTO items (plotting_id, urutan, jenis, nama, area, no_wa, jumlah, status, locked, catatan, dari_sisa)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'belum', 0, ?, ?)`
          ).bind(plotId, Number(maxRow?.mx || 0) + 1, jenis, nama, area, no_wa, jumlah, catatan, potongSisa ? 1 : 0).run();

          await env.DB.prepare(
            `UPDATE plottings SET status = 'belum_tuntas', waktu_selesai = '' WHERE id = ? AND status = 'selesai'`
          ).bind(plotId).run();

          return json({
            ok: true,
            deducted: Boolean(sisaInfo),
            sisa_before: sisaInfo?.sisa_before ?? null,
            sisa_after: sisaInfo?.sisa_after ?? null,
            pool_name: sisaInfo?.pool_name ?? null
          });
        }

        if (req.method === 'POST' && path === '/api/admin/edit-item') {
          const b = await req.json();
          const id = Number(b.id);
          const jenis = norm(b.jenis) === 'lembaga' ? 'lembaga' : 'rumah';
          const nama = String(b.nama || '').trim();
          const area = String(b.area || '').trim();
          const no_wa = String(b.no_wa || '').trim();
          const jumlah = Math.max(1, Math.floor(Number(b.jumlah || 1)));
          const catatan = String(b.catatan || '').trim();
          if (!id || !nama) return json({ ok: false, error: 'Nama tujuan wajib diisi.' }, 400);

          const oldItem = await env.DB.prepare(`SELECT jumlah, dari_sisa FROM items WHERE id = ?`).bind(id).first();
          await env.DB.prepare(
            `UPDATE items SET jenis = ?, nama = ?, area = ?, no_wa = ?, jumlah = ?, catatan = ? WHERE id = ?`
          ).bind(jenis, nama, area, no_wa, jumlah, catatan, id).run();

          let sisaDiffNote = '';
          if (oldItem && Number(oldItem.jumlah) !== jumlah) {
            const diff = jumlah - Number(oldItem.jumlah);
            const sign = diff > 0 ? `+${diff}` : `${diff}`;
            sisaDiffNote = `Jumlah berubah ${sign} pcs — cek sisa Pre-Order jika total harus tetap 1.500.`;
          }

          return json({ ok: true, sisa_diff_note: sisaDiffNote });
        }

        // Hapus tujuan + opsional kembalikan ke sisa Pre-Order
        if (req.method === 'POST' && path === '/api/admin/delete-item') {
          const b = await req.json();
          const id = Number(b.id);
          const kembalikanSisa = Boolean(b.kembalikan_sisa);
          const item = await env.DB.prepare(`SELECT plotting_id, jumlah, status, dari_sisa FROM items WHERE id = ?`).bind(id).first();
          if (!item) return json({ ok: false, error: 'Tujuan tidak ditemukan.' }, 404);

          await env.DB.prepare(`DELETE FROM items WHERE id = ?`).bind(id).run();

          let restoreInfo = { restored: false, restored_qty: 0, sisa_after: null };
          if (kembalikanSisa && Number(item.jumlah || 0) > 0) {
            restoreInfo = await restoreToSisaPool(env, Math.floor(Number(item.jumlah)));
          }

          if (item?.plotting_id) {
            await tryAutoFinishPlot(env, item.plotting_id);
          }
          return json({ ok: true, ...restoreInfo });
        }

        if (req.method === 'POST' && path === '/api/admin/unlock-item') {
          const b = await req.json();
          const id = Number(b.id);
          const item = await env.DB.prepare(`SELECT plotting_id FROM items WHERE id = ?`).bind(id).first();
          await env.DB.prepare(
            `UPDATE items SET status = 'belum', locked = 0, waktu_update = ?, petugas_nama = '', kendaraan_nama = '' WHERE id = ?`
          ).bind(nowWIB(), id).run();
          if (item?.plotting_id) {
            await env.DB.prepare(
              `UPDATE plottings SET status = 'belum_tuntas', waktu_selesai = '' WHERE id = ? AND status = 'selesai'`
            ).bind(item.plotting_id).run();
          }
          return json({ ok: true });
        }

        if (req.method === 'POST' && path === '/api/admin/mark-picked-up') {
          const b = await req.json();
          const id = Number(b.id);
          const note = String(b.catatan || 'Diambil sendiri').trim();
          const item = await env.DB.prepare(`SELECT * FROM items WHERE id = ?`).bind(id).first();
          if (!item) return json({ ok: false, error: 'Tujuan tidak ditemukan.' }, 404);
          if (item.status === 'terkirim') {
            return json({ ok: false, error: 'Tujuan ini sudah berstatus Terkirim.' }, 409);
          }

          const currentQty = Math.max(1, Number(item.jumlah || 1));
          const reqQty = b.qty !== undefined && b.qty !== null && String(b.qty).trim() !== ''
            ? Math.floor(Number(b.qty))
            : currentQty;

          if (!Number.isFinite(reqQty) || reqQty < 1 || reqQty > currentQty) {
            return json({ ok: false, error: `Jumlah diambil harus antara 1 sampai ${currentQty}.` }, 400);
          }

          const ts = nowWIB();

          if (reqQty === currentQty) {
            await env.DB.prepare(
              `UPDATE items
               SET status = 'terkirim', locked = 1, catatan = ?, petugas_nama = 'Diambil Sendiri (Koor)', kendaraan_nama = '-', waktu_update = ?
               WHERE id = ?`
            ).bind(note, ts, id).run();

            const autoInfo = await tryAutoFinishPlot(env, item.plotting_id);
            return json({ ok: true, split: false, taken: reqQty, remaining: 0, waktu_update: ts, ...autoInfo });
          }

          const remaining = currentQty - reqQty;
          await env.DB.prepare(`UPDATE items SET jumlah = ? WHERE id = ?`).bind(remaining, id).run();

          const maxRow = await env.DB.prepare(
            `SELECT COALESCE(MAX(urutan), 0) AS mx FROM items WHERE plotting_id = ?`
          ).bind(item.plotting_id).first();
          const splitName = note ? `${item.nama} — ${note}` : `${item.nama} (Diambil)`;

          await env.DB.prepare(
            `INSERT INTO items (plotting_id, urutan, jenis, nama, area, no_wa, jumlah, status, locked, catatan, petugas_nama, kendaraan_nama, waktu_update, dari_sisa)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'terkirim', 1, ?, 'Diambil Sendiri (Koor)', '-', ?, ?)`
          ).bind(
            item.plotting_id,
            Number(maxRow?.mx || 0) + 1,
            item.jenis || 'rumah',
            splitName,
            item.area || '',
            item.no_wa || '',
            reqQty,
            note,
            ts,
            Number(item.dari_sisa || 0)
          ).run();

          return json({ ok: true, split: true, taken: reqQty, remaining, waktu_update: ts, auto_finished: false });
        }

        // ACC pengajuan pengantar (opsional potong atomik dari sisa Pre-Order)
        if (req.method === 'POST' && path === '/api/admin/approve-request') {
          const b = await req.json();
          const reqId = Number(b.id);
          const potongSisa = Boolean(b.potong_sisa);
          const rRow = await env.DB.prepare(`SELECT * FROM item_requests WHERE id = ?`).bind(reqId).first();
          if (!rRow || rRow.status !== 'pending') {
            return json({ ok: false, error: 'Pengajuan tidak ditemukan atau sudah diproses.' }, 404);
          }

          const jenis = norm(b.jenis || rRow.jenis) === 'lembaga' ? 'lembaga' : 'rumah';
          const nama = String(b.nama || rRow.nama).trim();
          const area = String(b.area ?? rRow.area).trim();
          const no_wa = String(b.no_wa ?? rRow.no_wa).trim();
          const jumlah = Math.max(1, Math.floor(Number(b.jumlah || rRow.jumlah || 1)));
          const catatan = String(b.catatan ?? rRow.catatan).trim();

          let sisaInfo = null;
          if (potongSisa) {
            const ded = await deductFromSisaPool(env, jumlah);
            if (!ded.ok) return json({ ok: false, error: ded.error }, ded.status || 409);
            sisaInfo = ded;
          }

          const maxRow = await env.DB.prepare(
            `SELECT COALESCE(MAX(urutan), 0) AS mx FROM items WHERE plotting_id = ?`
          ).bind(rRow.plotting_id).first();

          const ts = nowWIB();
          await env.DB.batch([
            env.DB.prepare(
              `INSERT INTO items (plotting_id, urutan, jenis, nama, area, no_wa, jumlah, status, locked, catatan, dari_sisa)
               VALUES (?, ?, ?, ?, ?, ?, ?, 'belum', 0, ?, ?)`
            ).bind(rRow.plotting_id, Number(maxRow?.mx || 0) + 1, jenis, nama, area, no_wa, jumlah, catatan, potongSisa ? 1 : 0),
            env.DB.prepare(
              `UPDATE item_requests SET status = 'approved', resolved_at = ? WHERE id = ?`
            ).bind(ts, reqId),
            env.DB.prepare(
              `UPDATE plottings SET status = 'belum_tuntas', waktu_selesai = '' WHERE id = ? AND status = 'selesai'`
            ).bind(rRow.plotting_id)
          ]);

          return json({
            ok: true,
            deducted: Boolean(sisaInfo),
            sisa_before: sisaInfo?.sisa_before ?? null,
            sisa_after: sisaInfo?.sisa_after ?? null,
            pool_name: sisaInfo?.pool_name ?? null
          });
        }

        if (req.method === 'POST' && path === '/api/admin/reject-request') {
          const b = await req.json();
          const reqId = Number(b.id);
          const adminNote = String(b.admin_note || 'Ditolak Koordinator').trim();
          const rRow = await env.DB.prepare(`SELECT * FROM item_requests WHERE id = ?`).bind(reqId).first();
          if (!rRow || rRow.status !== 'pending') {
            return json({ ok: false, error: 'Pengajuan tidak ditemukan atau sudah diproses.' }, 404);
          }

          const ts = nowWIB();
          await env.DB.prepare(
            `UPDATE item_requests SET status = 'rejected', admin_note = ?, resolved_at = ? WHERE id = ?`
          ).bind(adminNote, ts, reqId).run();

          const autoInfo = await tryAutoFinishPlot(env, rRow.plotting_id);
          return json({ ok: true, ...autoInfo });
        }

        // Import CSV dengan env.DB.batch() + kolom ke-7 opsional PJ Rekomendasi
        if (req.method === 'POST' && path === '/api/admin/import-csv') {
          const b = await req.json();
          const raw = String(b.text || '').trim();
          if (!raw) return json({ ok: false, error: 'Data CSV kosong.' }, 400);

          const delimiter = detectDelimiter(raw);
          const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
          if (lines.length === 0) return json({ ok: false, error: 'Tidak ada baris data.' }, 400);

          const firstCols = parseCSVLine(lines[0], delimiter).map(norm);
          const hasHeader = firstCols.some(c => c.includes('plotting') || c.includes('rute') || c.includes('nama'));
          const startIdx = hasHeader ? 1 : 0;

          const parsedRows = [];
          const newPlotSet = new Map();
          for (let i = startIdx; i < lines.length; i++) {
            const cols = parseCSVLine(lines[i], delimiter);
            const plotName = (cols[0] || '').trim();
            const jenisRaw = norm(cols[1] || 'rumah');
            const nama = (cols[2] || '').trim();
            const area = (cols[3] || '').trim();
            const no_wa = (cols[4] || '').trim();
            const jumlah = Math.max(1, Number(cols[5] || 1) || 1);
            const pjRek = (cols[6] || '').trim();
            if (!plotName || !nama) continue;
            parsedRows.push({
              plotName,
              plotKey: norm(plotName),
              jenis: jenisRaw.includes('lembaga') ? 'lembaga' : 'rumah',
              nama,
              area,
              no_wa,
              jumlah,
              pjRek
            });
          }

          if (parsedRows.length === 0) {
            return json({ ok: false, error: 'Tidak ada baris data valid untuk diimpor.' }, 400);
          }

          const existingPlots = (await env.DB.prepare(`SELECT id, nama_rute FROM plottings`).all()).results || [];
          const plotMap = {};
          for (const p of existingPlots) plotMap[norm(p.nama_rute)] = p.id;

          for (const row of parsedRows) {
            if (!plotMap[row.plotKey] && !newPlotSet.has(row.plotKey)) {
              newPlotSet.set(row.plotKey, { name: row.plotName, area: row.area, pj: row.pjRek });
            }
          }

          const ts = nowWIB();
          let createdPlots = 0;
          if (newPlotSet.size > 0) {
            const plotStmts = [...newPlotSet.values()].map(info =>
              env.DB.prepare(`INSERT INTO plottings (nama_rute, area, pj_rekomendasi, status, created_at) VALUES (?, ?, ?, 'tersedia', ?)`)
                .bind(info.name, info.area, info.pj || '', ts)
            );
            await env.DB.batch(plotStmts);
            createdPlots = plotStmts.length;

            const refreshed = (await env.DB.prepare(`SELECT id, nama_rute FROM plottings`).all()).results || [];
            for (const p of refreshed) plotMap[norm(p.nama_rute)] = p.id;
          }

          const maxRows = (await env.DB.prepare(
            `SELECT plotting_id, COALESCE(MAX(urutan), 0) AS mx FROM items GROUP BY plotting_id`
          ).all()).results || [];
          const seqMap = {};
          for (const m of maxRows) seqMap[m.plotting_id] = Number(m.mx || 0);

          const itemStmts = parsedRows.map(row => {
            const plotId = plotMap[row.plotKey];
            const nextUrutan = (seqMap[plotId] || 0) + 1;
            seqMap[plotId] = nextUrutan;
            return env.DB.prepare(
              `INSERT INTO items (plotting_id, urutan, jenis, nama, area, no_wa, jumlah, status, locked, dari_sisa)
               VALUES (?, ?, ?, ?, ?, ?, ?, 'belum', 0, 0)`
            ).bind(plotId, nextUrutan, row.jenis, row.nama, row.area, row.no_wa, row.jumlah);
          });

          await env.DB.batch(itemStmts);
          return json({ ok: true, imported: itemStmts.length, createdPlots });
        }

        return json({ ok: false, error: 'Endpoint admin tidak ditemukan.' }, 404);
      }

      return json({ ok: false, error: 'Endpoint API tidak ditemukan.' }, 404);
    } catch (err) {
      return json({ ok: false, error: String(err?.message || err) }, 500);
    }
  }
};
