# OpenCode-to-API

Gateway OpenAI-compatible berbasis **Node.js 20+** untuk **opencode-free-bridge** (Bun). Daftar model diambil hanya dari bridge; tidak ada daftar statis atau sumber lain yang ditambahkan. Gateway memakai modul bawaan Node, tanpa dependensi npm. Setup memakai source bridge lokal dan tidak mengunduh runtime, paket, atau source.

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

Alamat dashboard adalah `http://127.0.0.1:20129/`, dengan API di `/v1`. Dashboard bersifat **lokal tanpa login**: hanya menerima koneksi loopback dan tidak menyimpan key di browser. Klien eksternal di `/v1` tetap memakai key permanen. Jika `20129` sedang dipakai proses lain, startup gagal dengan pesan konflik; alamat tidak dipindahkan diam-diam. PID dan log tersimpan di `~/.opencode-to-api/run`, dapat diubah lewat `OPAPI_STATE_DIR`. Jika startup gagal, periksa `opapi status` dan `opapi logs`.

Bridge Bun internal berjalan di `http://127.0.0.1:20130/v1` (bukan alamat publik) karena gateway memegang `20129`. Bridge yang sehat di `OPENCODE_BRIDGE_URL` dapat dipakai ulang setelah validasi identitas dan pin. Bridge eksternal tersebut tidak pernah dihentikan oleh CLI. Cleanup hanya menyentuh proses yang kepemilikannya terverifikasi.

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

Untuk key yang tetap sama dari terminal dan shortcut, simpan `localApiKey` di `~/.opencode-to-api/config.json` dengan izin `0600`:

```json
{ "localApiKey": "KEY_PILIHAN_ANDA" }
```

Prioritas key: `localApiKey` di konfigurasi lokal → `LOCAL_API_KEY` → `BANSOS_API_KEY` → default kompatibilitas `sk-2004`. Konfigurasi lokal yang eksplisit mengalahkan environment. `OPENAI_API_KEY` tidak dipakai untuk autentikasi gateway maupun verifier. File JSON rusak atau key kosong menghasilkan error; key tidak diganti secara acak. Setelah perubahan key, jalankan `opapi stop` lalu `opapi start` untuk memuatnya.

`OPAPI_CONFIG_FILE` memilih path konfigurasi lain; path eksplisit wajib tersedia. `DATA_DIR` tidak mengubah lokasi konfigurasi ini. Dashboard tidak meminta key dan tidak menyimpan credential di browser; key hanya dipakai klien `/v1` dan verifier. Kunci tidak ditampilkan melalui endpoint info publik atau log startup. Klien API mengirim `Authorization: Bearer <LOCAL_API_KEY>`.

Pengaturan utama (lihat [.env.example](.env.example) untuk semua contoh):

| Variabel | Default / kegunaan |
| --- | --- |
| `HOST`, `PORT` | `127.0.0.1`, `20129`; host wajib loopback karena dashboard tanpa login |
| `OPAPI_STATE_DIR` | `~/.opencode-to-api/run` |
| `OPAPI_CONFIG_FILE` | `~/.opencode-to-api/config.json`; konfigurasi key permanen |
| `OPENCODE_BRIDGE_ENTRY` | `~/.opencode-to-api/bridge/server.js`; override entry bridge |
| `OPENCODE_BRIDGE_URL` | `http://127.0.0.1:20130/v1`; internal, harus beda port dari gateway |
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
| `GET /v1/models` | Model yang diumumkan bridge saat ini; perlu autentikasi |
| `POST /v1/chat/completions` | JSON, streaming SSE, dan tool calls; perlu autentikasi |
| `GET /api/models` | Daftar model untuk dashboard lokal; loopback, tanpa key |
| `POST /api/chat/completions` | Chat dashboard lokal; loopback, tanpa key |
| `POST /api/catalog/refresh` | Refresh katalog manual; loopback, tanpa key |
| `POST /v1/responses` | Mengembalikan **501**, belum didukung sebagai API publik |

Protokol Responses internal bridge tetap digunakan bila diperlukan untuk OpenCode. Klien gateway menggunakan Chat Completions.

Gunakan ID dari katalog saat ini, tanpa bergantung pada daftar model di README:

```bash
# Untuk curl, ekspor LOCAL_API_KEY sesuai key layanan (termasuk konfigurasi lokal).
curl -fsS http://127.0.0.1:20129/v1/models \
  -H "Authorization: Bearer $LOCAL_API_KEY"

export MODEL_ID='ID_DARI_KATALOG'
node -e 'console.log(JSON.stringify({model:process.env.MODEL_ID,messages:[{role:"user",content:"Halo!"}],stream:true}))' |
  curl -N http://127.0.0.1:20129/v1/chat/completions \
    -H "Authorization: Bearer $LOCAL_API_KEY" \
    -H 'Content-Type: application/json' --data-binary @-
```

Ubah `stream` menjadi `false` untuk respons JSON. Untuk SDK OpenAI, set `base_url` ke `http://127.0.0.1:20129/v1`, gunakan `LOCAL_API_KEY`, lalu panggil `chat.completions.create` dengan ID katalog.

## Katalog dari bridge dan kesiapan

Satu-satunya sumber model adalah `GET <OPENCODE_BRIDGE_URL>/models` dari bridge Bun. ID yang ditampilkan gateway sama persis dengan respons bridge; daftar Kilo, Zen, metadata OpenCode, bootstrap, alias, dan cache gabungan lama tidak pernah menambah model. Metadata yang tidak dikirim bridge dibiarkan tidak diketahui, bukan diisi tebakan.

Katalog diperbarui otomatis setiap **300000 ms (5 menit)**. Jika bridge tidak tersedia, responsnya tidak valid, atau daftar kosong, gateway tidak menawarkan model lama sebagai aktif dan readiness menjadi `503`. Cache hanya menyimpan snapshot bridge terakhir untuk diagnosis; model tidak routable sampai fetch bridge berhasil pada proses yang berjalan.

- `CATALOG_REFRESH_MS=300000`: interval refresh.
- `CATALOG_TIMEOUT_MS=10000`: timeout pengambilan katalog.
- `CATALOG_MAX_AGE_MS=900000`: ambang usia snapshot.
- `MODEL_VERIFICATION_MAX_AGE_MS=86400000`: ambang usia bukti inferensi model.

Model yang baru ditemukan berstatus belum terverifikasi dan tidak ikut pemilihan default otomatis sampai inferensinya berhasil. ID model yang dipilih eksplisit tidak dialihkan diam-diam ke model lain.

Refresh manual dari dashboard lokal:

```bash
curl -fsS -X POST http://127.0.0.1:20129/api/catalog/refresh \
  -H 'Content-Type: application/json' -d '{}'
```

## Egress dan widget

Egress OpenCode dimiliki bridge Bun; konfigurasi proxy/relay opapi tidak mengatur koneksi OpenCode dari bridge. Panel relay/proxy dashboard hanya relevan untuk integrasi yang masih memakai adapter lama.

Shortcut Termux menggunakan CLI yang sama untuk start, stop, status, dan verifikasi. Lihat [panduan widget](widgets/README.md).

Untuk pemeriksaan pengembangan dengan upstream mock, jalankan `npm test`. `opapi verify` mengirim inferensi ke upstream aktif dan hasilnya bergantung pada layanan saat itu.

Lisensi: MIT.
