# Saran Akun Email Tersedia

> Binds to [DESIGN.md](./DESIGN.md). Every screen must read as the same product if placed side by side.

## Design read and direction

**Design Read:** Membuat penambahan akun berulang terasa pasti: administrator melihat nomor mailbox yang memang masih kosong, lalu memilih tanpa menebak.

**Aesthetic direction:** Swiss / grid. Pertahankan form dua kolom yang sudah ada, garis tepi tipis, tipografi Plus Jakarta Sans, dan navy Juara Admin. Saran adalah daftar pilihan ringkas yang menempel tepat di bawah input, bukan kartu dekoratif atau modal baru.

**Inspiration DNA:** Screenshot form yang diberikan memakai bagian nama akun dan domain tetap berdampingan, dengan label serta checkbox di baris berikutnya. Ambil urutan dan kejelasan pembagian field; jangan menyalin skala screenshot. Saran akun belum terlihat di referensi, sehingga desainnya mengikuti list dan divider yang sudah digunakan aplikasi.

**Counterfactual test:** Saran yang hanya muncul untuk rentang nomor mailbox Juara dan mengecualikan akun terdaftar adalah khusus alur operasional ini, bukan pola visual generik untuk semua form.

## Goal and scope

Administrator mengetik nama akun pada form Tambah Akun. Aplikasi menyaring kandidat `juara001` sampai `juara400`, menghilangkan nama yang sudah terdaftar, lalu menampilkan kecocokan berdasarkan prefix teks. Memilih kandidat mengisi nama akun, mempertahankan domain `@juaraind.com`, dan menyamakan label jika checkbox otomatis aktif.

Pencarian sepenuhnya memakai daftar akun yang sudah dimuat ke `MAIL_ACCOUNTS`; jangan menambah request Supabase atau schema baru untuk menghasilkan saran.

## User flow

### Flow: Memilih mailbox yang belum terdaftar

1. Administrator membuka Pengaturan → Akun Email → Tambah Akun.
2. Checkbox “Nama Label Sesuai Email” tetap tercentang sesuai perilaku yang ada.
3. Saat administrator mengetik prefix pada nama akun, daftar saran lokal muncul hanya untuk mailbox bernomor 001–400 yang belum ada di `MAIL_ACCOUNTS`.
4. Hasil diurutkan numerik menaik dan dibatasi maksimum 8 baris yang terlihat; daftar sisanya dapat digulir.
5. Administrator memilih saran lewat klik, Enter, atau tombol panah. Nilai lokal-part terisi; domain tetap `@juaraind.com`; label mengikuti local-part jika mode otomatis aktif.
6. Saran tertutup setelah pilihan. Administrator melanjutkan mengisi password dan menyimpan seperti alur saat ini.

### Branches and edge cases

- Query kosong: daftar saran tertutup, tidak menampilkan 400 item sekaligus.
- Prefix tidak cocok: tutup daftar dan tampilkan teks singkat “Tidak ada akun tersedia yang cocok.”
- Semua kandidat yang cocok telah dipakai: tidak menawarkan akun terdaftar; input tetap dapat diedit dan validasi server saat simpan tetap menjadi otoritas terakhir.
- Nama di luar rentang: tidak ditawarkan sebagai saran, tetapi jangan mengubah kontrak input manual yang sudah ada.
- Refresh atau modal ditutup: tidak menyimpan query/suggestion state secara persisten.
- Daftar akun belum dimuat atau gagal: jangan mengarang kandidat; saran tidak tersedia dan aksi simpan tetap mengikuti error/validasi yang ada.
- Akun yang baru berhasil ditambahkan harus langsung dikeluarkan dari saran setelah `loadMailAccounts()` selesai.
- Perubahan prefix setelah pilihan membuka saran ulang dan menghitung ulang kecocokan.
- Checkbox label otomatis aktif: update label setiap input/pilihan nama. Saat nonaktif: pertahankan label manual.
- Escape menutup daftar tanpa menghapus nilai input.

## Component: MailboxSuggestionList

### Purpose

Menawarkan pilihan nama mailbox yang belum terdaftar saat administrator mengetik prefix akun.

### Variants and data

- `closed`: tidak ada popup; dipakai untuk query kosong, Escape, blur terkontrol, atau setelah pilihan.
- `results`: daftar hasil cocok dari `juara001`–`juara400`, tanpa akun yang telah ada; urut numerik, maksimum 8 baris terlihat.
- `empty`: query valid tetapi tidak ada kandidat tersedia; teks status ringkas tanpa item yang bisa dipilih.
- Data sumber: `MAIL_ACCOUNTS[].email` dan domain tetap `@juaraind.com`. Normalisasi lowercase dan trim; bandingkan nama lokal sebelum `@`.

### Interaction and states

| State | Visual | Behavior |
|---|---|---|
| Idle | Tidak ada popup | Input tetap seperti form yang ada |
| Results | Permukaan putih, border `--line`, radius 10px, list terikat di bawah input; hover/active memakai elevated Juara yang ada | Filter lokal, tanpa network |
| Active option | Latar elevated dan teks navy; fokus terlihat | Klik, Enter, atau panah bawah memilih; panah atas/bawah berpindah |
| Empty | Satu baris teks muted | Tidak dapat dipilih |
| Loading/unavailable | Popup tidak dibuka saat daftar akun belum siap | Jangan mengganti state load akun atau menyembunyikan error existing |
| Error | Tidak ada error pencarian lokal; kegagalan load akun tetap ditampilkan oleh alur existing | Tidak mengubah penyebab atau pesan error server |

### Accessibility

- Input tetap kontrol teks dan menjadi combobox autocomplete: `role="combobox"`, `aria-autocomplete="list"`, `aria-expanded`, `aria-controls`, serta `aria-activedescendant` saat ada opsi aktif.
- Popup memakai `role="listbox"`; setiap kandidat `role="option"` dan memiliki ID stabil berbasis nomor kandidat.
- Tab mengikuti urutan form yang sudah ditetapkan. Domain readonly tetap `tabindex="-1"`; fokus input berikutnya setelah input nama adalah checkbox label otomatis.
- ArrowDown/ArrowUp mengubah opsi aktif tanpa memindahkan fokus DOM; Enter memilih; Escape menutup popup dan mempertahankan input.
- Screen reader mengumumkan jumlah hasil dan status kosong melalui live region sopan.
- Fokus dan hover harus tetap terlihat serta lolos kontras WCAG AA memakai warna terkunci di `DESIGN.md`.

### Responsive behavior

- Desktop: popup selebar input local-part, sejajar sisi kiri form dua kolom.
- Lebar layar di bawah breakpoint form yang ada: popup selebar input setelah layout bertumpuk.
- Batasi tinggi popup dengan scroll internal agar password dan tombol Simpan tetap dapat dijangkau.

### Motion

Tidak menambah animasi. Perubahan hasil langsung, konsisten dengan `motion_intensity: 1` dan menghormati reduced-motion.

### Dependencies and implementation target

- Gunakan HTML/CSS/JavaScript vanilla yang sudah ada; tanpa paket baru.
- File utama: `index.html`; jangan ubah endpoint atau schema karena sumber kandidat lokal sudah tersedia.
- Target: engineering agent general-purpose untuk static HTML/JavaScript yang mempertahankan pola aplikasi.

### Acceptance criteria

- [ ] Ketik prefix menampilkan hanya nama `juara001`–`juara400` yang belum terdaftar.
- [ ] Query kosong tidak memunculkan seluruh daftar; hasil dibatasi 8 baris terlihat dan dapat digulir.
- [ ] Hasil terurut numerik, bukan alfabetis.
- [ ] Pilihan pointer dan keyboard mengisi local-part tanpa mengubah domain.
- [ ] Label ikut berubah hanya ketika checkbox otomatis aktif.
- [ ] Query tidak cocok, Escape, blur, dan akun baru ditambahkan ditangani sesuai state di atas.
- [ ] Tidak ada request tambahan ke Supabase atau perubahan terhadap endpoint add.
- [ ] Domain tetap dilewati dalam urutan Tab dan checkbox menjadi fokus berikutnya.
- [ ] Error dan validasi penyimpanan existing tetap ditampilkan secara eksplisit.

## Design Pre-Flight

- Identity lock: semua nilai visual berasal dari `DESIGN.md`; off-system value = 0.
- Anti-slop: tidak menambah font, warna, pola dekoratif, buzzword, atau animasi.
- Flow/state: results, empty, unavailable, selection, refresh, update daftar setelah create, dan keyboard cancel tercakup.
- Accessibility: combobox/listbox semantics, keyboard path, live result count, visible focus, dan token contrast ditentukan.
- Layout craft: fitur ini satu kontrol dalam form, bukan halaman baru; mengikuti grid dua kolom yang ada.
- Cognitive load: maksimum 8 hasil tampak, satu keputusan per input, satu tombol aksi utama yang ada.
- Slop test: lulus; tidak ada visual generik baru, pola saran dibatasi oleh rentang mailbox spesifik Juara.
- Counterfactual test: lulus; perilaku dan data kandidat spesifik terhadap akun `juara001`–`juara400`.

### Self-critique (0–4)

| Axis | Score |
|---|---:|
| Distinctiveness | 3 |
| Hierarchy and focus | 3 |
| Consistency with `DESIGN.md` | 4 |
| Accessibility | 3 |
| State and edge coverage | 4 |
| Copy quality | 3 |
| Restraint | 4 |
| Motion motivation | 4 |
| **Total** | **28/32** |

No axis is 2 or lower; no revision required.

## Build handoff

Implement exactly this spec. Theme the existing vanilla HTML/CSS primitives with locked tokens in [DESIGN.md](./DESIGN.md); do not redesign the form or introduce another component system. The implementation target is the current static `index.html` flow. Run inline-JavaScript syntax validation and `git diff --check`.
