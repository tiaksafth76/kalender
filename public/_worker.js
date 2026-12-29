function nowWIB() {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
    hourCycle: 'h23'
  }).formatToParts(new Date());
  const map = {};
  for (const p of parts) map[p.type] = p.value;
  return `${map.year}-${map.month}-${map.day} ${map.hour}:${map.minute}:${map.second} WIB`;
}

function parseWIBToMs(str) {
  const m = String(str || '').match(/(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2}):(\d{2})/);
  if (!m) return 0;
  return Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}+07:00`) || 0;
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

function isSisaPoolItem(item) {
  if (!item) return false;
  return norm(item.nama) === 'pre-order' || norm(item.area).includes('sisa');
}

function isLoketProtectedName(petugasNama) {
  const p = String(petugasNama || '');
  return p.includes('Diambil Sendiri') || p === 'Loket Pengambilan';
}

function appendDeliveredByNote(existingNote, teamLabel) {
  const add = `Diantar oleh ${teamLabel}`;
  const base = String(existingNote || '').trim();
  if (!base) return add;
  if (norm(base).includes(norm(add))) return base;
  return `${base} • ${add}`;
}

function isAdmin(req, env) {
  const expected = String(env.ADMIN_PIN || '').trim();
  if (!expected) return false;
  const pin = String(req.headers.get('X-Admin-Pin') || '').trim();
  return Boolean(pin) && pin === expected;
}

const PICKUP_CATEGORIES = new Set(['santri_putra', 'santri_putri', 'smp', 'po', 'sisa_bebas']);
const isSantriCat = (cat) => cat === 'santri_putra' || cat === 'santri_putri';
const isSantriOrSmpCat = (cat) => isSantriCat(cat) || cat === 'smp';

async function ensurePickupLogsTable(env) {
  await env.DB.batch([
    env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS pickup_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        entry_id INTEGER DEFAULT 0,
        kategori TEXT DEFAULT '',
        aksi TEXT NOT NULL,
        nama TEXT DEFAULT '',
        kelompok TEXT DEFAULT '',
        qty INTEGER DEFAULT 0,
        payment_status TEXT DEFAULT '',
        catatan TEXT DEFAULT '',
        petugas TEXT DEFAULT '',
        role TEXT DEFAULT 'petugas',
        waktu_wib TEXT DEFAULT '',
        created_at TEXT DEFAULT ''
      )`
    ),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_pickup_logs_kategori ON pickup_logs (kategori)`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_pickup_logs_waktu ON pickup_logs (waktu_wib)`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_pickup_logs_petugas ON pickup_logs (petugas)`)
  ]);
}

async function logPickupEvent(env, ev) {
  try {
    await ensurePickupLogsTable(env);
    const nowIso = new Date().toISOString();
    const waktuWib = nowWIB();
    await env.DB.prepare(
      `INSERT INTO pickup_logs
        (entry_id, kategori, aksi, nama, kelompok, qty, payment_status, catatan, petugas, role, waktu_wib, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      Number(ev.entry_id || 0),
      String(ev.kategori || ''),
      String(ev.aksi || ''),
      String(ev.nama || ''),
      String(ev.kelompok || ''),
      Number(ev.qty || 0),
      String(ev.payment_status || ''),
      String(ev.catatan || ''),
      String(ev.petugas || '').trim() || (ev.role === 'admin' ? 'Koordinator' : 'Loket'),
      String(ev.role || 'petugas'),
      waktuWib,
      nowIso
    ).run();
  } catch {
    // Jangan gagalkan transaksi utama bila log gagal ditulis
  }
}

async function syncSantriToItems(env) {
  try {
    const agg = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt,
              COALESCE(SUM(jumlah), 0) AS total_qty,
              COALESCE(SUM(qty_diambil), 0) AS diambil_qty
       FROM pickup_entries
       WHERE kategori IN ('santri_putra', 'santri_putri')`
    ).first();

    const parent = await env.DB.prepare(
      `SELECT id, plotting_id, urutan, jenis, nama, area, jumlah, status, petugas_nama
       FROM items
       WHERE LOWER(TRIM(nama)) = 'santri' AND COALESCE(parent_item_id, 0) = 0
       ORDER BY id ASC
       LIMIT 1`
    ).first();

    const cnt = Number(agg?.cnt || 0);
    if (cnt === 0) {
      if (parent) {
        const child = await env.DB.prepare(
          `SELECT id, jumlah FROM items
           WHERE parent_item_id = ? AND nama = 'Santri (Diambil di Loket)'
           ORDER BY id ASC
           LIMIT 1`
        ).bind(parent.id).first();

        if (child || parent.petugas_nama === 'Loket Pengambilan') {
          const restoredQty = Math.max(0, Number(parent.jumlah || 0)) + Math.max(0, Number(child?.jumlah || 0));
          await env.DB.prepare(
            `UPDATE items
             SET jumlah = ?, status = 'belum', locked = 0,
                 catatan = '', petugas_nama = '', kendaraan_nama = '', waktu_update = ''
             WHERE id = ?`
          ).bind(restoredQty, parent.id).run();
          if (child) {
            await env.DB.prepare(`DELETE FROM items WHERE id = ?`).bind(child.id).run();
          }
          await env.DB.prepare(
            `UPDATE plottings SET status = 'belum_tuntas', waktu_selesai = '' WHERE id = ? AND status = 'selesai'`
          ).bind(parent.plotting_id).run();
        }
      } else {
        await env.DB.prepare(
          `DELETE FROM items WHERE petugas_nama = 'Loket Pengambilan' AND nama = 'Santri (Diambil di Loket)'`
        ).run();
      }
      return { synced: false, reason: 'empty' };
    }

    if (!parent) {
      return { synced: false, reason: 'parent_not_found' };
    }

    // Jangan menimpa item jika sudah ditandai terkirim oleh kurir / bukan Loket Pengambilan
    if (parent.status === 'terkirim' && parent.petugas_nama && parent.petugas_nama !== 'Loket Pengambilan') {
      return { synced: false, reason: 'already_delivered_by_courier' };
    }

    const totalQty = Number(agg?.total_qty || 0);
    const diambilQty = Math.min(totalQty, Number(agg?.diambil_qty || 0));
    const sisaQty = Math.max(0, totalQty - diambilQty);
    const ts = nowWIB();

    const child = await env.DB.prepare(
      `SELECT id FROM items
       WHERE parent_item_id = ? AND nama = 'Santri (Diambil di Loket)'
       ORDER BY id ASC
       LIMIT 1`
    ).bind(parent.id).first();

    if (sisaQty === 0 && diambilQty > 0) {
      await env.DB.prepare(
        `UPDATE items
         SET jumlah = ?, status = 'terkirim', locked = 1,
             catatan = 'Semua santri sudah mengambil di Loket Ambil',
             petugas_nama = 'Loket Pengambilan', kendaraan_nama = '-', waktu_update = ?
         WHERE id = ?`
      ).bind(diambilQty, ts, parent.id).run();
      if (child) {
        await env.DB.prepare(`DELETE FROM items WHERE id = ?`).bind(child.id).run();
      }
      await tryAutoFinishPlot(env, parent.plotting_id);
    } else if (sisaQty > 0 && diambilQty > 0) {
      await env.DB.prepare(
        `UPDATE items
         SET jumlah = ?, status = 'belum', locked = 0,
             petugas_nama = '', kendaraan_nama = ''
         WHERE id = ?`
      ).bind(sisaQty, parent.id).run();

      if (child) {
        await env.DB.prepare(
          `UPDATE items
           SET jumlah = ?, status = 'terkirim', locked = 1,
               catatan = 'Sinkron otomatis dari Loket Ambil',
               petugas_nama = 'Loket Pengambilan', kendaraan_nama = '-', waktu_update = ?
           WHERE id = ?`
        ).bind(diambilQty, ts, child.id).run();
      } else {
        const maxRow = await env.DB.prepare(
          `SELECT COALESCE(MAX(urutan), 0) AS mx FROM items WHERE plotting_id = ?`
        ).bind(parent.plotting_id).first();
        await env.DB.prepare(
          `INSERT INTO items (plotting_id, urutan, jenis, nama, area, no_wa, jumlah, status, locked, catatan, petugas_nama, kendaraan_nama, waktu_update, dari_sisa, parent_item_id)
           VALUES (?, ?, ?, 'Santri (Diambil di Loket)', ?, '', ?, 'terkirim', 1, 'Sinkron otomatis dari Loket Ambil', 'Loket Pengambilan', '-', ?, 0, ?)`
        ).bind(
          parent.plotting_id,
          Number(maxRow?.mx || 0) + 1,
          parent.jenis || 'lembaga',
          parent.area || '',
          diambilQty,
          ts,
          parent.id
        ).run();
      }

      await env.DB.prepare(
        `UPDATE plottings SET status = 'belum_tuntas', waktu_selesai = '' WHERE id = ? AND status = 'selesai'`
      ).bind(parent.plotting_id).run();
    } else {
      if (child || parent.petugas_nama === 'Loket Pengambilan') {
        await env.DB.prepare(
          `UPDATE items
           SET jumlah = ?, status = 'belum', locked = 0,
               catatan = '', petugas_nama = '', kendaraan_nama = '', waktu_update = ''
           WHERE id = ?`
        ).bind(totalQty, parent.id).run();
      } else {
        await env.DB.prepare(
          `UPDATE items SET jumlah = ? WHERE id = ?`
        ).bind(totalQty, parent.id).run();
      }
      if (child) {
        await env.DB.prepare(`DELETE FROM items WHERE id = ?`).bind(child.id).run();
      }
      await env.DB.prepare(
        `UPDATE plottings SET status = 'belum_tuntas', waktu_selesai = '' WHERE id = ? AND status = 'selesai'`
      ).bind(parent.plotting_id).run();
    }

    return { synced: true, total: totalQty, diambil: diambilQty, sisa: sisaQty };
  } catch (e) {
    return { synced: false, error: String(e?.message || e) };
  }
}

async function syncSmpToItems(env) {
  try {
    const agg = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt,
              COALESCE(SUM(jumlah), 0) AS total_qty,
              COALESCE(SUM(qty_diambil), 0) AS diambil_qty
       FROM pickup_entries
       WHERE kategori = 'smp'`
    ).first();

    const parent = await env.DB.prepare(
      `SELECT id, plotting_id, urutan, jenis, nama, area, jumlah, status, petugas_nama
       FROM items
       WHERE LOWER(TRIM(nama)) = 'smp' AND COALESCE(parent_item_id, 0) = 0
       ORDER BY id ASC
       LIMIT 1`
    ).first();

    const cnt = Number(agg?.cnt || 0);
    if (cnt === 0) {
      if (parent) {
        const child = await env.DB.prepare(
          `SELECT id, jumlah FROM items
           WHERE parent_item_id = ? AND nama = 'SMP (Diambil di Loket)'
           ORDER BY id ASC
           LIMIT 1`
        ).bind(parent.id).first();

        if (child || parent.petugas_nama === 'Loket Pengambilan') {
          const restoredQty = Math.max(0, Number(parent.jumlah || 0)) + Math.max(0, Number(child?.jumlah || 0));
          await env.DB.prepare(
            `UPDATE items
             SET jumlah = ?, status = 'belum', locked = 0,
                 catatan = '', petugas_nama = '', kendaraan_nama = '', waktu_update = ''
             WHERE id = ?`
          ).bind(restoredQty, parent.id).run();
          if (child) {
            await env.DB.prepare(`DELETE FROM items WHERE id = ?`).bind(child.id).run();
          }
          await env.DB.prepare(
            `UPDATE plottings SET status = 'belum_tuntas', waktu_selesai = '' WHERE id = ? AND status = 'selesai'`
          ).bind(parent.plotting_id).run();
        }
      } else {
        await env.DB.prepare(
          `DELETE FROM items WHERE petugas_nama = 'Loket Pengambilan' AND nama = 'SMP (Diambil di Loket)'`
        ).run();
      }
      return { synced: false, reason: 'empty' };
    }

    if (!parent) {
      return { synced: false, reason: 'parent_not_found' };
    }

    // Jangan menimpa item jika sudah ditandai terkirim oleh kurir / bukan Loket Pengambilan
    if (parent.status === 'terkirim' && parent.petugas_nama && parent.petugas_nama !== 'Loket Pengambilan') {
      return { synced: false, reason: 'already_delivered_by_courier' };
    }

    const totalQty = Number(agg?.total_qty || 0);
    const diambilQty = Math.min(totalQty, Number(agg?.diambil_qty || 0));
    const sisaQty = Math.max(0, totalQty - diambilQty);
    const ts = nowWIB();

    const child = await env.DB.prepare(
      `SELECT id FROM items
       WHERE parent_item_id = ? AND nama = 'SMP (Diambil di Loket)'
       ORDER BY id ASC
       LIMIT 1`
    ).bind(parent.id).first();

    if (sisaQty === 0 && diambilQty > 0) {
      await env.DB.prepare(
        `UPDATE items
         SET jumlah = ?, status = 'terkirim', locked = 1,
             catatan = 'Semua santri SMP sudah mengambil di Loket Ambil',
             petugas_nama = 'Loket Pengambilan', kendaraan_nama = '-', waktu_update = ?
         WHERE id = ?`
      ).bind(diambilQty, ts, parent.id).run();
      if (child) {
        await env.DB.prepare(`DELETE FROM items WHERE id = ?`).bind(child.id).run();
      }
      await tryAutoFinishPlot(env, parent.plotting_id);
    } else if (sisaQty > 0 && diambilQty > 0) {
      await env.DB.prepare(
        `UPDATE items
         SET jumlah = ?, status = 'belum', locked = 0,
             petugas_nama = '', kendaraan_nama = ''
         WHERE id = ?`
      ).bind(sisaQty, parent.id).run();

      if (child) {
        await env.DB.prepare(
          `UPDATE items
           SET jumlah = ?, status = 'terkirim', locked = 1,
               catatan = 'Sinkron otomatis dari Loket Ambil',
               petugas_nama = 'Loket Pengambilan', kendaraan_nama = '-', waktu_update = ?
           WHERE id = ?`
        ).bind(diambilQty, ts, child.id).run();
      } else {
        const maxRow = await env.DB.prepare(
          `SELECT COALESCE(MAX(urutan), 0) AS mx FROM items WHERE plotting_id = ?`
        ).bind(parent.plotting_id).first();
        await env.DB.prepare(
          `INSERT INTO items (plotting_id, urutan, jenis, nama, area, no_wa, jumlah, status, locked, catatan, petugas_nama, kendaraan_nama, waktu_update, dari_sisa, parent_item_id)
           VALUES (?, ?, ?, 'SMP (Diambil di Loket)', ?, '', ?, 'terkirim', 1, 'Sinkron otomatis dari Loket Ambil', 'Loket Pengambilan', '-', ?, 0, ?)`
        ).bind(
          parent.plotting_id,
          Number(maxRow?.mx || 0) + 1,
          parent.jenis || 'lembaga',
          parent.area || '',
          diambilQty,
          ts,
          parent.id
        ).run();
      }

      await env.DB.prepare(
        `UPDATE plottings SET status = 'belum_tuntas', waktu_selesai = '' WHERE id = ? AND status = 'selesai'`
      ).bind(parent.plotting_id).run();
    } else {
      if (child || parent.petugas_nama === 'Loket Pengambilan') {
        await env.DB.prepare(
          `UPDATE items
           SET jumlah = ?, status = 'belum', locked = 0,
               catatan = '', petugas_nama = '', kendaraan_nama = '', waktu_update = ''
           WHERE id = ?`
        ).bind(totalQty, parent.id).run();
      } else {
        await env.DB.prepare(
          `UPDATE items SET jumlah = ? WHERE id = ?`
        ).bind(totalQty, parent.id).run();
      }
      if (child) {
        await env.DB.prepare(`DELETE FROM items WHERE id = ?`).bind(child.id).run();
      }
      await env.DB.prepare(
        `UPDATE plottings SET status = 'belum_tuntas', waktu_selesai = '' WHERE id = ? AND status = 'selesai'`
      ).bind(parent.plotting_id).run();
    }

    return { synced: true, total: totalQty, diambil: diambilQty, sisa: sisaQty };
  } catch (e) {
    return { synced: false, error: String(e?.message || e) };
  }
}

async function syncPoSisaToItems(env) {
  try {
    const agg = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt,
              COALESCE(SUM(jumlah), 0) AS total_qty,
              COALESCE(SUM(qty_diambil), 0) AS diambil_qty
       FROM pickup_entries
       WHERE kategori IN ('po', 'sisa_bebas')`
    ).first();

    const parent = await env.DB.prepare(
      `SELECT id, plotting_id, urutan, jenis, nama, area, jumlah, status, petugas_nama
       FROM items
       WHERE COALESCE(parent_item_id, 0) = 0
         AND (LOWER(TRIM(nama)) = 'pre-order' OR LOWER(area) LIKE '%sisa%')
       ORDER BY CASE WHEN LOWER(TRIM(nama)) = 'pre-order' THEN 0 ELSE 1 END, id ASC
       LIMIT 1`
    ).first();

    if (!parent) {
      return { synced: false, reason: 'parent_not_found' };
    }

    const child = await env.DB.prepare(
      `SELECT id, jumlah FROM items
       WHERE parent_item_id = ? AND nama = 'Pre-Order / Sisa (Diambil di Loket)'
       ORDER BY id ASC
       LIMIT 1`
    ).bind(parent.id).first();

    const parentQty = Math.max(0, Number(parent.jumlah || 0));
    const childQty = Math.max(0, Number(child?.jumlah || 0));
    const currentPoolTotal = parentQty + childQty;
    const rawDiambil = Math.max(0, Number(agg?.diambil_qty || 0));
    const diambilQty = Math.min(currentPoolTotal, rawDiambil);
    const sisaQty = Math.max(0, currentPoolTotal - diambilQty);
    const ts = nowWIB();

    if (diambilQty === 0) {
      if (child || parent.petugas_nama === 'Loket Pengambilan') {
        await env.DB.prepare(
          `UPDATE items
           SET jumlah = ?, status = 'belum', locked = 0,
               catatan = '', petugas_nama = '', kendaraan_nama = '', waktu_update = ''
           WHERE id = ?`
        ).bind(currentPoolTotal, parent.id).run();
        if (child) {
          await env.DB.prepare(`DELETE FROM items WHERE id = ?`).bind(child.id).run();
        }
        await env.DB.prepare(
          `UPDATE plottings SET status = 'belum_tuntas', waktu_selesai = '' WHERE id = ? AND status = 'selesai'`
        ).bind(parent.plotting_id).run();
      }
      return { synced: true, pool_total: currentPoolTotal, diambil: 0, sisa: currentPoolTotal };
    }

    if (sisaQty === 0 && currentPoolTotal > 0) {
      await env.DB.prepare(
        `UPDATE items
         SET jumlah = ?, status = 'terkirim', locked = 1,
             catatan = 'Semua PO/Sisa sudah diambil di Loket Ambil',
             petugas_nama = 'Loket Pengambilan', kendaraan_nama = '-', waktu_update = ?
         WHERE id = ?`
      ).bind(currentPoolTotal, ts, parent.id).run();
      if (child) {
        await env.DB.prepare(`DELETE FROM items WHERE id = ?`).bind(child.id).run();
      }
      await tryAutoFinishPlot(env, parent.plotting_id);
    } else if (sisaQty > 0) {
      await env.DB.prepare(
        `UPDATE items
         SET jumlah = ?, status = 'belum', locked = 0,
             petugas_nama = '', kendaraan_nama = ''
         WHERE id = ?`
      ).bind(sisaQty, parent.id).run();

      if (child) {
        await env.DB.prepare(
          `UPDATE items
           SET jumlah = ?, status = 'terkirim', locked = 1,
               catatan = 'Sinkron otomatis dari Loket Ambil (PO / Sisa Bebas)',
               petugas_nama = 'Loket Pengambilan', kendaraan_nama = '-', waktu_update = ?
           WHERE id = ?`
        ).bind(diambilQty, ts, child.id).run();
      } else {
        const maxRow = await env.DB.prepare(
          `SELECT COALESCE(MAX(urutan), 0) AS mx FROM items WHERE plotting_id = ?`
        ).bind(parent.plotting_id).first();
        await env.DB.prepare(
          `INSERT INTO items (plotting_id, urutan, jenis, nama, area, no_wa, jumlah, status, locked, catatan, petugas_nama, kendaraan_nama, waktu_update, dari_sisa, parent_item_id)
           VALUES (?, ?, ?, 'Pre-Order / Sisa (Diambil di Loket)', ?, '', ?, 'terkirim', 1, 'Sinkron otomatis dari Loket Ambil (PO / Sisa Bebas)', 'Loket Pengambilan', '-', ?, 0, ?)`
        ).bind(
          parent.plotting_id,
          Number(maxRow?.mx || 0) + 1,
          parent.jenis || 'lembaga',
          parent.area || 'Sisa',
          diambilQty,
          ts,
          parent.id
        ).run();
      }

      await env.DB.prepare(
        `UPDATE plottings SET status = 'belum_tuntas', waktu_selesai = '' WHERE id = ? AND status = 'selesai'`
      ).bind(parent.plotting_id).run();
    }

    return { synced: true, pool_total: currentPoolTotal, diambil: diambilQty, sisa: sisaQty };
  } catch (e) {
    return { synced: false, error: String(e?.message || e) };
  }
}

async function syncPickupCategoryToItems(env, kategori) {
  if (isSantriCat(kategori)) return syncSantriToItems(env);
  if (kategori === 'smp') return syncSmpToItems(env);
  if (kategori === 'po' || kategori === 'sisa_bebas') return syncPoSisaToItems(env);
  return null;
}

async function getLoketPendingWarning(env, item) {
  if (!item || Number(item.parent_item_id || 0) !== 0) return '';
  try {
    const n = norm(item.nama);
    let cats = null;
    if (n === 'santri') cats = `('santri_putra', 'santri_putri')`;
    else if (n === 'smp') cats = `('smp')`;
    else if (isSisaPoolItem(item)) cats = `('po', 'sisa_bebas')`;
    if (!cats) return '';
    const row = await env.DB.prepare(
      `SELECT COALESCE(SUM(MAX(0, jumlah - COALESCE(qty_diambil, 0))), 0) AS belum_qty
       FROM pickup_entries
       WHERE kategori IN ${cats}`
    ).first();
    const belumQty = Number(row?.belum_qty || 0);
    if (belumQty > 0) {
      return `Perhatian: masih ada ${belumQty} pcs berstatus belum diambil di Loket untuk kategori ini. Pastikan tidak dobel dengan pengantaran kurir.`;
    }
    return '';
  } catch {
    return '';
  }
}

function resolveLoketAuth(req, env) {
  const adminPin = String(env.ADMIN_PIN || '').trim();
  const loketPin = String(env.LOKET_PIN || '').trim();
  if (!adminPin && !loketPin) {
    return { ok: false, role: null, misconfigured: true };
  }
  const sentLoket = String(req.headers.get('X-Loket-Pin') || '').trim();
  const sentAdmin = String(req.headers.get('X-Admin-Pin') || '').trim();
  const sent = sentLoket || sentAdmin;
  if (!sent) return { ok: false, role: null, misconfigured: false };
  if (adminPin && sent === adminPin) return { ok: true, role: 'admin', misconfigured: false };
  if (sentLoket && loketPin && sentLoket === loketPin) return { ok: true, role: 'petugas', misconfigured: false };
  return { ok: false, role: null, misconfigured: false };
}

async function getLoketReservedPoSisa(env) {
  try {
    const row = await env.DB.prepare(
      `SELECT COALESCE(SUM(MAX(0, jumlah - COALESCE(qty_diambil, 0))), 0) AS total
       FROM pickup_entries
       WHERE kategori IN ('po', 'sisa_bebas')`
    ).first();
    return Number(row?.total || 0);
  } catch {
    return 0;
  }
}

async function getSisaPoolInfo(env) {
  const poolRow = await env.DB.prepare(
    `SELECT COALESCE(SUM(jumlah), 0) AS total
     FROM items
     WHERE (
       (COALESCE(parent_item_id, 0) = 0 AND status = 'belum' AND (LOWER(TRIM(nama)) = 'pre-order' OR LOWER(area) LIKE '%sisa%'))
       OR (petugas_nama = 'Loket Pengambilan' AND (
         nama = 'Pre-Order / Sisa (Diambil di Loket)'
         OR (COALESCE(parent_item_id, 0) = 0 AND status = 'terkirim' AND (LOWER(TRIM(nama)) = 'pre-order' OR LOWER(area) LIKE '%sisa%'))
       ))
     )`
  ).first();
  const poRow = await env.DB.prepare(
    `SELECT COALESCE(SUM(jumlah), 0) AS total FROM pickup_entries WHERE kategori = 'po'`
  ).first();
  const sisaRow = await env.DB.prepare(
    `SELECT COALESCE(SUM(jumlah), 0) AS total FROM pickup_entries WHERE kategori = 'sisa_bebas'`
  ).first();
  const poolTotal = Number(poolRow?.total || 0);
  const poTotal = Number(poRow?.total || 0);
  const sisaUsed = Number(sisaRow?.total || 0);
  return {
    pool_total: poolTotal,
    po_total: poTotal,
    sisa_used: sisaUsed,
    remaining: Math.max(0, poolTotal - poTotal - sisaUsed)
  };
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

async function findDeviceActivePlot(env, deviceToken) {
  if (!deviceToken) return null;
  const leadPlot = await env.DB.prepare(
    `SELECT id, nama_rute FROM plottings WHERE status = 'dalam_pengiriman' AND device_token = ? LIMIT 1`
  ).bind(deviceToken).first();
  if (leadPlot) return { ...leadPlot, role: 'lead' };

  const helperPlot = await env.DB.prepare(
    `SELECT p.id, p.nama_rute, jr.id AS join_id, jr.actor_names, jr.kendaraan
     FROM join_requests jr
     JOIN plottings p ON p.id = jr.plotting_id
     WHERE jr.device_token = ? AND jr.status = 'approved' AND p.status = 'dalam_pengiriman'
     LIMIT 1`
  ).bind(deviceToken).first();
  if (helperPlot) return { ...helperPlot, role: 'helper' };
  return null;
}

async function resolvePlotAccess(env, plot, deviceToken, actors) {
  if (!plot || plot.status !== 'dalam_pengiriman' || !deviceToken) {
    return { allowed: false, role: null };
  }
  if (plot.device_token === deviceToken && isMemberOfPlot(plot, actors)) {
    return {
      allowed: true,
      role: 'lead',
      teamLabel: [plot.petugas, plot.petugas_2, plot.petugas_3].filter(Boolean).join(', '),
      kendaraanLabel: plot.kendaraan || ''
    };
  }
  const helper = await env.DB.prepare(
    `SELECT id, actor_names, kendaraan FROM join_requests
     WHERE plotting_id = ? AND device_token = ? AND status = 'approved' LIMIT 1`
  ).bind(plot.id, deviceToken).first();
  if (helper) {
    return {
      allowed: true,
      role: 'helper',
      joinId: helper.id,
      teamLabel: helper.actor_names,
      kendaraanLabel: helper.kendaraan || 'Ikut / Bonceng'
    };
  }
  return { allowed: false, role: null };
}

async function closePlotJoinRequests(env, plottingId) {
  const ts = nowWIB();
  await env.DB.prepare(
    `UPDATE join_requests SET status = 'closed', resolved_at = ?
     WHERE plotting_id = ? AND status IN ('pending', 'approved')`
  ).bind(ts, plottingId).run();
}

async function findAvailableSisaPool(env) {
  return await env.DB.prepare(
    `SELECT id, plotting_id, jenis, nama, area, jumlah
     FROM items
     WHERE COALESCE(parent_item_id, 0) = 0
       AND status = 'belum'
       AND (LOWER(TRIM(nama)) = 'pre-order' OR LOWER(area) LIKE '%sisa%')
     ORDER BY CASE WHEN LOWER(TRIM(nama)) = 'pre-order' THEN 0 ELSE 1 END, id ASC
     LIMIT 1`
  ).first();
}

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
  const reservedInLoket = await getLoketReservedPoSisa(env);
  const availableForDelivery = Math.max(0, beforeQty - reservedInLoket);

  if (availableForDelivery < qty) {
    return {
      ok: false,
      status: 409,
      error: reservedInLoket > 0
        ? `Sisa Pre-Order yang bebas tidak cukup (tersedia: ${availableForDelivery}, dibutuhkan: ${qty}; ${reservedInLoket} pcs masih menunggu diambil di Loket PO/Sisa).`
        : `Sisa Pre-Order tidak cukup (tersedia: ${beforeQty}, dibutuhkan: ${qty}). Matikan centang Ambil dari Sisa jika ini tambahan di luar 1.500.`
    };
  }

  let res;
  const afterQty = beforeQty - qty;
  if (afterQty === 0) {
    const hasChild = await env.DB.prepare(
      `SELECT id FROM items WHERE parent_item_id = ? LIMIT 1`
    ).bind(pool.id).first();
    if (hasChild) {
      res = await env.DB.prepare(
        `UPDATE items SET jumlah = 0 WHERE id = ? AND status = 'belum' AND jumlah = ?`
      ).bind(pool.id, beforeQty).run();
    } else {
      res = await env.DB.prepare(
        `DELETE FROM items WHERE id = ? AND status = 'belum' AND jumlah = ?`
      ).bind(pool.id, beforeQty).run();
    }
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

  const anyRef = await env.DB.prepare(
    `SELECT plotting_id, nama, area FROM items
     WHERE COALESCE(parent_item_id, 0) = 0
       AND (LOWER(TRIM(nama)) = 'pre-order' OR LOWER(area) LIKE '%sisa%')
     ORDER BY CASE WHEN LOWER(TRIM(nama)) = 'pre-order' THEN 0 ELSE 1 END, id DESC
     LIMIT 1`
  ).first();

  let targetPlotId = anyRef?.plotting_id || null;
  const targetNama = anyRef?.nama || 'Pre-Order';
  const targetArea = anyRef?.area || 'Promosi (SISA)';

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
    `INSERT INTO items (plotting_id, urutan, jenis, nama, area, no_wa, jumlah, status, locked, catatan, dari_sisa, parent_item_id)
     VALUES (?, ?, 'lembaga', ?, ?, '', ?, 'belum', 0, '', 0, 0)`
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
      await closePlotJoinRequests(env, plottingId);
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
                  COALESCE(dari_sisa, 0) AS dari_sisa,
                  COALESCE(parent_item_id, 0) AS parent_item_id
           FROM items ORDER BY plotting_id ASC, urutan ASC, id ASC`
        ).all();
        const allItemsRaw = itemsRes.results || [];

        const reqsRes = await env.DB.prepare(
          adminOk
            ? `SELECT * FROM item_requests ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, id DESC`
            : `SELECT id, plotting_id, jenis, nama, area, no_wa, jumlah, catatan, requested_by, status, admin_note, created_at, resolved_at,
                      COALESCE(source_item_id, 0) AS source_item_id
               FROM item_requests WHERE status IN ('pending', 'rejected') ORDER BY id DESC`
        ).all();
        const allReqsRaw = reqsRes.results || [];

        const joinsRes = await env.DB.prepare(
          `SELECT id, plotting_id, device_token, actor_names, kendaraan, status, created_at, resolved_at
           FROM join_requests WHERE status IN ('pending', 'approved', 'rejected') ORDER BY id DESC`
        ).all();
        const allJoins = joinsRes.results || [];

        // Ringkasan loket pengambilan mandiri (selaras antara Dashboard & Koordinator)
        const pickupSummary = {};
        try {
          const pSumRes = await env.DB.prepare(
            `SELECT kategori,
                    COALESCE(SUM(jumlah), 0) AS total_qty,
                    COALESCE(SUM(qty_diambil), 0) AS diambil_qty,
                    COUNT(*) AS total_rows,
                    SUM(CASE WHEN status = 'diambil' THEN 1 ELSE 0 END) AS done_rows,
                    SUM(CASE WHEN payment_status = 'belum_lunas' THEN 1 ELSE 0 END) AS belum_lunas_count
             FROM pickup_entries
             GROUP BY kategori`
          ).all();
          for (const row of (pSumRes.results || [])) {
            const totalRows = Number(row.total_rows || 0);
            pickupSummary[row.kategori] = {
              total_qty: Number(row.total_qty || 0),
              diambil_qty: Number(row.diambil_qty || 0),
              total_rows: totalRows,
              count: totalRows,
              done_rows: Number(row.done_rows || 0),
              belum_lunas_count: Number(row.belum_lunas_count || 0)
            };
          }
        } catch {}

        const loketReservedPoSisa = await getLoketReservedPoSisa(env);
        let sisaInfo = null;
        try {
          sisaInfo = await getSisaPoolInfo(env);
        } catch {}

        const pendingMap = {};
        for (const r of allReqsRaw) {
          if (r.status === 'pending') {
            pendingMap[r.plotting_id] = (pendingMap[r.plotting_id] || 0) + 1;
          }
        }

        const leadPlotIds = new Set();
        const minePlotIds = new Set();
        const helpersByPlot = {};
        const pendingJoinsByPlot = {};
        const myHelperPlotMap = {};
        const myJoinPendingByPlot = {};

        for (const j of allJoins) {
          if (j.status === 'approved') {
            helpersByPlot[j.plotting_id] = helpersByPlot[j.plotting_id] || [];
            helpersByPlot[j.plotting_id].push({
              id: j.id,
              actor_names: j.actor_names,
              kendaraan: j.kendaraan || 'Ikut / Bonceng'
            });
            if (deviceToken && j.device_token === deviceToken) {
              myHelperPlotMap[j.plotting_id] = j;
            }
          } else if (j.status === 'pending') {
            pendingJoinsByPlot[j.plotting_id] = (pendingJoinsByPlot[j.plotting_id] || 0) + 1;
            if (deviceToken && j.device_token === deviceToken) {
              myJoinPendingByPlot[j.plotting_id] = j;
            }
          }
        }

        const plotNameMap = {};
        const plottings = (plotsRes.results || []).map(p => {
          plotNameMap[p.id] = p.nama_rute;
          const isLead = (
            p.status === 'dalam_pengiriman' &&
            Boolean(deviceToken) &&
            Boolean(p.device_token) &&
            p.device_token === deviceToken &&
            isMemberOfPlot(p, actors)
          );
          if (isLead) leadPlotIds.add(p.id);
          const isHelper = (
            p.status === 'dalam_pengiriman' &&
            Boolean(myHelperPlotMap[p.id])
          );
          if (isLead || isHelper) minePlotIds.add(p.id);
          const { device_token, ...safe } = p;
          return {
            ...safe,
            pj_rekomendasi: safe.pj_rekomendasi || '',
            is_lead: isLead,
            is_helper: isHelper,
            is_mine: isLead || isHelper,
            my_join_id: isHelper ? myHelperPlotMap[p.id].id : null,
            my_pending_join_id: myJoinPendingByPlot[p.id]?.id || null,
            helpers: helpersByPlot[p.id] || [],
            pending_joins: p.status === 'dalam_pengiriman' ? (pendingJoinsByPlot[p.id] || 0) : 0,
            pending_requests: pendingMap[p.id] || 0
          };
        });

        // Lindungi no_wa & tempelkan progres loket hanya ke baris parent (parent_item_id === 0)
        const santriTotal = (pickupSummary.santri_putra?.total_qty || 0) + (pickupSummary.santri_putri?.total_qty || 0);
        const santriDiambil = (pickupSummary.santri_putra?.diambil_qty || 0) + (pickupSummary.santri_putri?.diambil_qty || 0);
        const smpTotal = pickupSummary.smp?.total_qty || 0;
        const smpDiambil = pickupSummary.smp?.diambil_qty || 0;
        const poSisaTotal = (pickupSummary.po?.total_qty || 0) + (pickupSummary.sisa_bebas?.total_qty || 0);
        const poSisaDiambil = (pickupSummary.po?.diambil_qty || 0) + (pickupSummary.sisa_bebas?.diambil_qty || 0);

        const allItems = allItemsRaw.map(it => {
          const canSeeWa = adminOk || minePlotIds.has(it.plotting_id);
          const isParent = Number(it.parent_item_id || 0) === 0;
          const n = norm(it.nama);
          let loket_total = 0;
          let loket_diambil = 0;
          if (isParent) {
            if (n === 'santri') {
              loket_total = santriTotal;
              loket_diambil = santriDiambil;
            } else if (n === 'smp') {
              loket_total = smpTotal;
              loket_diambil = smpDiambil;
            } else if (isSisaPoolItem(it)) {
              loket_total = poSisaTotal;
              loket_diambil = poSisaDiambil;
            }
          }
          return {
            ...it,
            no_wa: canSeeWa ? (it.no_wa || '') : '',
            loket_total,
            loket_diambil
          };
        });

        const itemMap = {};
        for (const it of allItems) itemMap[it.id] = it;

        // Masking no_wa di item_requests juga agar tidak bocor ke publik/non-admin
        const allReqs = allReqsRaw.map(r => {
          const src = Number(r.source_item_id || 0) > 0 ? itemMap[Number(r.source_item_id)] : null;
          const canSeeWa = adminOk || minePlotIds.has(r.plotting_id) || (src && minePlotIds.has(src.plotting_id));
          return {
            ...r,
            no_wa: canSeeWa ? (r.no_wa || '') : ''
          };
        });

        const incomingTransfers = allReqs
          .filter(r => {
            if (r.status !== 'pending' || Number(r.source_item_id || 0) <= 0) return false;
            const src = itemMap[Number(r.source_item_id)];
            return src && leadPlotIds.has(src.plotting_id);
          })
          .map(r => {
            const src = itemMap[Number(r.source_item_id)];
            return {
              id: r.id,
              source_item_id: Number(r.source_item_id),
              source_plotting_id: src.plotting_id,
              target_plotting_id: r.plotting_id,
              target_plot_name: plotNameMap[r.plotting_id] || '-',
              nama: src.nama,
              area: src.area || '',
              jumlah: Math.max(0, Number(src.jumlah ?? 0)),
              requested_by: r.requested_by || '-',
              catatan: r.catatan || '',
              created_at: r.created_at || ''
            };
          });

        const visibleJoins = allJoins
          .filter(j => adminOk || leadPlotIds.has(j.plotting_id) || (deviceToken && j.device_token === deviceToken))
          .map(j => ({
            id: j.id,
            plotting_id: j.plotting_id,
            actor_names: j.actor_names,
            kendaraan: j.kendaraan || 'Ikut / Bonceng',
            status: j.status,
            created_at: j.created_at,
            resolved_at: j.resolved_at,
            is_my_request: Boolean(deviceToken && j.device_token === deviceToken)
          }));

        return json({
          ok: true,
          server_time_wib: nowWIB(),
          settings,
          couriers: couriersRes.results || [],
          plottings,
          items: allItems,
          item_requests: allReqs,
          incoming_transfers: incomingTransfers,
          join_requests: visibleJoins,
          pickup_summary: pickupSummary,
          loket_reserved_po_sisa: loketReservedPoSisa,
          sisa_info: sisaInfo
        });
      }

      // POST /api/claim-route
      if (req.method === 'POST' && path === '/api/claim-route') {
        const body = await req.json();
        const plotId = Number(body.plotting_id);
        const deviceToken = String(body.device_token || '').trim();
        const actors = cleanActorArray(body.actor_names);
        const kendaraan = String(body.kendaraan || '').trim();

        if (!plotId || !deviceToken || actors.length === 0) {
          return json({ ok: false, error: 'Nama pengantar, kendaraan, dan plotingan wajib dipilih.' }, 400);
        }

        const plot = await env.DB.prepare(`SELECT * FROM plottings WHERE id = ?`).bind(plotId).first();
        if (!plot) return json({ ok: false, error: 'Plotingan tidak ditemukan.' }, 404);
        if (plot.status === 'selesai') {
          return json({ ok: false, error: 'Plotingan ini sudah selesai.' }, 400);
        }

        if (plot.status === 'dalam_pengiriman') {
          const access = await resolvePlotAccess(env, plot, deviceToken, actors);
          if (access.allowed) {
            return json({ ok: true, plotting_id: plotId, resumed: true, role: access.role });
          }
          return json({ ok: false, error: 'Plotingan ini sedang diantar tim lain. Gunakan tombol "Ajukan Gabung" jika ingin ikut membantu.' }, 409);
        }

        const devActive = await findDeviceActivePlot(env, deviceToken);
        if (devActive) {
          return json({
            ok: false,
            error: `Perangkat ini masih aktif di rute "${devActive.nama_rute}". Akhiri atau keluar dari rute tersebut terlebih dahulu.`
          }, 403);
        }

        const kn = norm(kendaraan);
        if (!kn.includes('motor') && !kn.includes('mobil')) {
          return json({
            ok: false,
            error: 'Untuk membuka rute baru, wajib pilih kendaraan Motor atau Mobil. Pilihan "Ikut / Bonceng" khusus untuk Ajukan Gabung ke rute aktif.'
          }, 400);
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
        const tarif = kn.includes('motor') ? (sMap.tarif_motor || 0) : (sMap.tarif_mobil || 0);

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

      // POST /api/request-join
      if (req.method === 'POST' && path === '/api/request-join') {
        const body = await req.json();
        const plotId = Number(body.plotting_id);
        const deviceToken = String(body.device_token || '').trim();
        const actors = cleanActorArray(body.actor_names);
        const kendaraan = String(body.kendaraan || 'Ikut / Bonceng').trim();

        if (!plotId || !deviceToken || actors.length === 0) {
          return json({ ok: false, error: 'Pilih minimal Pengantar 1 terlebih dahulu.' }, 400);
        }

        const devActive = await findDeviceActivePlot(env, deviceToken);
        if (devActive) {
          return json({
            ok: false,
            error: `Perangkat ini masih aktif di rute "${devActive.nama_rute}". Akhiri atau keluar dari rute tersebut terlebih dahulu.`
          }, 403);
        }

        const plot = await env.DB.prepare(`SELECT * FROM plottings WHERE id = ?`).bind(plotId).first();
        if (!plot || plot.status !== 'dalam_pengiriman') {
          return json({ ok: false, error: 'Plotingan ini tidak sedang dalam pengiriman.' }, 400);
        }

        const existing = await env.DB.prepare(
          `SELECT id FROM join_requests WHERE plotting_id = ? AND device_token = ? AND status = 'pending' LIMIT 1`
        ).bind(plotId, deviceToken).first();
        if (existing) {
          return json({ ok: false, error: 'Pengajuan gabung dari perangkat ini sudah terkirim dan masih menunggu ACC pemegang rute awal.' }, 409);
        }

        const ts = nowWIB();
        await env.DB.prepare(
          `INSERT INTO join_requests (plotting_id, device_token, actor_names, kendaraan, status, created_at)
           VALUES (?, ?, ?, ?, 'pending', ?)`
        ).bind(plotId, deviceToken, actors.join(', '), kendaraan, ts).run();

        return json({ ok: true, created_at: ts });
      }

      // POST /api/cancel-join
      if (req.method === 'POST' && path === '/api/cancel-join') {
        const body = await req.json();
        const id = Number(body.id);
        const deviceToken = String(body.device_token || '').trim();
        const jr = await env.DB.prepare(`SELECT * FROM join_requests WHERE id = ?`).bind(id).first();
        if (!jr || jr.status !== 'pending') {
          return json({ ok: false, error: 'Pengajuan gabung tidak ditemukan atau sudah diproses.' }, 404);
        }
        if (jr.device_token !== deviceToken) {
          return json({ ok: false, error: 'Akses ditolak.' }, 403);
        }
        await env.DB.prepare(`DELETE FROM join_requests WHERE id = ?`).bind(id).run();
        return json({ ok: true });
      }

      // POST /api/decide-join
      if (req.method === 'POST' && path === '/api/decide-join') {
        const body = await req.json();
        const id = Number(body.id);
        const action = String(body.action || '').trim().toLowerCase();
        const deviceToken = String(body.device_token || '').trim();
        const actors = cleanActorArray(body.actor_names);

        if (!['approve', 'reject'].includes(action)) {
          return json({ ok: false, error: 'Aksi tidak valid.' }, 400);
        }

        const jr = await env.DB.prepare(`SELECT * FROM join_requests WHERE id = ?`).bind(id).first();
        if (!jr || jr.status !== 'pending') {
          return json({ ok: false, error: 'Pengajuan gabung tidak ditemukan atau sudah diproses.' }, 404);
        }

        const plot = await env.DB.prepare(`SELECT * FROM plottings WHERE id = ?`).bind(jr.plotting_id).first();
        if (!plot || plot.status !== 'dalam_pengiriman' || plot.device_token !== deviceToken || !isMemberOfPlot(plot, actors)) {
          return json({ ok: false, error: 'Hanya pemegang rute awal yang berhak ACC atau menolak permintaan gabung.' }, 403);
        }

        const ts = nowWIB();
        const newStatus = action === 'approve' ? 'approved' : 'rejected';
        await env.DB.prepare(
          `UPDATE join_requests SET status = ?, resolved_at = ? WHERE id = ?`
        ).bind(newStatus, ts, id).run();

        return json({ ok: true, status: newStatus, actor_names: jr.actor_names });
      }

      // POST /api/leave-join
      if (req.method === 'POST' && path === '/api/leave-join') {
        const body = await req.json();
        const plotId = Number(body.plotting_id);
        const deviceToken = String(body.device_token || '').trim();
        const jr = await env.DB.prepare(
          `SELECT id FROM join_requests WHERE plotting_id = ? AND device_token = ? AND status = 'approved' LIMIT 1`
        ).bind(plotId, deviceToken).first();
        if (!jr) {
          return json({ ok: false, error: 'Perangkat ini tidak terdaftar sebagai anggota gabung pada rute tersebut.' }, 404);
        }
        await env.DB.prepare(
          `UPDATE join_requests SET status = 'left', resolved_at = ? WHERE id = ?`
        ).bind(nowWIB(), jr.id).run();
        return json({ ok: true });
      }

      // POST /api/update-item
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
        const access = await resolvePlotAccess(env, plot, deviceToken, actors);
        if (!access.allowed) {
          return json({ ok: false, error: 'Akses ditolak: rute ini bukan milik perangkat/tim kamu.' }, 403);
        }
        if (Number(item.locked) === 1) {
          return json({ ok: false, error: 'Tujuan ini sudah Terkirim dan terkunci.' }, 409);
        }

        const ts = nowWIB();
        const teamLabel = access.teamLabel;
        const vehLabel = access.kendaraanLabel;
        const currentQty = Math.max(0, Number(item.jumlah ?? 0));

        if (newStatus === 'terkirim' && body.qty !== undefined && body.qty !== null && String(body.qty).trim() !== '') {
          const reqQty = Math.floor(Number(body.qty));
          if (!Number.isFinite(reqQty) || reqQty < 1 || reqQty > currentQty) {
            return json({ ok: false, error: `Jumlah terkirim harus antara 1 sampai ${currentQty}.` }, 400);
          }

          if (reqQty < currentQty) {
            const upd = await env.DB.prepare(
              `UPDATE items SET jumlah = jumlah - ? WHERE id = ? AND status != 'terkirim' AND locked = 0 AND jumlah >= ?`
            ).bind(reqQty, itemId, reqQty).run();

            if (!upd?.meta || Number(upd.meta.changes || 0) === 0) {
              return json({ ok: false, error: 'Jumlah tujuan baru saja berubah oleh HP lain. Silakan segarkan dan coba lagi.' }, 409);
            }

            const remaining = currentQty - reqQty;
            const maxRow = await env.DB.prepare(
              `SELECT COALESCE(MAX(urutan), 0) AS mx FROM items WHERE plotting_id = ?`
            ).bind(item.plotting_id).first();
            const splitName = catatan ? `${item.nama} — ${catatan}` : `${item.nama} (Sebagian)`;

            await env.DB.prepare(
              `INSERT INTO items (plotting_id, urutan, jenis, nama, area, no_wa, jumlah, status, locked, catatan, petugas_nama, kendaraan_nama, waktu_update, dari_sisa, parent_item_id)
               VALUES (?, ?, ?, ?, ?, ?, ?, 'terkirim', 1, ?, ?, ?, ?, ?, ?)`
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
              vehLabel,
              ts,
              Number(item.dari_sisa || 0),
              item.id
            ).run();

            const loketWarning = await getLoketPendingWarning(env, item);
            return json({ ok: true, split: true, taken: reqQty, remaining, waktu_update: ts, auto_finished: false, waiting_acc_count: 0, loket_warning: loketWarning });
          }
        }

        const locked = newStatus === 'terkirim' ? 1 : 0;
        const updFull = await env.DB.prepare(
          `UPDATE items
           SET status = ?, locked = ?, catatan = ?, petugas_nama = ?, kendaraan_nama = ?, waktu_update = ?
           WHERE id = ? AND locked = 0`
        ).bind(newStatus, locked, catatan, teamLabel, vehLabel, ts, itemId).run();

        if (!updFull?.meta || Number(updFull.meta.changes || 0) === 0) {
          return json({ ok: false, error: 'Tujuan ini baru saja diperbarui oleh HP lain. Silakan segarkan.' }, 409);
        }

        let autoInfo = { auto_finished: false, waiting_acc_count: 0 };
        let loketWarning = '';
        if (newStatus === 'terkirim') {
          autoInfo = await tryAutoFinishPlot(env, item.plotting_id);
          loketWarning = await getLoketPendingWarning(env, item);
        }

        return json({ ok: true, split: false, waktu_update: ts, loket_warning: loketWarning, ...autoInfo });
      }

      // POST /api/cancel-delivery
      if (req.method === 'POST' && path === '/api/cancel-delivery') {
        const body = await req.json();
        const itemId = Number(body.id);
        const deviceToken = String(body.device_token || '').trim();
        const actors = cleanActorArray(body.actor_names);

        const item = await env.DB.prepare(`SELECT * FROM items WHERE id = ?`).bind(itemId).first();
        if (!item) return json({ ok: false, error: 'Tujuan tidak ditemukan.' }, 404);

        const plot = await env.DB.prepare(`SELECT * FROM plottings WHERE id = ?`).bind(item.plotting_id).first();
        const access = await resolvePlotAccess(env, plot, deviceToken, actors);
        if (!access.allowed) {
          return json({ ok: false, error: 'Akses ditolak: rute ini tidak aktif di perangkat kamu.' }, 403);
        }

        if (item.status === 'belum') {
          return json({ ok: true, merged: false });
        }

        if (item.status === 'terkirim') {
          if (isLoketProtectedName(item.petugas_nama)) {
            return json({ ok: false, error: 'Item Diambil Sendiri / Loket Pengambilan hanya bisa dibuka oleh Koordinator.' }, 403);
          }
          const updatedMs = parseWIBToMs(item.waktu_update);
          if (!updatedMs || (Date.now() - updatedMs) > 5 * 60 * 1000) {
            return json({ ok: false, error: 'Batas waktu batal (5 menit) sudah lewat. Hubungi Koordinator untuk Buka Kunci.' }, 403);
          }
          if (access.role !== 'lead' && norm(item.petugas_nama) !== norm(access.teamLabel)) {
            return json({ ok: false, error: 'Hanya tim pengirim atau pemegang rute awal yang dapat membatalkan.' }, 403);
          }

          const parentId = Number(item.parent_item_id || 0);
          if (parentId > 0) {
            const parentRow = await env.DB.prepare(
              `SELECT id, status FROM items WHERE id = ?`
            ).bind(parentId).first();
            if (parentRow && parentRow.status !== 'terkirim') {
              await env.DB.batch([
                env.DB.prepare(`UPDATE items SET jumlah = jumlah + ? WHERE id = ?`).bind(Number(item.jumlah || 0), parentId),
                env.DB.prepare(`DELETE FROM items WHERE id = ?`).bind(itemId)
              ]);
              return json({ ok: true, merged: true, restored_qty: Number(item.jumlah || 0) });
            }
          }
        }

        await env.DB.prepare(
          `UPDATE items SET status = 'belum', locked = 0, catatan = '', petugas_nama = '', kendaraan_nama = '', waktu_update = ''
           WHERE id = ?`
        ).bind(itemId).run();

        return json({ ok: true, merged: false });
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
          return json({ ok: false, error: 'Akses ditolak: hanya pemegang rute awal yang bisa mengakhiri rute.' }, 403);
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
        await closePlotJoinRequests(env, plotId);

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
        const sourceItemId = Number(body.source_item_id || 0);

        const plot = await env.DB.prepare(`SELECT * FROM plottings WHERE id = ?`).bind(plotId).first();
        const access = await resolvePlotAccess(env, plot, deviceToken, actors);
        if (!access.allowed) {
          return json({ ok: false, error: 'Akses ditolak: hanya pengantar aktif di rute ini yang dapat mengajukan tujuan.' }, 403);
        }

        const ts = nowWIB();
        const requestedBy = access.teamLabel;

        if (sourceItemId > 0) {
          const src = await env.DB.prepare(`SELECT * FROM items WHERE id = ?`).bind(sourceItemId).first();
          if (!src) return json({ ok: false, error: 'Tujuan asal tidak ditemukan.' }, 404);
          if (isSisaPoolItem(src)) {
            return json({ ok: false, error: 'Stok Sisa Pre-Order hanya boleh dikelola oleh Koordinator.' }, 403);
          }
          if (src.plotting_id === plotId) {
            return json({ ok: false, error: 'Tujuan tersebut sudah berada di plotingan ini.' }, 400);
          }
          if (src.status === 'terkirim') {
            return json({ ok: false, error: 'Tujuan tersebut sudah Terkirim dan tidak bisa diambil.' }, 409);
          }

          const srcPlot = await env.DB.prepare(`SELECT id, nama_rute, status FROM plottings WHERE id = ?`).bind(src.plotting_id).first();
          if (!srcPlot) return json({ ok: false, error: 'Plotingan asal tidak ditemukan.' }, 404);

          if (srcPlot.status !== 'dalam_pengiriman') {
            const maxRow = await env.DB.prepare(
              `SELECT COALESCE(MAX(urutan), 0) AS mx FROM items WHERE plotting_id = ?`
            ).bind(plotId).first();
            const nextUrutan = Number(maxRow?.mx || 0) + 1;
            const newCatatan = appendDeliveredByNote(src.catatan, requestedBy);

            const upd = await env.DB.prepare(
              `UPDATE items SET plotting_id = ?, urutan = ?, catatan = ?
               WHERE id = ? AND status != 'terkirim' AND plotting_id = ?`
            ).bind(plotId, nextUrutan, newCatatan, sourceItemId, src.plotting_id).run();

            if (!upd?.meta || Number(upd.meta.changes || 0) === 0) {
              return json({ ok: false, error: 'Tujuan ini baru saja berubah status oleh tim lain. Silakan segarkan dan coba lagi.' }, 409);
            }

            await tryAutoFinishPlot(env, src.plotting_id);
            return json({
              ok: true,
              mode: 'transferred_direct',
              item_nama: src.nama,
              from_plot: srcPlot.nama_rute,
              jumlah: Math.max(1, Number(src.jumlah || 1))
            });
          }

          const dupReq = await env.DB.prepare(
            `SELECT id FROM item_requests WHERE source_item_id = ? AND plotting_id = ? AND status = 'pending' LIMIT 1`
          ).bind(sourceItemId, plotId).first();
          if (dupReq) {
            return json({ ok: false, error: 'Permintaan untuk tujuan ini sudah dikirim dan sedang menunggu ACC pemegang rute asal.' }, 409);
          }

          const catatan = String(body.catatan || '').trim();
          await env.DB.prepare(
            `INSERT INTO item_requests (plotting_id, jenis, nama, area, no_wa, jumlah, catatan, requested_by, status, created_at, source_item_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
          ).bind(
            plotId,
            src.jenis || 'rumah',
            src.nama,
            src.area || '',
            src.no_wa || '',
            Math.max(1, Number(src.jumlah || 1)),
            catatan,
            requestedBy,
            ts,
            sourceItemId
          ).run();

          return json({
            ok: true,
            mode: 'transfer_pending',
            item_nama: src.nama,
            from_plot: srcPlot.nama_rute,
            created_at: ts
          });
        }

        const jenis = norm(body.jenis) === 'lembaga' ? 'lembaga' : 'rumah';
        const nama = String(body.nama || '').trim();
        const area = String(body.area || '').trim();
        const no_wa = String(body.no_wa || '').trim();
        const jumlah = Math.max(1, Number(body.jumlah || 1));
        const catatan = String(body.catatan || '').trim();

        if (!plotId || !nama) {
          return json({ ok: false, error: 'Plotingan dan nama tujuan wajib diisi.' }, 400);
        }

        await env.DB.prepare(
          `INSERT INTO item_requests (plotting_id, jenis, nama, area, no_wa, jumlah, catatan, requested_by, status, created_at, source_item_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, 0)`
        ).bind(plotId, jenis, nama, area, no_wa, jumlah, catatan, requestedBy, ts).run();

        return json({ ok: true, mode: 'new', created_at: ts });
      }

      // POST /api/decide-transfer
      if (req.method === 'POST' && path === '/api/decide-transfer') {
        const body = await req.json();
        const reqId = Number(body.id);
        const action = String(body.action || '').trim().toLowerCase();
        const deviceToken = String(body.device_token || '').trim();
        const actors = cleanActorArray(body.actor_names);

        if (!['approve', 'reject'].includes(action)) {
          return json({ ok: false, error: 'Aksi tidak valid.' }, 400);
        }

        const rRow = await env.DB.prepare(`SELECT * FROM item_requests WHERE id = ?`).bind(reqId).first();
        if (!rRow || rRow.status !== 'pending' || Number(rRow.source_item_id || 0) <= 0) {
          return json({ ok: false, error: 'Permintaan pindah tidak ditemukan atau sudah diproses.' }, 404);
        }

        const src = await env.DB.prepare(`SELECT * FROM items WHERE id = ?`).bind(Number(rRow.source_item_id)).first();
        if (!src) {
          await env.DB.prepare(
            `UPDATE item_requests SET status = 'rejected', admin_note = 'Tujuan asal sudah dihapus', resolved_at = ? WHERE id = ?`
          ).bind(nowWIB(), reqId).run();
          return json({ ok: false, error: 'Tujuan asal sudah dihapus.' }, 404);
        }

        const srcPlot = await env.DB.prepare(`SELECT * FROM plottings WHERE id = ?`).bind(src.plotting_id).first();
        if (!srcPlot || srcPlot.status !== 'dalam_pengiriman' || srcPlot.device_token !== deviceToken || !isMemberOfPlot(srcPlot, actors)) {
          return json({ ok: false, error: 'Hanya pemegang rute asal yang berhak ACC atau menolak permintaan pindah ini.' }, 403);
        }

        const ts = nowWIB();
        if (action === 'reject') {
          await env.DB.prepare(
            `UPDATE item_requests SET status = 'rejected', admin_note = 'Ditolak oleh tim rute asal', resolved_at = ? WHERE id = ?`
          ).bind(ts, reqId).run();
          return json({ ok: true, status: 'rejected', item_nama: src.nama, requested_by: rRow.requested_by });
        }

        if (src.status === 'terkirim') {
          await env.DB.prepare(
            `UPDATE item_requests SET status = 'rejected', admin_note = 'Tujuan sudah Terkirim oleh tim asal', resolved_at = ? WHERE id = ?`
          ).bind(ts, reqId).run();
          return json({ ok: false, error: `Tujuan "${src.nama}" sudah Terkirim sehingga tidak bisa dipindahkan. Permintaan otomatis ditutup.` }, 409);
        }

        const maxRow = await env.DB.prepare(
          `SELECT COALESCE(MAX(urutan), 0) AS mx FROM items WHERE plotting_id = ?`
        ).bind(rRow.plotting_id).first();
        const nextUrutan = Number(maxRow?.mx || 0) + 1;
        const newCatatan = appendDeliveredByNote(src.catatan, rRow.requested_by || 'Tim lain');

        const upd = await env.DB.prepare(
          `UPDATE items SET plotting_id = ?, urutan = ?, catatan = ?
           WHERE id = ? AND status != 'terkirim' AND plotting_id = ?`
        ).bind(rRow.plotting_id, nextUrutan, newCatatan, src.id, src.plotting_id).run();

        if (!upd?.meta || Number(upd.meta.changes || 0) === 0) {
          return json({ ok: false, error: 'Status tujuan baru saja berubah. Silakan segarkan dan coba lagi.' }, 409);
        }

        await env.DB.batch([
          env.DB.prepare(`UPDATE item_requests SET status = 'approved', resolved_at = ? WHERE id = ?`).bind(ts, reqId),
          env.DB.prepare(`UPDATE plottings SET status = 'belum_tuntas', waktu_selesai = '' WHERE id = ? AND status = 'selesai'`).bind(rRow.plotting_id)
        ]);

        const autoInfo = await tryAutoFinishPlot(env, src.plotting_id);
        return json({ ok: true, status: 'approved', item_nama: src.nama, requested_by: rRow.requested_by, ...autoInfo });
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
        const access = await resolvePlotAccess(env, plot, deviceToken, actors);
        if (!access.allowed) {
          return json({ ok: false, error: 'Akses ditolak.' }, 403);
        }

        await env.DB.prepare(`DELETE FROM item_requests WHERE id = ?`).bind(reqId).run();
        const autoInfo = await tryAutoFinishPlot(env, rRow.plotting_id);
        return json({ ok: true, ...autoInfo });
      }

      // ===== SINKRONISASI WEB PO EKSTERNAL (order-kalender -> tab PO) =====
      if (req.method === 'POST' && path === '/api/pickups/sync-po') {
        const expectedSecret = String(env.PO_SYNC_SECRET || '').trim();
        if (!expectedSecret) {
          return json({ ok: false, error: 'PO_SYNC_SECRET belum diatur di Cloudflare Pages.' }, 503);
        }
        const sentSecret = String(req.headers.get('X-Sync-Secret') || '').trim();
        if (!sentSecret || sentSecret !== expectedSecret) {
          return json({ ok: false, error: 'Secret sinkronisasi tidak valid.' }, 401);
        }

        const body = await req.json().catch(() => ({}));
        const externalRef = String(body.external_ref || '').trim();
        const source = String(body.source || 'web_po').trim() || 'web_po';
        const nama = String(body.nama || '').trim();
        const kelompok = String(body.kelompok || 'Web Order').trim();
        const qty = Math.max(1, Math.floor(Number(body.qty || 1)));
        const paymentStatus = ['lunas', 'belum_lunas', 'cod'].includes(body.payment_status)
          ? body.payment_status : 'belum_lunas';
        const catatan = String(body.catatan || '').trim();

        if (!externalRef || !nama) {
          return json({ ok: false, error: 'external_ref dan nama wajib diisi.' }, 400);
        }

        const existing = await env.DB.prepare(
          `SELECT id, kategori, nama, kelompok, jumlah, qty_diambil, status, payment_status, source, external_ref, catatan
           FROM pickup_entries
           WHERE kategori = 'po' AND external_ref = ?
           LIMIT 1`
        ).bind(externalRef).first();

        if (existing) {
          return json({ ok: true, duplicate: true, item: existing });
        }

        const now = new Date().toISOString();
        const ins = await env.DB.prepare(
          `INSERT INTO pickup_entries
            (parent_item_id, kategori, nama, kelompok, jumlah, qty_diambil, status, payment_status, source, external_ref, catatan, created_at, updated_at)
           VALUES (0, 'po', ?, ?, ?, 0, 'belum', ?, ?, ?, ?, ?, ?)`
        ).bind(nama, kelompok, qty, paymentStatus, source, externalRef, catatan, now, now).run();

        const item = await env.DB.prepare(`SELECT * FROM pickup_entries WHERE id = ?`).bind(ins.meta?.last_row_id).first();
        await logPickupEvent(env, {
          entry_id: item?.id || 0,
          kategori: 'po',
          aksi: 'tambah',
          nama,
          kelompok,
          qty,
          payment_status: paymentStatus,
          catatan: catatan || `Order ${externalRef}`,
          petugas: 'Web PO',
          role: 'sistem'
        });

        const santriSync = await syncPickupCategoryToItems(env, 'po');
        const sisaInfo = await getSisaPoolInfo(env);
        return json({ ok: true, duplicate: false, item, sisa_info: sisaInfo, santri_sync: santriSync });
      }

      // ===== LOKET PENGAMBILAN (/ambil.html) =====
      if (path.startsWith('/api/pickups')) {
        const auth = resolveLoketAuth(req, env);
        if (auth.misconfigured) {
          return json({ ok: false, error: 'ADMIN_PIN atau LOKET_PIN belum diatur di Cloudflare Workers.' }, 503);
        }
        if (!auth.ok) {
          return json({ ok: false, error: 'PIN salah.' }, 401);
        }

        if (req.method === 'GET' && path === '/api/pickups') {
          const kategori = (url.searchParams.get('kategori') || '').trim();
          if (!PICKUP_CATEGORIES.has(kategori)) return json({ ok: false, error: 'Kategori tidak valid.' }, 400);
          const res = await env.DB.prepare(
            `SELECT id, parent_item_id, kategori, nama, kelompok, jumlah, qty_diambil, status,
                    payment_status, source, external_ref, catatan, diambil_oleh, diambil_at, updated_at
             FROM pickup_entries
             WHERE kategori = ?
             ORDER BY status ASC, kelompok ASC, nama ASC`
          ).bind(kategori).all();
          const sisaInfo = (kategori === 'po' || kategori === 'sisa_bebas') ? await getSisaPoolInfo(env) : null;
          return json({ ok: true, role: auth.role, items: res.results || [], sisa_info: sisaInfo });
        }

        if (req.method === 'GET' && path === '/api/pickups/logs') {
          await ensurePickupLogsTable(env);
          const kategori = String(url.searchParams.get('kategori') || '').trim();
          const petugas = String(url.searchParams.get('petugas') || '').trim();
          const aksi = String(url.searchParams.get('aksi') || '').trim();
          const tanggal = String(url.searchParams.get('tanggal') || '').trim();
          const q = norm(url.searchParams.get('q') || '');
          const parsedLimit = Number(url.searchParams.get('limit') || 200);
          const limit = Math.min(500, Math.max(10, Number.isFinite(parsedLimit) ? Math.floor(parsedLimit) : 200));

          const wheres = [];
          const binds = [];
          if (auth.role !== 'admin') {
            wheres.push(`aksi NOT IN ('hapus', 'hapus_massal', 'import_csv')`);
          }
          if (kategori && PICKUP_CATEGORIES.has(kategori)) {
            wheres.push('kategori = ?');
            binds.push(kategori);
          }
          if (petugas) {
            wheres.push('LOWER(TRIM(petugas)) = ?');
            binds.push(norm(petugas));
          }
          if (aksi) {
            wheres.push('aksi = ?');
            binds.push(aksi);
          }
          if (tanggal && /^\d{4}-\d{2}-\d{2}$/.test(tanggal)) {
            wheres.push('waktu_wib LIKE ?');
            binds.push(tanggal + '%');
          }
          if (q) {
            wheres.push('(LOWER(nama) LIKE ? OR LOWER(kelompok) LIKE ? OR LOWER(petugas) LIKE ? OR LOWER(catatan) LIKE ?)');
            const like = '%' + q + '%';
            binds.push(like, like, like, like);
          }
          const whereSql = wheres.length ? ('WHERE ' + wheres.join(' AND ')) : '';
          const res = await env.DB.prepare(
            `SELECT * FROM pickup_logs ${whereSql} ORDER BY id DESC LIMIT ?`
          ).bind(...binds, limit).all();
          const petugasRes = await env.DB.prepare(
            `SELECT DISTINCT petugas FROM pickup_logs WHERE TRIM(petugas) != '' ORDER BY petugas ASC`
          ).all();
          return json({
            ok: true,
            role: auth.role,
            logs: res.results || [],
            petugas_list: (petugasRes.results || []).map(r => r.petugas).filter(Boolean)
          });
        }

        if (req.method === 'POST' && path === '/api/pickups/mark') {
          const body = await req.json().catch(() => ({}));
          const id = Number(body.id) || 0;
          const action = String(body.action || '');
          const rawPetugas = String(body.petugas || '').trim();
          const petugas = rawPetugas || (auth.role === 'admin' ? 'Koordinator' : 'Loket');
          const hasExpected = body.expected_qty_diambil !== undefined && body.expected_qty_diambil !== null && String(body.expected_qty_diambil).trim() !== '';
          const expectedQty = hasExpected ? Number(body.expected_qty_diambil) : NaN;
          const qtyAdd = Math.max(0, Math.floor(Number(body.qty_add) || 0));

          if (!id || !['ambil', 'sebagian', 'batal'].includes(action)) {
            return json({ ok: false, error: 'Parameter tidak valid.' }, 400);
          }
          const cur = await env.DB.prepare(`SELECT * FROM pickup_entries WHERE id = ?`).bind(id).first();
          if (!cur) return json({ ok: false, error: 'Data tidak ditemukan.' }, 404);

          if (action === 'sebagian' && cur.kategori === 'smp') {
            return json({ ok: false, error: 'Kategori SMP tidak menggunakan Ambil Sebagian.' }, 400);
          }

          const curQty = Number(cur.qty_diambil) || 0;
          if (hasExpected && Number.isFinite(expectedQty) && curQty !== expectedQty) {
            const jam = cur.diambil_at
              ? new Intl.DateTimeFormat('id-ID', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(cur.diambil_at)) + ' WIB'
              : '';
            return json({
              ok: false,
              error: `Sudah diperbarui oleh ${cur.diambil_oleh || 'petugas lain'}${jam ? ' pukul ' + jam : ''}.`,
              item: cur
            }, 409);
          }

          if (action === 'batal' && auth.role !== 'admin') {
            if (!rawPetugas) {
              return json({ ok: false, error: 'Nama petugas jaga wajib diisi untuk membatalkan.' }, 400);
            }
            const takenMs = cur.diambil_at ? Date.parse(cur.diambil_at) : 0;
            if (cur.diambil_oleh && norm(cur.diambil_oleh) !== norm(rawPetugas)) {
              return json({
                ok: false,
                error: `Hanya "${cur.diambil_oleh}" atau Koordinator yang dapat membatalkan pengambilan ini.`
              }, 403);
            }
            if (!takenMs || (Date.now() - takenMs) > 10 * 60 * 1000) {
              return json({
                ok: false,
                error: 'Batas waktu batal petugas (10 menit) sudah lewat. Hubungi Koordinator untuk membatalkan.'
              }, 403);
            }
          }

          const jumlah = Math.max(0, Number(cur.jumlah ?? 0));
          if (action === 'sebagian') {
            if (curQty >= jumlah) {
              return json({ ok: false, error: 'Data ini sudah diambil seluruhnya.' }, 409);
            }
            if (qtyAdd < 1) {
              return json({ ok: false, error: 'Jumlah ambil sebagian minimal 1 pcs.' }, 400);
            }
          }

          const now = new Date().toISOString();
          let nextQty = curQty;
          let nextStatus = cur.status;
          let nextBy = petugas;
          let nextAt = now;

          if (action === 'ambil') {
            nextQty = jumlah;
            nextStatus = 'diambil';
          } else if (action === 'sebagian') {
            nextQty = Math.min(jumlah, curQty + qtyAdd);
            nextStatus = nextQty >= jumlah ? 'diambil' : 'sebagian';
          } else {
            nextQty = 0;
            nextStatus = 'belum';
            nextBy = '';
            nextAt = null;
          }

          const upd = await env.DB.prepare(
            `UPDATE pickup_entries
             SET qty_diambil = ?, status = ?, diambil_oleh = ?, diambil_at = ?, updated_at = ?
             WHERE id = ? AND qty_diambil = ?`
          ).bind(nextQty, nextStatus, nextBy, nextAt, now, id, curQty).run();

          if (!upd.meta?.changes) {
            const latest = await env.DB.prepare(`SELECT * FROM pickup_entries WHERE id = ?`).bind(id).first();
            return json({
              ok: false,
              error: `Data baru saja diubah oleh ${latest?.diambil_oleh || 'petugas lain'}. Silakan cek ulang.`,
              item: latest
            }, 409);
          }

          const item = await env.DB.prepare(`SELECT * FROM pickup_entries WHERE id = ?`).bind(id).first();
          const logQty = action === 'batal' ? -curQty : Math.max(0, nextQty - curQty);
          await logPickupEvent(env, {
            entry_id: id,
            kategori: item?.kategori || cur.kategori,
            aksi: action,
            nama: item?.nama || cur.nama,
            kelompok: item?.kelompok || cur.kelompok,
            qty: logQty,
            payment_status: item?.payment_status || cur.payment_status || '',
            catatan: action === 'batal' ? `Batal (sebelumnya oleh ${cur.diambil_oleh || '-'})` : (item?.catatan || ''),
            petugas,
            role: auth.role
          });
          const santriSync = await syncPickupCategoryToItems(env, item?.kategori);
          const sisaInfo = (item?.kategori === 'po' || item?.kategori === 'sisa_bebas') ? await getSisaPoolInfo(env) : null;
          return json({ ok: true, item, sisa_info: sisaInfo, santri_sync: santriSync });
        }

        if (req.method === 'POST' && path === '/api/pickups/add') {
          const body = await req.json().catch(() => ({}));
          const kategori = String(body.kategori || '').trim();
          const nama = String(body.nama || '').trim();
          const kelompok = String(body.kelompok || '').trim();
          const defaultQty = isSantriOrSmpCat(kategori) ? 3 : 1;
          const jumlahRaw = body.jumlah === undefined || body.jumlah === null || String(body.jumlah).trim() === '' ? '' : String(body.jumlah).trim();
          const jumlah = jumlahRaw === '' ? defaultQty : Math.max(1, Math.floor(Number(jumlahRaw) || defaultQty));
          const defaultPay = isSantriOrSmpCat(kategori) ? 'belum_lunas' : 'lunas';
          const paymentStatus = ['lunas', 'belum_lunas', 'cod'].includes(body.payment_status)
            ? body.payment_status : defaultPay;
          const catatan = String(body.catatan || '').trim();
          const parentItemId = Number(body.parent_item_id) || 0;
          const allowOverride = auth.role === 'admin' && Boolean(body.override);

          if (!PICKUP_CATEGORIES.has(kategori) || !nama) {
            return json({ ok: false, error: 'Kategori dan nama wajib diisi.' }, 400);
          }

          if ((kategori === 'sisa_bebas' || kategori === 'po') && !allowOverride) {
            const si = await getSisaPoolInfo(env);
            if (jumlah > si.remaining) {
              const label = kategori === 'po' ? 'PO' : 'Sisa Bebas';
              return json({
                ok: false,
                error: `Kuota ${label} tidak cukup (tersisa ${si.remaining} pcs dari pool Pre-Order ${si.pool_total} pcs).`
              }, 400);
            }
          }

          const now = new Date().toISOString();
          const ins = await env.DB.prepare(
            `INSERT INTO pickup_entries
              (parent_item_id, kategori, nama, kelompok, jumlah, qty_diambil, status, payment_status, source, external_ref, catatan, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 0, 'belum', ?, 'lokal', '', ?, ?, ?)`
          ).bind(parentItemId, kategori, nama, kelompok, jumlah, paymentStatus, catatan, now, now).run();

          const item = await env.DB.prepare(`SELECT * FROM pickup_entries WHERE id = ?`).bind(ins.meta?.last_row_id).first();
          await logPickupEvent(env, {
            entry_id: item?.id || 0,
            kategori,
            aksi: 'tambah',
            nama,
            kelompok,
            qty: jumlah,
            payment_status: paymentStatus,
            catatan,
            petugas: String(body.petugas || '').trim() || (auth.role === 'admin' ? 'Koordinator' : 'Loket'),
            role: auth.role
          });
          const santriSync = await syncPickupCategoryToItems(env, kategori);
          const sisaInfo = (kategori === 'po' || kategori === 'sisa_bebas') ? await getSisaPoolInfo(env) : null;
          return json({ ok: true, item, sisa_info: sisaInfo, santri_sync: santriSync });
        }

        if (req.method === 'POST' && path === '/api/pickups/edit') {
          if (auth.role !== 'admin') return json({ ok: false, error: 'Khusus Koordinator.' }, 403);
          const body = await req.json().catch(() => ({}));
          const id = Number(body.id) || 0;
          const nama = String(body.nama || '').trim();
          const kelompok = String(body.kelompok || '').trim();
          const jumlah = Math.max(1, Math.floor(Number(body.jumlah) || 1));
          const paymentStatus = ['lunas', 'belum_lunas', 'cod'].includes(body.payment_status)
            ? body.payment_status : 'lunas';
          const catatan = String(body.catatan || '').trim();
          const allowOverride = Boolean(body.override);

          if (!id || !nama) return json({ ok: false, error: 'ID dan nama wajib diisi.' }, 400);
          const cur = await env.DB.prepare(`SELECT * FROM pickup_entries WHERE id = ?`).bind(id).first();
          if (!cur) return json({ ok: false, error: 'Data tidak ditemukan.' }, 404);

          const delta = jumlah - Number(cur.jumlah || 0);
          if ((cur.kategori === 'sisa_bebas' || cur.kategori === 'po') && delta > 0 && !allowOverride) {
            const si = await getSisaPoolInfo(env);
            if (delta > si.remaining) {
              const label = cur.kategori === 'po' ? 'PO' : 'Sisa Bebas';
              return json({
                ok: false,
                error: `Penambahan +${delta} pcs melebihi kuota ${label} yang tersisa (${si.remaining} pcs).`
              }, 400);
            }
          }

          const nextQty = Math.min(jumlah, Number(cur.qty_diambil) || 0);
          const nextStatus = nextQty <= 0 ? 'belum' : nextQty >= jumlah ? 'diambil' : 'sebagian';
          const now = new Date().toISOString();

          await env.DB.prepare(
            `UPDATE pickup_entries
             SET nama = ?, kelompok = ?, jumlah = ?, qty_diambil = ?, status = ?, payment_status = ?, catatan = ?, updated_at = ?
             WHERE id = ?`
          ).bind(nama, kelompok, jumlah, nextQty, nextStatus, paymentStatus, catatan, now, id).run();

          const item = await env.DB.prepare(`SELECT * FROM pickup_entries WHERE id = ?`).bind(id).first();
          await logPickupEvent(env, {
            entry_id: id,
            kategori: item?.kategori || '',
            aksi: 'edit',
            nama,
            kelompok,
            qty: jumlah,
            payment_status: paymentStatus,
            catatan,
            petugas: String(body.petugas || '').trim() || (auth.role === 'admin' ? 'Koordinator' : 'Loket'),
            role: auth.role
          });
          const santriSync = await syncPickupCategoryToItems(env, item?.kategori);
          const sisaInfo = (item?.kategori === 'po' || item?.kategori === 'sisa_bebas') ? await getSisaPoolInfo(env) : null;
          return json({ ok: true, item, sisa_info: sisaInfo, santri_sync: santriSync });
        }

        if (req.method === 'POST' && path === '/api/pickups/delete') {
          if (auth.role !== 'admin') return json({ ok: false, error: 'Khusus Koordinator.' }, 403);
          const body = await req.json().catch(() => ({}));
          const id = Number(body.id) || 0;
          if (!id) return json({ ok: false, error: 'ID wajib diisi.' }, 400);
          const cur = await env.DB.prepare(`SELECT * FROM pickup_entries WHERE id = ?`).bind(id).first();
          if (!cur) return json({ ok: false, error: 'Data tidak ditemukan.' }, 404);

          await env.DB.prepare(`DELETE FROM pickup_entries WHERE id = ?`).bind(id).run();
          await logPickupEvent(env, {
            entry_id: id,
            kategori: cur.kategori,
            aksi: 'hapus',
            nama: cur.nama,
            kelompok: cur.kelompok,
            qty: Number(cur.jumlah || 0),
            payment_status: cur.payment_status || '',
            catatan: cur.catatan || '',
            petugas: String(body.petugas || '').trim() || 'Koordinator',
            role: auth.role
          });
          const santriSync = await syncPickupCategoryToItems(env, cur.kategori);
          const sisaInfo = (cur.kategori === 'po' || cur.kategori === 'sisa_bebas') ? await getSisaPoolInfo(env) : null;
          return json({ ok: true, sisa_info: sisaInfo, santri_sync: santriSync });
        }

        if (req.method === 'POST' && path === '/api/pickups/import-csv') {
          if (auth.role !== 'admin') return json({ ok: false, error: 'Khusus Koordinator.' }, 403);
          const body = await req.json().catch(() => ({}));
          const kategori = String(body.kategori || '').trim();
          const raw = String(body.text || '').trim();

          if (!PICKUP_CATEGORIES.has(kategori)) return json({ ok: false, error: 'Kategori tidak valid.' }, 400);
          if (!raw) return json({ ok: false, error: 'Data CSV kosong.' }, 400);

          const existingRes = await env.DB.prepare(
            `SELECT nama, kelompok FROM pickup_entries WHERE kategori = ?`
          ).bind(kategori).all();
          const seenKeys = new Set(
            (existingRes.results || []).map(r => `${norm(r.nama)}|${norm(r.kelompok)}`)
          );

          const delimiter = detectDelimiter(raw);
          const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
          if (lines.length === 0) return json({ ok: false, error: 'Tidak ada baris data.' }, 400);

          const firstCols = parseCSVLine(lines[0], delimiter).map(norm);
          const hasHeader = firstCols.some(c => c.includes('nama') || c.includes('santri') || c.includes('kamar') || c.includes('kelas'));
          const startIdx = hasHeader ? 1 : 0;
          const now = new Date().toISOString();

          const stmts = [];
          let skippedDuplicates = 0;
          let addedQty = 0;
          for (let i = startIdx; i < lines.length; i++) {
            const cols = parseCSVLine(lines[i], delimiter);
            const nama = (cols[0] || '').trim();
            const kelompok = (cols[1] || '').trim();
            const defaultQty = isSantriOrSmpCat(kategori) ? 3 : 1;
            const jRaw = String(cols[2] ?? '').trim();
            const jumlah = jRaw === '' ? defaultQty : Math.max(1, Math.floor(Number(jRaw) || defaultQty));
            const pCol = String(cols[3] ?? '').trim();
            const payRaw = norm(pCol);
            const paymentStatus = pCol === ''
              ? (isSantriOrSmpCat(kategori) ? 'belum_lunas' : 'lunas')
              : payRaw.includes('cod')
                ? 'cod'
                : payRaw.includes('belum')
                  ? 'belum_lunas'
                  : 'lunas';
            const catatan = (cols[4] || '').trim();
            if (!nama) continue;

            const dupKey = `${norm(nama)}|${norm(kelompok)}`;
            if (seenKeys.has(dupKey)) {
              skippedDuplicates++;
              continue;
            }
            seenKeys.add(dupKey);
            addedQty += jumlah;

            stmts.push(
              env.DB.prepare(
                `INSERT INTO pickup_entries
                  (parent_item_id, kategori, nama, kelompok, jumlah, qty_diambil, status, payment_status, source, external_ref, catatan, created_at, updated_at)
                 VALUES (0, ?, ?, ?, ?, 0, 'belum', ?, 'csv', '', ?, ?, ?)`
              ).bind(kategori, nama, kelompok, jumlah, paymentStatus, catatan, now, now)
            );
          }

          if (stmts.length === 0) {
            return json({
              ok: false,
              error: skippedDuplicates > 0
                ? `Semua ${skippedDuplicates} data sudah ada (duplikat dilewati).`
                : 'Tidak ada baris valid. Format: nama, kamar/kelas, jumlah, status_bayar, catatan'
            }, 400);
          }

          for (let i = 0; i < stmts.length; i += 100) {
            await env.DB.batch(stmts.slice(i, i + 100));
          }

          await logPickupEvent(env, {
            entry_id: 0,
            kategori,
            aksi: 'import_csv',
            nama: `Impor CSV ${stmts.length} data`,
            kelompok: '',
            qty: addedQty,
            payment_status: '',
            catatan: skippedDuplicates > 0 ? `Lewati ${skippedDuplicates} duplikat` : '',
            petugas: String(body.petugas || '').trim() || 'Koordinator',
            role: auth.role
          });

          const santriSync = await syncPickupCategoryToItems(env, kategori);
          const sisaInfo = (kategori === 'po' || kategori === 'sisa_bebas') ? await getSisaPoolInfo(env) : null;
          let quotaWarning = '';
          if (sisaInfo && (kategori === 'sisa_bebas' || kategori === 'po') && sisaInfo.po_total + sisaInfo.sisa_used > sisaInfo.pool_total) {
            quotaWarning = `Perhatian: total PO + Sisa Bebas (${sisaInfo.po_total + sisaInfo.sisa_used}) melebihi kuota induk Pre-Order (${sisaInfo.pool_total}).`;
          }
          return json({ ok: true, imported: stmts.length, added_qty: addedQty, skipped_duplicates: skippedDuplicates, quota_warning: quotaWarning, sisa_info: sisaInfo, santri_sync: santriSync });
        }

        if (req.method === 'POST' && path === '/api/pickups/clear-category') {
          if (auth.role !== 'admin') return json({ ok: false, error: 'Khusus Koordinator.' }, 403);
          const body = await req.json().catch(() => ({}));
          const kategori = String(body.kategori || '').trim();
          if (!PICKUP_CATEGORIES.has(kategori)) return json({ ok: false, error: 'Kategori tidak valid.' }, 400);
          if (String(body.confirm || '').trim() !== 'HAPUS') {
            return json({ ok: false, error: 'Konfirmasi HAPUS tidak sesuai.' }, 400);
          }
          const del = await env.DB.prepare(`DELETE FROM pickup_entries WHERE kategori = ?`).bind(kategori).run();
          await logPickupEvent(env, {
            entry_id: 0,
            kategori,
            aksi: 'hapus_massal',
            nama: `Reset tab ${kategori}`,
            kelompok: '',
            qty: Number(del.meta?.changes || 0),
            payment_status: '',
            catatan: `Hapus ${Number(del.meta?.changes || 0)} data`,
            petugas: String(body.petugas || '').trim() || 'Koordinator',
            role: auth.role
          });
          const santriSync = await syncPickupCategoryToItems(env, kategori);
          const sisaInfo = (kategori === 'po' || kategori === 'sisa_bebas') ? await getSisaPoolInfo(env) : null;
          return json({ ok: true, deleted: Number(del.meta?.changes || 0), sisa_info: sisaInfo, santri_sync: santriSync });
        }

        return json({ ok: false, error: 'Endpoint loket tidak ditemukan.' }, 404);
      }

      // ===== ADMIN / KOORDINATOR ROUTES =====
      if (path.startsWith('/api/admin/')) {
        if (!String(env.ADMIN_PIN || '').trim()) {
          return json({ ok: false, error: 'ADMIN_PIN belum diatur di Cloudflare Workers.' }, 503);
        }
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
          const id = Number(b.id);
          await env.DB.batch([
            env.DB.prepare(`DELETE FROM join_requests WHERE plotting_id = ?`).bind(id),
            env.DB.prepare(`DELETE FROM plottings WHERE id = ?`).bind(id)
          ]);
          return json({ ok: true });
        }

        if (req.method === 'POST' && path === '/api/admin/reset-data') {
          const b = await req.json();
          if (String(b.confirm || '').trim() !== 'RESET') {
            return json({ ok: false, error: 'Konfirmasi RESET tidak sesuai.' }, 400);
          }
          await env.DB.batch([
            env.DB.prepare(`DELETE FROM join_requests`),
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
          await closePlotJoinRequests(env, id);
          return json({ ok: true, status: nextStatus });
        }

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

          try {
            const maxRow = await env.DB.prepare(`SELECT COALESCE(MAX(urutan), 0) AS mx FROM items WHERE plotting_id = ?`).bind(plotId).first();
            await env.DB.batch([
              env.DB.prepare(
                `INSERT INTO items (plotting_id, urutan, jenis, nama, area, no_wa, jumlah, status, locked, catatan, dari_sisa, parent_item_id)
                 VALUES (?, ?, ?, ?, ?, ?, ?, 'belum', 0, ?, ?, 0)`
              ).bind(plotId, Number(maxRow?.mx || 0) + 1, jenis, nama, area, no_wa, jumlah, catatan, potongSisa ? 1 : 0),
              env.DB.prepare(
                `UPDATE plottings SET status = 'belum_tuntas', waktu_selesai = '' WHERE id = ? AND status = 'selesai'`
              ).bind(plotId)
            ]);
          } catch (insertErr) {
            if (sisaInfo) await restoreToSisaPool(env, jumlah);
            throw insertErr;
          }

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

          const oldItem = await env.DB.prepare(`SELECT jumlah, dari_sisa, nama, area, parent_item_id FROM items WHERE id = ?`).bind(id).first();
          if (!oldItem) return json({ ok: false, error: 'Tujuan tidak ditemukan.' }, 404);

          let sisaDiffNote = '';
          const diff = jumlah - Number(oldItem.jumlah || 0);
          if (diff !== 0 && Number(oldItem.dari_sisa) === 1) {
            if (diff > 0) {
              const ded = await deductFromSisaPool(env, diff);
              if (!ded.ok) return json({ ok: false, error: ded.error }, ded.status || 409);
              sisaDiffNote = `Otomatis memotong ${diff} pcs dari Sisa Pre-Order (sisa: ${ded.sisa_after}).`;
            } else {
              const resPool = await restoreToSisaPool(env, Math.abs(diff));
              sisaDiffNote = `Otomatis mengembalikan ${Math.abs(diff)} pcs ke Sisa Pre-Order (sisa: ${resPool.sisa_after}).`;
            }
          } else if (diff !== 0) {
            const sign = diff > 0 ? `+${diff}` : `${diff}`;
            sisaDiffNote = `Jumlah berubah ${sign} pcs — cek sisa Pre-Order jika total harus tetap 1.500.`;
          }

          await env.DB.prepare(
            `UPDATE items SET jenis = ?, nama = ?, area = ?, no_wa = ?, jumlah = ?, catatan = ? WHERE id = ?`
          ).bind(jenis, nama, area, no_wa, jumlah, catatan, id).run();

          return json({ ok: true, sisa_diff_note: sisaDiffNote });
        }

        if (req.method === 'POST' && path === '/api/admin/delete-item') {
          const b = await req.json();
          const id = Number(b.id);
          const kembalikanSisa = Boolean(b.kembalikan_sisa);
          const item = await env.DB.prepare(`SELECT plotting_id, nama, area, jumlah, status, dari_sisa, parent_item_id FROM items WHERE id = ?`).bind(id).first();
          if (!item) return json({ ok: false, error: 'Tujuan tidak ditemukan.' }, 404);

          const hasChild = await env.DB.prepare(`SELECT id FROM items WHERE parent_item_id = ? LIMIT 1`).bind(id).first();
          if (hasChild) {
            return json({
              ok: false,
              error: 'Tidak bisa menghapus baris induk karena masih memiliki pecahan/child (Diambil di Loket / Sebagian). Hapus atau batalkan child terlebih dahulu.'
            }, 409);
          }

          await env.DB.prepare(`DELETE FROM items WHERE id = ?`).bind(id).run();

          let restoreInfo = { restored: false, restored_qty: 0, sisa_after: null };
          if (kembalikanSisa && Number(item.dari_sisa) === 1 && Number(item.jumlah || 0) > 0) {
            restoreInfo = await restoreToSisaPool(env, Math.floor(Number(item.jumlah)));
          }

          if (norm(item.nama).startsWith('santri')) await syncSantriToItems(env);
          else if (norm(item.nama).startsWith('smp')) await syncSmpToItems(env);
          else if (isSisaPoolItem(item)) await syncPoSisaToItems(env);

          if (item?.plotting_id) {
            await tryAutoFinishPlot(env, item.plotting_id);
          }
          return json({ ok: true, ...restoreInfo });
        }

        if (req.method === 'POST' && path === '/api/admin/unlock-item') {
          const b = await req.json();
          const id = Number(b.id);
          const item = await env.DB.prepare(
            `SELECT id, plotting_id, nama, jumlah, status, petugas_nama, COALESCE(parent_item_id, 0) AS parent_item_id
             FROM items WHERE id = ?`
          ).bind(id).first();
          if (!item) return json({ ok: false, error: 'Tujuan tidak ditemukan.' }, 404);

          if (String(item.petugas_nama || '') === 'Loket Pengambilan') {
            return json({
              ok: false,
              error: 'Baris milik Loket Pengambilan hanya bisa dibatalkan lewat tab Data Loket atau halaman /ambil.html agar tetap sinkron.'
            }, 403);
          }

          const parentId = Number(item.parent_item_id || 0);
          if (parentId > 0) {
            const parentRow = await env.DB.prepare(
              `SELECT id, status FROM items WHERE id = ?`
            ).bind(parentId).first();
            if (parentRow && parentRow.status !== 'terkirim') {
              const restoredQty = Math.max(0, Number(item.jumlah ?? 0));
              await env.DB.batch([
                env.DB.prepare(`UPDATE items SET jumlah = jumlah + ? WHERE id = ?`).bind(restoredQty, parentId),
                env.DB.prepare(`DELETE FROM items WHERE id = ?`).bind(id)
              ]);
              if (item.plotting_id) {
                await env.DB.prepare(
                  `UPDATE plottings SET status = 'belum_tuntas', waktu_selesai = '' WHERE id = ? AND status = 'selesai'`
                ).bind(item.plotting_id).run();
              }
              return json({ ok: true, merged: true, restored_qty: restoredQty });
            }
          }

          await env.DB.prepare(
            `UPDATE items SET status = 'belum', locked = 0, catatan = '', waktu_update = '', petugas_nama = '', kendaraan_nama = '' WHERE id = ?`
          ).bind(id).run();
          if (item.plotting_id) {
            await env.DB.prepare(
              `UPDATE plottings SET status = 'belum_tuntas', waktu_selesai = '' WHERE id = ? AND status = 'selesai'`
            ).bind(item.plotting_id).run();
          }
          return json({ ok: true, merged: false });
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

          if (Number(item.parent_item_id || 0) === 0 && (norm(item.nama) === 'santri' || norm(item.nama) === 'smp')) {
            return json({
              ok: false,
              error: `Baris induk "${item.nama}" dikelola lewat Loket Pengambilan. Gunakan tab Data Loket atau halaman /ambil.html agar pickup_entries dan Riwayat Loket tetap sinkron.`
            }, 403);
          }

          const currentQty = Math.max(0, Number(item.jumlah ?? 0));
          const reqQty = b.qty !== undefined && b.qty !== null && String(b.qty).trim() !== ''
            ? Math.floor(Number(b.qty))
            : currentQty;

          if (!Number.isFinite(reqQty) || reqQty < 1 || reqQty > currentQty) {
            return json({ ok: false, error: `Jumlah diambil harus antara 1 sampai ${currentQty}.` }, 400);
          }

          const ts = nowWIB();
          const loketWarning = await getLoketPendingWarning(env, item);

          if (reqQty === currentQty) {
            const updFull = await env.DB.prepare(
              `UPDATE items
               SET status = 'terkirim', locked = 1, catatan = ?, petugas_nama = 'Diambil Sendiri (Koor)', kendaraan_nama = '-', waktu_update = ?
               WHERE id = ? AND status != 'terkirim'`
            ).bind(note, ts, id).run();

            if (!updFull?.meta || Number(updFull.meta.changes || 0) === 0) {
              return json({ ok: false, error: 'Tujuan ini baru saja berubah status menjadi Terkirim. Silakan segarkan halaman.' }, 409);
            }

            const autoInfo = await tryAutoFinishPlot(env, item.plotting_id);
            return json({ ok: true, split: false, taken: reqQty, remaining: 0, waktu_update: ts, loket_warning: loketWarning, ...autoInfo });
          }

          const upd = await env.DB.prepare(
            `UPDATE items SET jumlah = jumlah - ? WHERE id = ? AND status != 'terkirim' AND locked = 0 AND jumlah >= ?`
          ).bind(reqQty, id, reqQty).run();
          if (!upd?.meta || Number(upd.meta.changes || 0) === 0) {
            return json({ ok: false, error: 'Jumlah tujuan baru saja berubah. Silakan segarkan dan coba lagi.' }, 409);
          }

          const remaining = currentQty - reqQty;
          const maxRow = await env.DB.prepare(
            `SELECT COALESCE(MAX(urutan), 0) AS mx FROM items WHERE plotting_id = ?`
          ).bind(item.plotting_id).first();
          const splitName = note ? `${item.nama} — ${note}` : `${item.nama} (Diambil)`;

          await env.DB.prepare(
            `INSERT INTO items (plotting_id, urutan, jenis, nama, area, no_wa, jumlah, status, locked, catatan, petugas_nama, kendaraan_nama, waktu_update, dari_sisa, parent_item_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'terkirim', 1, ?, 'Diambil Sendiri (Koor)', '-', ?, ?, ?)`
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
            Number(item.dari_sisa || 0),
            item.id
          ).run();

          return json({ ok: true, split: true, taken: reqQty, remaining, waktu_update: ts, loket_warning: loketWarning, auto_finished: false });
        }

        if (req.method === 'POST' && path === '/api/admin/approve-request') {
          const b = await req.json();
          const reqId = Number(b.id);
          const potongSisa = Boolean(b.potong_sisa);
          const rRow = await env.DB.prepare(`SELECT * FROM item_requests WHERE id = ?`).bind(reqId).first();
          if (!rRow || rRow.status !== 'pending') {
            return json({ ok: false, error: 'Pengajuan tidak ditemukan atau sudah diproses.' }, 404);
          }

          const ts = nowWIB();
          const maxRow = await env.DB.prepare(
            `SELECT COALESCE(MAX(urutan), 0) AS mx FROM items WHERE plotting_id = ?`
          ).bind(rRow.plotting_id).first();
          const nextUrutan = Number(maxRow?.mx || 0) + 1;

          const sourceItemId = Number(rRow.source_item_id || 0);
          if (sourceItemId > 0) {
            const src = await env.DB.prepare(`SELECT id, plotting_id, nama, area, status, catatan FROM items WHERE id = ?`).bind(sourceItemId).first();
            if (!src || src.status === 'terkirim') {
              return json({ ok: false, error: 'Tujuan asal sudah terkirim atau sudah dihapus sehingga tidak bisa dipindahkan.' }, 409);
            }
            if (isSisaPoolItem(src)) {
              return json({ ok: false, error: 'Baris pool Pre-Order / Sisa tidak bisa dipindahkan ke rute lain. Gunakan centang Ambil dari Sisa saat menambah tujuan.' }, 403);
            }
            const oldPlotId = src.plotting_id;
            const newCatatan = appendDeliveredByNote(src.catatan, rRow.requested_by || 'Tim lain');
            await env.DB.batch([
              env.DB.prepare(`UPDATE items SET plotting_id = ?, urutan = ?, catatan = ? WHERE id = ?`).bind(rRow.plotting_id, nextUrutan, newCatatan, sourceItemId),
              env.DB.prepare(`UPDATE item_requests SET status = 'approved', resolved_at = ? WHERE id = ?`).bind(ts, reqId),
              env.DB.prepare(`UPDATE plottings SET status = 'belum_tuntas', waktu_selesai = '' WHERE id = ? AND status = 'selesai'`).bind(rRow.plotting_id)
            ]);
            await tryAutoFinishPlot(env, oldPlotId);
            return json({ ok: true, transferred: true });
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

          try {
            await env.DB.batch([
              env.DB.prepare(
                `INSERT INTO items (plotting_id, urutan, jenis, nama, area, no_wa, jumlah, status, locked, catatan, dari_sisa, parent_item_id)
                 VALUES (?, ?, ?, ?, ?, ?, ?, 'belum', 0, ?, ?, 0)`
              ).bind(rRow.plotting_id, nextUrutan, jenis, nama, area, no_wa, jumlah, catatan, potongSisa ? 1 : 0),
              env.DB.prepare(
                `UPDATE item_requests SET status = 'approved', resolved_at = ? WHERE id = ?`
              ).bind(ts, reqId),
              env.DB.prepare(
                `UPDATE plottings SET status = 'belum_tuntas', waktu_selesai = '' WHERE id = ? AND status = 'selesai'`
              ).bind(rRow.plotting_id)
            ]);
          } catch (batchErr) {
            if (sisaInfo) await restoreToSisaPool(env, jumlah);
            throw batchErr;
          }

          return json({
            ok: true,
            transferred: false,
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

          // Cegah duplikat parent tunggal: Santri, SMP, dan Pre-Order
          const reservedParentsRes = await env.DB.prepare(
            `SELECT LOWER(TRIM(nama)) AS nm FROM items
             WHERE COALESCE(parent_item_id, 0) = 0
               AND LOWER(TRIM(nama)) IN ('santri', 'smp', 'pre-order')`
          ).all();
          const seenReserved = new Set((reservedParentsRes.results || []).map(r => r.nm));

          const filteredRows = [];
          let skippedDuplicates = 0;
          for (const row of parsedRows) {
            const n = norm(row.nama);
            if (n === 'santri' || n === 'smp' || n === 'pre-order') {
              if (seenReserved.has(n)) {
                skippedDuplicates++;
                continue;
              }
              seenReserved.add(n);
            }
            filteredRows.push(row);
          }

          if (filteredRows.length === 0) {
            return json({
              ok: false,
              error: `Semua ${skippedDuplicates} baris parent (Santri/SMP/Pre-Order) sudah ada dan dilewati agar tidak duplikat.`
            }, 400);
          }

          const existingPlots = (await env.DB.prepare(`SELECT id, nama_rute FROM plottings`).all()).results || [];
          const plotMap = {};
          for (const p of existingPlots) plotMap[norm(p.nama_rute)] = p.id;

          for (const row of filteredRows) {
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

          const itemStmts = filteredRows.map(row => {
            const plotId = plotMap[row.plotKey];
            const nextUrutan = (seqMap[plotId] || 0) + 1;
            seqMap[plotId] = nextUrutan;
            return env.DB.prepare(
              `INSERT INTO items (plotting_id, urutan, jenis, nama, area, no_wa, jumlah, status, locked, dari_sisa, parent_item_id)
               VALUES (?, ?, ?, ?, ?, ?, ?, 'belum', 0, 0, 0)`
            ).bind(plotId, nextUrutan, row.jenis, row.nama, row.area, row.no_wa, row.jumlah);
          });

          await env.DB.batch(itemStmts);
          return json({ ok: true, imported: itemStmts.length, createdPlots, skipped_duplicates: skippedDuplicates });
        }

        return json({ ok: false, error: 'Endpoint admin tidak ditemukan.' }, 404);
      }

      return json({ ok: false, error: 'Endpoint API tidak ditemukan.' }, 404);
    } catch (err) {
      return json({ ok: false, error: String(err?.message || err) }, 500);
    }
  }
};
