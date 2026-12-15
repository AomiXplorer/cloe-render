# cloe-render

Worker render untuk Cloe. Tugasnya satu: **menjalankan editor TemplateViral yang asli**
di Chromium, mengisi slot foto template dengan foto pengguna, menekan tombol Export
milik TemplateViral, lalu menyimpan MP4 yang dihasilkan engine TemplateViral.

Tidak ada renderer buatan project ini. Tidak ada FFmpeg, Canvas, WebGL, atau encoder
sendiri. Kalau TemplateViral tidak bisa export di lingkungan ini, job gagal dengan
alasan asli dari situs, bukan dengan video simulasi.

## Endpoint

| Method | Path | Keterangan |
| --- | --- | --- |
| `GET` | `/api/health` | status proses, antrean, backend GL yang dipakai |
| `GET` | `/api/diagnostics?deep=1&templateId=68` | WebGL2, GPU, library sistem, dan apakah engine TemplateViral boot |
| `POST` | `/api/jobs` | buat pekerjaan (JSON + foto base64) |
| `GET` | `/api/jobs/:id` | status pekerjaan |
| `GET` | `/api/jobs/:id/result` | unduh MP4 hasil export |
| `DELETE` | `/api/jobs/:id` | batalkan pekerjaan |

Status: `queued` → `opening_editor` → `uploading_photos` → `preparing_export` →
`rendering` → `completed` | `failed`.

`POST /api/jobs` butuh header `Authorization: Bearer $RENDER_API_KEY`.
Setiap pekerjaan mengembalikan `token`; `GET`/`DELETE`/`result` hanya menerima token
itu (`x-job-token`), jadi satu pengguna tidak bisa membuka pekerjaan pengguna lain.

## Menjalankan

```bash
npm install                 # sekaligus mengunduh Chromium untuk Playwright
cp .env.example .env        # isi RENDER_API_KEY
npm start
node scripts/diagnose.mjs   # laporan WebGL2 + engine TemplateViral
```

## Kenapa flag Chromium-nya begitu

Engine Alight Motion milik TemplateViral butuh WebGL2 hidup selama kompilasi shader.
Di container tanpa GPU:

- `--use-angle=swiftshader` (SwiftShader Vulkan) **membuat proses GPU crash** pada
  beban itu; halaman melaporkan `WebGL2 context lost`.
- `--use-angle=gl` dengan Mesa llvmpipe (`LIBGL_ALWAYS_SOFTWARE=1`) berhasil
  mengompilasi shader, memuat preview, dan mengaktifkan tombol Export.

Karena itu `GL_BACKEND=auto` mencoba backend satu per satu dengan uji nyata (context
WebGL2, link program, `readPixels`) dan memakai yang pertama berhasil. Hasil uji itu
juga yang dilaporkan `/api/diagnostics`.

## Batas yang jujur

- Render berjalan di CPU (software GL). Satu video 19 detik 1080p bisa memakan
  puluhan menit. `EXPORT_RESOLUTION=720p` lebih cepat. `CONCURRENCY=1` disarankan.
- Kalau container tidak punya library Chromium atau Mesa, `/api/diagnostics` akan
  menyebut library yang hilang dan worker menolak membuat job baru dengan alasan itu.
  Jalur yang tetap benar adalah **Browser Bridge**: export dijalankan di browser
  pengguna, engine TemplateViral tetap yang asli.
