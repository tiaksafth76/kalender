CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

INSERT OR IGNORE INTO settings (key, value) VALUES
  ('tarif_motor', '20000'),
  ('tarif_mobil', '50000'),
  ('tarif_ikut', '0');

CREATE TABLE IF NOT EXISTS couriers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nama TEXT UNIQUE NOT NULL,
  allow_multi INTEGER NOT NULL DEFAULT 0,
  created_at TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS plottings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nama_rute TEXT NOT NULL,
  area TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'tersedia',
  petugas TEXT DEFAULT '',
  petugas_2 TEXT DEFAULT '',
  petugas_3 TEXT DEFAULT '',
  kendaraan TEXT DEFAULT '',
  tarif_snapshot INTEGER DEFAULT 0,
  waktu_ambil TEXT DEFAULT '',
  waktu_selesai TEXT DEFAULT '',
  device_token TEXT DEFAULT '',
  created_at TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plotting_id INTEGER NOT NULL,
  urutan INTEGER NOT NULL DEFAULT 0,
  jenis TEXT NOT NULL DEFAULT 'rumah',
  nama TEXT NOT NULL,
  area TEXT DEFAULT '',
  no_wa TEXT DEFAULT '',
  jumlah INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'belum',
  locked INTEGER NOT NULL DEFAULT 0,
  catatan TEXT DEFAULT '',
  petugas_nama TEXT DEFAULT '',
  kendaraan_nama TEXT DEFAULT '',
  waktu_update TEXT DEFAULT '',
  FOREIGN KEY (plotting_id) REFERENCES plottings(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS item_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plotting_id INTEGER NOT NULL,
  jenis TEXT NOT NULL DEFAULT 'rumah',
  nama TEXT NOT NULL,
  area TEXT DEFAULT '',
  no_wa TEXT DEFAULT '',
  jumlah INTEGER NOT NULL DEFAULT 1,
  catatan TEXT DEFAULT '',
  requested_by TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  admin_note TEXT DEFAULT '',
  created_at TEXT DEFAULT '',
  resolved_at TEXT DEFAULT '',
  FOREIGN KEY (plotting_id) REFERENCES plottings(id) ON DELETE CASCADE
);
