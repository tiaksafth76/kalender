CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

INSERT OR IGNORE INTO settings (key, value) VALUES
  ('tarif_motor', '20000'),
  ('tarif_mobil', '50000'),
  ('tarif_ikut', '0');

DROP TABLE IF EXISTS items;
DROP TABLE IF EXISTS plottings;
DROP TABLE IF EXISTS couriers;

CREATE TABLE couriers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nama TEXT NOT NULL UNIQUE,
  created_at TEXT DEFAULT ''
);

CREATE TABLE plottings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nama_rute TEXT NOT NULL,
  area TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'tersedia',
  petugas TEXT DEFAULT '',
  petugas_2 TEXT DEFAULT '',
  petugas_3 TEXT DEFAULT '',
  kendaraan TEXT DEFAULT '',
  tarif_snapshot INTEGER NOT NULL DEFAULT 0,
  waktu_ambil TEXT DEFAULT '',
  waktu_selesai TEXT DEFAULT '',
  created_at TEXT DEFAULT ''
);

CREATE TABLE items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plotting_id INTEGER NOT NULL,
  urutan INTEGER NOT NULL DEFAULT 1,
  jenis TEXT NOT NULL DEFAULT 'Rumah',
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
  FOREIGN KEY (plotting_id) REFERENCES plottings(id)
);

INSERT INTO couriers (nama, created_at) VALUES
  ('Andi', '2026-12-28 07:00 WIB'),
  ('Budi', '2026-12-28 07:00 WIB'),
  ('Rina', '2026-12-28 07:00 WIB');

INSERT INTO plottings (nama_rute, area, status, created_at) VALUES
  ('Plotting 1', 'Dusun Timur', 'tersedia', '2026-12-28 07:00 WIB'),
  ('Plotting 2', 'Lembaga & Instansi', 'tersedia', '2026-12-28 07:00 WIB');

INSERT INTO items (plotting_id, urutan, jenis, nama, area, no_wa, jumlah) VALUES
  (1, 1, 'Rumah', 'Rumah Bpk. Ahmad', 'RT 01', '', 2),
  (1, 2, 'Rumah', 'Rumah Ibu Siti', 'RT 02', '', 1),
  (1, 3, 'Lembaga', 'TPQ Al-Ikhlas', 'RT 02', '', 4),
  (2, 1, 'Lembaga', 'SDN 1 Bogangin', 'Jl. Utama', '', 5),
  (2, 2, 'Lembaga', 'Kantor Desa Bogangin', 'Jl. Raya', '', 3);
