// === LOKET PENGAMBILAN (/ambil.html) ===
    const PICKUP_CATEGORIES = new Set(['santri_putra', 'santri_putri', 'smp', 'po', 'sisa_bebas']);
    const resolveLoketAuth = () => {
      const sent = (request.headers.get('X-Loket-Pin') || '').trim();
      const adminPin = String(env.ADMIN_PIN || '1234').trim();
      const loketPin = String(env.LOKET_PIN || '').trim();
      if (!sent) return { ok: false, role: null };
      if (sent === adminPin) return { ok: true, role: 'admin' };
      if (loketPin && sent === loketPin) return { ok: true, role: 'petugas' };
      return { ok: false, role: null };
    };

    const getSisaPoolInfo = async () => {
      const poolRow = await db.prepare(
        `SELECT COALESCE(SUM(jumlah), 0) AS total
         FROM items
         WHERE (LOWER(nama) LIKE '%pre-order%' OR LOWER(area) LIKE '%sisa%')
           AND status = 'belum'`
      ).first();
      const poRow = await db.prepare(
        `SELECT COALESCE(SUM(jumlah), 0) AS total FROM pickup_entries WHERE kategori = 'po'`
      ).first();
      const sisaRow = await db.prepare(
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
    };

    if (url.pathname === '/api/pickups' && request.method === 'GET') {
      const auth = resolveLoketAuth();
      if (!auth.ok) return json({ error: 'PIN salah.' }, 401);
      const kategori = (url.searchParams.get('kategori') || '').trim();
      if (!PICKUP_CATEGORIES.has(kategori)) return json({ error: 'Kategori tidak valid.' }, 400);
      const res = await db.prepare(
        `SELECT id, parent_item_id, kategori, nama, kelompok, jumlah, qty_diambil, status,
                payment_status, source, external_ref, catatan, diambil_oleh, diambil_at, updated_at
         FROM pickup_entries
         WHERE kategori = ?
         ORDER BY status ASC, kelompok ASC, nama ASC`
      ).bind(kategori).all();
      const sisaInfo = (kategori === 'po' || kategori === 'sisa_bebas') ? await getSisaPoolInfo() : null;
      return json({ ok: true, role: auth.role, items: res.results || [], sisa_info: sisaInfo });
    }

    if (url.pathname === '/api/pickups/mark' && request.method === 'POST') {
      const auth = resolveLoketAuth();
      if (!auth.ok) return json({ error: 'PIN salah.' }, 401);
      const body = await request.json().catch(() => ({}));
      const id = Number(body.id) || 0;
      const action = String(body.action || '');
      const petugas = String(body.petugas || '').trim() || (auth.role === 'admin' ? 'Koordinator' : 'Loket');
      const expectedQty = Number(body.expected_qty_diambil);
      const qtyAdd = Math.max(0, Math.floor(Number(body.qty_add) || 0));

      if (!id || !['ambil', 'sebagian', 'batal'].includes(action)) {
        return json({ error: 'Parameter tidak valid.' }, 400);
      }
      const cur = await db.prepare(`SELECT * FROM pickup_entries WHERE id = ?`).bind(id).first();
      if (!cur) return json({ error: 'Data tidak ditemukan.' }, 404);

      const curQty = Number(cur.qty_diambil) || 0;
      if (!Number.isNaN(expectedQty) && curQty !== expectedQty) {
        const jam = cur.diambil_at
          ? new Intl.DateTimeFormat('id-ID', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit' }).format(new Date(cur.diambil_at)) + ' WIB'
          : '';
        return json({
          error: `Sudah diperbarui oleh ${cur.diambil_oleh || 'petugas lain'}${jam ? ' pukul ' + jam : ''}.`,
          item: cur
        }, 409);
      }

      const jumlah = Math.max(1, Number(cur.jumlah) || 1);
      const now = new Date().toISOString();
      let nextQty = curQty;
      let nextStatus = cur.status;
      let nextBy = petugas;
      let nextAt = now;

      if (action === 'ambil') {
        nextQty = jumlah;
        nextStatus = 'diambil';
      } else if (action === 'sebagian') {
        nextQty = Math.min(jumlah, curQty + Math.max(1, qtyAdd));
        nextStatus = nextQty >= jumlah ? 'diambil' : 'sebagian';
      } else {
        nextQty = 0;
        nextStatus = 'belum';
        nextBy = '';
        nextAt = null;
      }

      const upd = await db.prepare(
        `UPDATE pickup_entries
         SET qty_diambil = ?, status = ?, diambil_oleh = ?, diambil_at = ?, updated_at = ?
         WHERE id = ? AND qty_diambil = ?`
      ).bind(nextQty, nextStatus, nextBy, nextAt, now, id, curQty).run();

      if (!upd.meta?.changes) {
        const latest = await db.prepare(`SELECT * FROM pickup_entries WHERE id = ?`).bind(id).first();
        return json({
          error: `Data baru saja diubah oleh ${latest?.diambil_oleh || 'petugas lain'}. Silakan cek ulang.`,
          item: latest
        }, 409);
      }

      const item = await db.prepare(`SELECT * FROM pickup_entries WHERE id = ?`).bind(id).first();
      return json({ ok: true, item });
    }

    if (url.pathname === '/api/pickups/add' && request.method === 'POST') {
      const auth = resolveLoketAuth();
      if (!auth.ok) return json({ error: 'PIN salah.' }, 401);
      const body = await request.json().catch(() => ({}));
      const kategori = String(body.kategori || '').trim();
      const nama = String(body.nama || '').trim();
      const kelompok = String(body.kelompok || '').trim();
      const jumlah = Math.max(1, Math.floor(Number(body.jumlah) || 1));
      const paymentStatus = ['lunas', 'belum_lunas', 'cod'].includes(body.payment_status)
        ? body.payment_status : 'lunas';
      const catatan = String(body.catatan || '').trim();
      const parentItemId = Number(body.parent_item_id) || 0;
      const allowOverride = auth.role === 'admin' && !!body.override;

      if (!PICKUP_CATEGORIES.has(kategori) || !nama) {
        return json({ error: 'Kategori dan nama wajib diisi.' }, 400);
      }

      if (kategori === 'sisa_bebas' && !allowOverride) {
        const si = await getSisaPoolInfo();
        if (jumlah > si.remaining) {
          return json({
            error: `Stok Sisa Bebas tidak cukup (tersisa ${si.remaining} pcs).`
          }, 400);
        }
      }

      const now = new Date().toISOString();
      const ins = await db.prepare(
        `INSERT INTO pickup_entries
          (parent_item_id, kategori, nama, kelompok, jumlah, qty_diambil, status, payment_status, source, external_ref, catatan, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, 'belum', ?, 'lokal', '', ?, ?, ?)`
      ).bind(parentItemId, kategori, nama, kelompok, jumlah, paymentStatus, catatan, now, now).run();

      const item = await db.prepare(`SELECT * FROM pickup_entries WHERE id = ?`).bind(ins.meta?.last_row_id).first();
      const sisaInfo = (kategori === 'po' || kategori === 'sisa_bebas') ? await getSisaPoolInfo() : null;
      return json({ ok: true, item, sisa_info: sisaInfo });
    }

    if (url.pathname === '/api/pickups/edit' && request.method === 'POST') {
      const auth = resolveLoketAuth();
      if (!auth.ok || auth.role !== 'admin') return json({ error: 'Khusus Koordinator.' }, 403);
      const body = await request.json().catch(() => ({}));
      const id = Number(body.id) || 0;
      const nama = String(body.nama || '').trim();
      const kelompok = String(body.kelompok || '').trim();
      const jumlah = Math.max(1, Math.floor(Number(body.jumlah) || 1));
      const paymentStatus = ['lunas', 'belum_lunas', 'cod'].includes(body.payment_status)
        ? body.payment_status : 'lunas';
      const catatan = String(body.catatan || '').trim();

      if (!id || !nama) return json({ error: 'ID dan nama wajib diisi.' }, 400);
      const cur = await db.prepare(`SELECT * FROM pickup_entries WHERE id = ?`).bind(id).first();
      if (!cur) return json({ error: 'Data tidak ditemukan.' }, 404);

      const nextQty = Math.min(jumlah, Number(cur.qty_diambil) || 0);
      const nextStatus = nextQty <= 0 ? 'belum' : nextQty >= jumlah ? 'diambil' : 'sebagian';
      const now = new Date().toISOString();

      await db.prepare(
        `UPDATE pickup_entries
         SET nama = ?, kelompok = ?, jumlah = ?, qty_diambil = ?, status = ?, payment_status = ?, catatan = ?, updated_at = ?
         WHERE id = ?`
      ).bind(nama, kelompok, jumlah, nextQty, nextStatus, paymentStatus, catatan, now, id).run();

      const item = await db.prepare(`SELECT * FROM pickup_entries WHERE id = ?`).bind(id).first();
      const sisaInfo = (item?.kategori === 'po' || item?.kategori === 'sisa_bebas') ? await getSisaPoolInfo() : null;
      return json({ ok: true, item, sisa_info: sisaInfo });
    }

    if (url.pathname === '/api/pickups/delete' && request.method === 'POST') {
      const auth = resolveLoketAuth();
      if (!auth.ok || auth.role !== 'admin') return json({ error: 'Khusus Koordinator.' }, 403);
      const body = await request.json().catch(() => ({}));
      const id = Number(body.id) || 0;
      if (!id) return json({ error: 'ID wajib diisi.' }, 400);
      const cur = await db.prepare(`SELECT kategori FROM pickup_entries WHERE id = ?`).bind(id).first();
      if (!cur) return json({ error: 'Data tidak ditemukan.' }, 404);

      await db.prepare(`DELETE FROM pickup_entries WHERE id = ?`).bind(id).run();
      const sisaInfo = (cur.kategori === 'po' || cur.kategori === 'sisa_bebas') ? await getSisaPoolInfo() : null;
      return json({ ok: true, sisa_info: sisaInfo });
    }
