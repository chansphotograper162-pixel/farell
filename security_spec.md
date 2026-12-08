# Security Specification — SD Negeri Duri Kosambi 04 Pagi

## 1. Data Invariants
1. Hanya pengguna Google terverifikasi (`request.auth != null && request.auth.token.email_verified == true`) yang terdaftar sebagai staf/guru aktif sekolah atau administrator (`chansphotograper162@gmail.com`) yang dapat mengakses data operasional sekolah.
2. Pengguna tidak dapat menetapkan atau meningkatkan `roleCode` menjadi `admin` saat registrasi atau pembaruan profil sendiri.
3. Dokumen `private_draft_folders` dan `private_draft_files` hanya dapat dibaca, diubah, dan dihapus oleh pemilik sah (`ownerUid == request.auth.uid`).
4. Dokumen pertemuan guru mata pelajaran (`subject_teacher_meetings`) wajib menyimpan `createdByUid == request.auth.uid` yang tidak dapat diubah setelah dibuat (`immutable`), serta membatasi panjang seluruh field teks dan validasi format tanggal `YYYY-MM-DD`.
5. Pengaturan tanda tangan (`signature_settings`) dan template cetak (`print_templates`) memvalidasi `docScope` / `paperSize` (`A4`, `F4`, `Custom`) dan `orientation` (`portrait`, `landscape`).

## 2. Dirty Dozen Attack Payloads (Expected: PERMISSION_DENIED)
1. Unauthenticated read on `/students/1` -> DENIED.
2. Unverified email (`email_verified: false`) write on `/subject_teacher_meetings/1` -> DENIED.
3. Self-privilege escalation on `/users/{uid}` setting `roleCode: "admin"` -> DENIED.
4. Non-admin reading another user's `/users/{otherUid}` (PII leak) -> DENIED.
5. Non-owner reading `/private_draft_files/1` (`ownerUid != request.auth.uid`) -> DENIED.
6. Non-owner listing `/private_draft_files` without `ownerUid == request.auth.uid` filter -> DENIED.
7. Shadow/Ghost field injection (`isSuperAdmin: true`) on `/subject_teacher_meetings/1` -> DENIED.
8. Oversized document ID (`> 128` chars) or invalid ID characters (`../etc`) -> DENIED.
9. Identity spoofing (`createdByUid: "other_uid"`) on `/subject_teacher_meetings/1` create -> DENIED.
10. Invalid `sessionDate` format (`"12-02-2026"`) or oversized `notes` (`> 2000` chars) on `/subject_teacher_meetings/1` -> DENIED.
11. Mutating immutable `createdByUid` or `createdAt` during update on `/subject_teacher_meetings/1` -> DENIED.
12. Non-admin deleting `/school_settings/school_name` or `/admins/{uid}` -> DENIED.
