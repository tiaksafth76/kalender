CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

INSERT OR IGNORE INTO settings (key, value) VALUES
  ('tarif_motor', '20000'),
  ('tarif_mobil', '50000'),
  ('tarif_ikut', '0');

CREATE TABLE IF NOT EXISTS plottings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nama_rute TEXT NOT NULL,
  area TEXT DEFAULT '',
  is_retry INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'tersedia',
  petugas TEXT DEFAULT '',
  petugas_key TEXT DEFAULT '',
  kendaraan TEXT DEFAULT '',
  tarif_snapshot INTEGER NOT NULL DEFAULT 0,
  waktu_ambil TEXT DEFAULT '',
  waktu_selesai TEXT DEFAULT '',
  created_at TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plotting_id INTEGER NOT NULL,
  ref_root_id INTEGER,
  is_latest INTEGER NOT NULL DEFAULT 1,
  urutan INTEGER NOT NULL DEFAULT 1,
  jenis TEXT NOT NULL DEFAULT 'Rumah',
  nama TEXT NOT NULL,
  area TEXT DEFAULT '',
  no_wa TEXT DEFAULT '',
  jumlah INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'belum',
  locked INTEGER NOT NULL DEFAULT 0,
  catatan TEXT DEFAULT '',
  waktu_update TEXT DEFAULT '',
  FOREIGN KEY (plotting_id) REFERENCES plottings(id)
);

-- Data contoh awal (bisa dihapus/diubah dari panel Koordinator)
INSERT INTO plottings (nama_rute, area, is_retry, status, created_at) VALUES
  ('Plotting 1', 'Dusun Timur', 0, 'tersedia', '2026-12-28 07:00 WIB'),
  ('Plotting 2', 'Lembaga & Instansi', 0, 'tersedia', '2026-12-28 07:00 WIB'),
  ('Plotting 3', 'Dusun Selatan', 0, 'tersedia', '2026-12-28 07:00 WIB');

INSERT INTO items (plotting_id, urutan, jenis, nama, area, no_wa, jumlah) VALUES
  (1, 1, 'Rumah', 'Rumah Bpk. Ahmad', 'RT 01', '', 2),
  (1, 2, 'Rumah', 'Rumah Ibu Siti', 'RT 02', '', 1),
  (1, 3, 'Lembaga', 'TPQ Al-Ikhlas', 'RT 02', '', 4),
  (2, 1, 'Lembaga', 'SDN 1 Bogangin', 'Jl. Utama', '', 5),
  (2, 2, 'Lembaga', 'Kantor Desa Bogangin', 'Jl. Raya', '', 3),
  (2, 3, 'Lembaga', 'Puskesmas Pembantu', 'RT 04', '', 2),
  (3, 1, 'Rumah', 'Rumah Bpk. Wahyu', 'RT 06', '', 1),
  (3, 2, 'Rumah', 'Rumah Ibu Laras', 'RT 07', '', 2),
  (3, 3, 'Lembaga', 'Mushola Al-Huda', 'RT 07', '', 2);

UPDATE items SET ref_root_id = id WHERE ref_root_id IS NULL;
