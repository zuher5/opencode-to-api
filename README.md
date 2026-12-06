# OpenCode-to-API

Gateway OpenAI-compatible berbasis **Node.js 20+** untuk OpenCode dan Kilo. Akses OpenCode memerlukan **opencode-free-bridge yang berjalan dengan Bun**; fingerprint Node saja tidak cukup. Gateway memakai modul bawaan Node, tanpa dependensi npm. Setup memakai source bridge lokal dan tidak mengunduh runtime, paket, atau source.

Lifecycle CLI ditujukan untuk Linux/Termux dan memerlukan `/proc` untuk memeriksa identitas proses. Node.js, Bun, dan source bridge harus sudah tersedia.

## Setup offline

```bash
cd ~/opencode-to-api
node src/cli.js setup --bridge-source /path/to/opencode-free-bridge
node scripts/install-cli.mjs
unalias opapi 2>/dev/null; hash -r
opapi
```

Setup menyalin bridge beserta pin identitasnya ke `~/.opencode-to-api/bridge`. Installer memasang wrapper `opapi` dan membersihkan alias `opapi` lama yang dikenali dari `~/.bashrc`, dengan backup sebelum perubahan. Perintah `unalias` di atas membersihkan alias yang masih aktif di shell saat ini. Pastikan direktori wrapper yang dilaporkan installer ada di `PATH`.

`opapi` berjalan di foreground; **Ctrl+C membersihkan proses milik peluncur tersebut**. `npm start` juga memakai CLI dalam mode foreground. Untuk menjalankan kembali setup setelah wrapper terpasang:

```bash
opapi setup --bridge-source /path/to/opencode-free-bridge
```

## Perintah sehari-hari

| Perintah | Fungsi |
| --- | --- |
| `opapi` | Jalankan di foreground |
| `opapi start` | Jalankan di background |
| `opapi status` | Periksa proses, alamat aktual, dan kesiapan |
| `opapi stop` | Hentikan proses yang kepemilikannya tervalidasi |
| `opapi logs` | Lihat log layanan |
| `opapi verify --quick` | Uji inferensi cepat |
| `opapi verify` | Verifikasi model lebih lengkap |

Alamat awal dashboard adalah `http://127.0.0.1:18080/`, dengan API di `/v1`. Gunakan alamat aktual dari CLI/status jika port berubah. PID dan log tersimpan di `~/.opencode-to-api/run`, dapat diubah lewat `OPAPI_STATE_DIR`. Jika startup gagal, periksa `opapi status` dan `opapi logs`.

Bridge yang sehat di `OPENCODE_BRIDGE_URL` (default `http://127.0.0.1:20129/v1`) dapat dipakai ulang setelah validasi identitas dan pin. Bridge eksternal tersebut tidak pernah dihentikan oleh CLI. Cleanup hanya menyentuh proses yang kepemilikannya terverifikasi.

## Konfigurasi dan autentikasi

Environment variable harus **diekspor** sebelum menjalankan CLI. Berkas `.env` tidak dimuat otomatis. Untuk memakai contoh sebagai konfigurasi shell, tinjau/edit nilainya dahulu, lalu:

```bash
cp .env.example .env
# Edit .env sebelum memuatnya.
set -a
. ./.env
set +a
opapi start
```

`LOCAL_API_KEY` tetap memiliki default kompatibilitas `sk-2004`; atur nilai sendiri untuk pemakaian pribadi. Login dashboard menggunakan kunci ini. Dashboard menyimpan kunci hanya di `sessionStorage`, sehingga login perlu diulang setelah sesi tab berakhir. Kunci tidak ditampilkan melalui endpoint info publik atau log startup. Klien API mengirim `Authorization: Bearer <LOCAL_API_KEY>`.

Pengaturan utama (lihat [.env.example](.env.example) untuk semua contoh):

| Variabel | Default / kegunaan |
| --- | --- |
| `HOST`, `PORT` | `127.0.0.1`, `18080` |
| `OPAPI_STATE_DIR` | `~/.opencode-to-api/run` |
| `OPENCODE_BRIDGE_ENTRY` | `~/.opencode-to-api/bridge/server.js`; override entry bridge |
| `OPENCODE_BRIDGE_URL` | `http://127.0.0.1:20129/v1` |
| `BUN_BIN` | Opsional; lokasi executable Bun |
| `OPAPI_START_TIMEOUT_MS` | `45000`; batas waktu startup |
| `BRIDGE_TIMEOUT_MS` | `3000`; pemeriksaan dependency bridge |
| `OPAPI_CHECK_TIMEOUT_MS` | `5000`; pemeriksaan kesiapan gateway |

Di Termux, peluncur otomatis memilih `bun.real` jika tersedia, atau gunakan `BUN_BIN`. Variabel loader `LD_*` dibersihkan hanya pada child Bun; environment gateway Node tetap dipertahankan. Bridge dijalankan dengan `AUTO_UPDATE=0` agar instalasi tetap sesuai pin.

Saat mengubah timeout, batas pemeriksaan kesiapan luar harus setidaknya sebesar timeout dependency ditambah overhead pemrosesan; jangan membuat `OPAPI_CHECK_TIMEOUT_MS` lebih pendek daripada pemeriksaan bridge. Batas startup juga perlu memberi waktu untuk proses dan readiness.

## API dan contoh klien

| Endpoint | Perilaku |
| --- | --- |
| `GET /health` | Liveness: proses gateway hidup |
| `GET /health/ready` | Readiness: dependency bridge dan katalog siap dipakai |
| `GET /v1/models` | Katalog model saat ini; perlu autentikasi |
| `POST /v1/chat/completions` | JSON, streaming SSE, dan tool calls; perlu autentikasi |
| `POST /api/catalog/refresh` | Refresh katalog manual; perlu autentikasi |
| `POST /v1/responses` | Mengembalikan **501**, belum didukung sebagai API publik |

Protokol Responses internal bridge tetap digunakan bila diperlukan untuk OpenCode. Klien gateway menggunakan Chat Completions.

Gunakan ID dari katalog saat ini, tanpa bergantung pada daftar model di README:

```bash
# Gunakan LOCAL_API_KEY yang sama dengan layanan, sudah diekspor di shell ini.
curl -fsS http://127.0.0.1:18080/v1/models \
  -H "Authorization: Bearer $LOCAL_API_KEY"

export MODEL_ID='ID_DARI_KATALOG'
node -e 'console.log(JSON.stringify({model:process.env.MODEL_ID,messages:[{role:"user",content:"Halo!"}],stream:true}))' |
  curl -N http://127.0.0.1:18080/v1/chat/completions \
    -H "Authorization: Bearer $LOCAL_API_KEY" \
    -H 'Content-Type: application/json' --data-binary @-
```

Ubah `stream` menjadi `false` untuk respons JSON. Untuk SDK OpenAI, set `base_url` ke `http://127.0.0.1:18080/v1`, gunakan `LOCAL_API_KEY`, lalu panggil `chat.completions.create` dengan ID katalog.

## Katalog dinamis dan kesiapan

Katalog diperbarui otomatis setiap **300000 ms (5 menit)**. Jumlah dan ketersediaan model mengikuti upstream; hasil smoke test pada suatu waktu bukan jaminan semua model akan terus tersedia.

- `CATALOG_REFRESH_MS=300000`: interval refresh.
- `CATALOG_TIMEOUT_MS=10000`: timeout pengambilan katalog.
- `CATALOG_MAX_AGE_MS=900000`: ambang usia katalog.
- `MODEL_VERIFICATION_MAX_AGE_MS=86400000`: ambang usia bukti inferensi model.

Cache lama masih dapat dipakai dengan status stale yang dinyatakan secara eksplisit. Periksa readiness dan keadaan katalog, bukan hanya keberhasilan `/health`. Model yang baru ditemukan berstatus belum terverifikasi dan tidak ikut pemilihan default otomatis sampai inferensinya berhasil. ID model yang dipilih eksplisit tidak dialihkan diam-diam ke model lain.

Refresh manual setelah login atau dari klien terautentikasi:

```bash
curl -fsS -X POST http://127.0.0.1:18080/api/catalog/refresh \
  -H "Authorization: Bearer $LOCAL_API_KEY"
```

## Egress dan widget

Request **Kilo** memakai pengaturan proxy/relay opapi. Egress **OpenCode dimiliki bridge Bun**, sehingga konfigurasi proxy/relay opapi tidak mengatur koneksi OpenCode dari bridge.

Shortcut Termux menggunakan CLI yang sama untuk start, stop, status, dan verifikasi. Lihat [panduan widget](widgets/README.md).

Untuk pemeriksaan pengembangan dengan upstream mock, jalankan `npm test`. `opapi verify` mengirim inferensi ke upstream aktif dan hasilnya bergantung pada layanan saat itu.

Lisensi: MIT.
