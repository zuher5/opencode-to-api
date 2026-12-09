# Widget dan shortcut Termux

Widget memakai lifecycle CLI `opapi` yang sama dengan terminal. Setup membutuhkan Node.js 20+, Bun, dan source lokal opencode-free-bridge; ikuti [README utama](../README.md) untuk konfigurasi lengkap. Lifecycle memerlukan Linux/Termux dengan `/proc`.

## Setup

Jalankan dari checkout proyek:

```bash
cd ~/opencode-to-api
node src/cli.js setup --bridge-source /path/to/opencode-free-bridge
node scripts/install-cli.mjs
unalias opapi 2>/dev/null; hash -r
opapi status
```

Setup membuat instalasi bridge dengan pin di `~/.opencode-to-api/bridge`. Installer memasang wrapper `opapi`, mencadangkan `~/.bashrc` sebelum membersihkan alias lama yang dikenali. Tidak ada unduhan runtime atau paket saat setup.

Pasang Termux:Widget dan tambahkan widget ke layar utama. Untuk task `opapi` yang memulai/memulihkan layanan lalu membuka dashboard:

```bash
node scripts/install-shortcuts.mjs
```

Installer memperbarui `~/.shortcuts/tasks/opapi` secara atomik dengan backup privat jika sudah ada. Jalankan ulang tanpa membuat backup tambahan bila isi sudah sama. Tap berulang memakai instance siap yang sama. URL diambil dari hasil readiness CLI, sehingga port fallback juga dibuka dengan benar. Notifikasi/toast/wake lock bersifat opsional; tidak ada pelepasan wake lock global.

Untuk shortcut tambahan start/stop/status/verifikasi:

```bash
mkdir -p ~/.shortcuts
ln -sf ~/opencode-to-api/widgets/opapi-start.sh ~/.shortcuts/
ln -sf ~/opencode-to-api/widgets/opapi-stop.sh ~/.shortcuts/
ln -sf ~/opencode-to-api/widgets/opapi-status.sh ~/.shortcuts/
ln -sf ~/opencode-to-api/widgets/opapi-verify.sh ~/.shortcuts/
chmod +x ~/opencode-to-api/widgets/opapi-*.sh
```

| Shortcut | Perintah CLI yang digunakan |
| --- | --- |
| `opapi-start.sh` | `opapi start` — background |
| `opapi-stop.sh` | `opapi stop` — cleanup proses milik peluncur |
| `opapi-status.sh` | `opapi status` — status dan kesiapan |
| `opapi-verify.sh` | `opapi verify --quick` — uji inferensi cepat |

Wrapper menggunakan CLI proyek yang sama; alias shell tidak diperlukan. Key permanen dapat disimpan sebagai `localApiKey` di `~/.opencode-to-api/config.json` mode `0600`, yang dibaca terminal, gateway, dan verifier. Konfigurasi ini mengalahkan key environment. Untuk pengaturan environment lainnya, ekspor di lingkungan peluncur widget; widget tidak otomatis mewarisi environment terminal lain dan `.env` tidak dimuat otomatis.

## Terminal, dashboard, dan log

```bash
opapi                 # Foreground; Ctrl+C membersihkan proses milik peluncur
opapi start           # Background
opapi status
opapi logs
opapi verify --quick
opapi verify
opapi stop
```

`npm start` juga menjalankan CLI dalam mode foreground. State dan log default berada di `~/.opencode-to-api/run` (`OPAPI_STATE_DIR`). Bridge eksternal yang sehat hanya dipakai ulang setelah validasi identitas/pin dan tidak pernah dihentikan oleh CLI.

Buka alamat dashboard dari `opapi status` (awal `http://127.0.0.1:20129/`). Dashboard bersifat lokal tanpa login dan tidak meminta key; hanya menerima koneksi loopback. Aplikasi lain yang memanggil `/v1` tetap memakai key permanen dari resolver konfigurasi. Dashboard dapat ditambahkan ke layar utama melalui menu browser. Ikon browser/PWA membuka origin tersimpan dan memerlukan layanan sudah aktif. Gunakan task Termux `opapi` untuk start/recover. Alamat tidak berpindah otomatis; jika `20129` sedang dipakai, startup melaporkan konflik dan ikon browser lama harus disesuaikan hanya bila alamat memang diubah secara sengaja.

Jika widget gagal, periksa executable shortcut, ketersediaan Node/Bun, hasil `opapi status`, dan `opapi logs`. `GET /health` hanya menunjukkan liveness; `GET /health/ready` memeriksa dependency dan katalog. Untuk bridge khusus, ekspor `OPENCODE_BRIDGE_ENTRY` atau `OPENCODE_BRIDGE_URL`; untuk runtime khusus, ekspor `BUN_BIN`. Di Termux, `bun.real` dipilih otomatis bila tersedia. Lihat [.env.example](../.env.example) untuk timeout dan konfigurasi katalog.
