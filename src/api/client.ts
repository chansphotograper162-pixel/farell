import { dispatchLocalApiRequest } from '../lib/apiRouter';
import { getDbState } from '../lib/dataStore';
import { createDefaultPrintTemplate, type PrintTemplateConfig } from '../utils/printLayoutLogic';
import { createDefaultSignatureConfig } from '../utils/signatureLogic';
import { computeSubjectTeacherRecap } from '../utils/subjectTeacherLogic';

const SESSION_TOKEN_STORAGE_KEY = 'sddk_session_token';

function readStoredSessionToken(): string {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return '';
    return window.sessionStorage.getItem(SESSION_TOKEN_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

let inMemoryToken = readStoredSessionToken();

export function setAuthToken(token: string): void {
  inMemoryToken = token;
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return;
    if (token) window.sessionStorage.setItem(SESSION_TOKEN_STORAGE_KEY, token);
    else window.sessionStorage.removeItem(SESSION_TOKEN_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
}

export function getAuthToken(): string {
  if (!inMemoryToken) {
    inMemoryToken = readStoredSessionToken();
  }
  return inMemoryToken;
}

export async function apiFetch<T>(url: string, options: RequestInit = {}): Promise<T> {
  return dispatchLocalApiRequest<T>(url, options);
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = objectUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1500);
}

async function renderBlobFromUrl(url: string): Promise<{ blob: Blob; filename: string }> {
  const parsed = new URL(url, 'http://localhost');
  const pathname = parsed.pathname;
  const qp = parsed.searchParams;
  const state = await getDbState();

  // 1. JSON Backup Download
  const backupMatch = /^\/api\/backups\/(\d+)\/download$/.exec(pathname);
  if (backupMatch) {
    const id = backupMatch[1];
    const cached = typeof window !== 'undefined' ? window.localStorage.getItem(`sddk04_backup_blob_${id}`) : null;
    const payload = cached
      ? cached
      : JSON.stringify(
          {
            manifest: {
              app: 'SDN Duri Kosambi 04 Pagi',
              npsn: state.settings.npsn || '20202080',
              created_at: new Date().toISOString(),
              file_count: state.students.length + state.subjectTeacherMeetings.length,
            },
            state,
          },
          null,
          2,
        );
    return {
      blob: new Blob([payload], { type: 'application/json' }),
      filename: `backup_sddk04_${id}.json`,
    };
  }

  // 2. Subject Teacher Meetings PDF (using matching reference layout + custom paper/orientation)
  if (pathname === '/api/subject-teacher-meetings/export-pdf') {
    const teacherId = qp.get('teacher_id') ? Number(qp.get('teacher_id')) : null;
    const subjectId = qp.get('subject_id') ? Number(qp.get('subject_id')) : null;
    const classId = qp.get('class_id') ? Number(qp.get('class_id')) : null;
    const month = qp.get('month') ? Number(qp.get('month')) : null;
    const year = qp.get('year') ? Number(qp.get('year')) : null;
    const templateId = qp.get('template_id') || 'default_subject_teacher';

    const recap = computeSubjectTeacherRecap(state.subjectTeacherMeetings, {
      teacherId,
      subjectId,
      classId,
      month,
      year,
    });
    const teacher = teacherId ? state.teachers.find((t) => t.id === teacherId) : undefined;
    const subj = subjectId ? state.subjects.find((s) => s.id === subjectId) : undefined;
    const activeAy = state.academicYears.find((a) => a.is_active === 1) || state.academicYears[0];
    const tpl =
      state.printTemplates.find((t) => t.id === templateId) ||
      state.printTemplates.find((t) => t.scopeKey === 'subject_teacher') ||
      createDefaultPrintTemplate('subject_teacher');

    const monthNames = [
      'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
      'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember',
    ];
    const sigCfg = state.signatureSettings.subject_teacher || createDefaultSignatureConfig('subject_teacher');

    const res = await fetch('/api/render/pdf/subject-teacher', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        meetings: recap.items,
        academicYearName: activeAy?.name || '2026/2027',
        teacherName: teacher?.full_name || undefined,
        teacherNip: teacher?.nip || undefined,
        subjectName: subj?.name || undefined,
        monthLabel: month ? monthNames[month - 1] : 'Semua Bulan',
        yearLabel: year ? String(year) : String(new Date().getFullYear()),
        template: tpl,
        signatureConfig: sigCfg,
        settings: state.settings,
      }),
    });
    if (!res.ok) throw new Error('Gagal membuat PDF Daftar Hadir Guru Mata Pelajaran.');
    return { blob: await res.blob(), filename: 'Daftar_Hadir_Guru_Mapel.pdf' };
  }

  // 3. Daily / Monthly Attendance PDF
  if (pathname === '/api/attendance/export-pdf') {
    const classId = Number(qp.get('class_id'));
    const ayId = Number(qp.get('academic_year_id') || 1);
    const semester = qp.get('semester') === 'Genap' ? 'Genap' : 'Ganjil';
    const year = Number(qp.get('year') || new Date().getFullYear());
    const month = Number(qp.get('month') || new Date().getMonth() + 1);
    const daysInMonth = new Date(year, month, 0).getDate();
    const cls = state.classes.find((c) => c.id === classId);
    const ay = state.academicYears.find((a) => a.id === ayId);
    const clsStudents = state.students.filter((s) => s.class_id === classId && s.status === 'aktif');
    const monthPrefix = `${year}-${String(month).padStart(2, '0')}`;
    const sessions = state.dailyAttendance.filter(
      (s) => s.classId === classId && s.academicYearId === ayId && s.semester === semester && s.sessionDate.startsWith(monthPrefix),
    );
    const holidays: Record<number, { is_holiday: boolean; notes?: string }> = {};
    for (let d = 1; d <= daysInMonth; d++) {
      const dISO = `${monthPrefix}-${String(d).padStart(2, '0')}`;
      const dow = new Date(Date.UTC(year, month - 1, d)).getUTCDay();
      const sess = sessions.find((s) => s.sessionDate === dISO);
      const hol = state.holidays.find((h) => dISO >= h.start_date && dISO <= h.end_date && (h.scope === 'all' || h.class_ids.includes(classId)));
      if (dow === 0 || dow === 6 || sess?.isHoliday || hol) {
        holidays[d] = { is_holiday: true, notes: hol?.title || sess?.holidayNote || 'Libur' };
      }
    }
    const rows = clsStudents.map((st) => {
      const dayMap: Record<number, string> = {};
      let sakit = 0, izin = 0, alpha = 0;
      for (let d = 1; d <= daysInMonth; d++) {
        const dISO = `${monthPrefix}-${String(d).padStart(2, '0')}`;
        const sess = sessions.find((s) => s.sessionDate === dISO);
        const m = holidays[d]?.is_holiday ? 'LIBUR' : sess?.recordsMap?.[String(st.id)] || '';
        dayMap[d] = m;
        if (m === 'S') sakit++;
        else if (m === 'I') izin++;
        else if (m === 'A') alpha++;
      }
      return { nis: st.nis, full_name: st.full_name, dayMap, sakit, izin, alpha };
    });

    const tpl =
      state.printTemplates.find((t) => t.id === 'default_daily_student') ||
      createDefaultPrintTemplate('daily_student');
    const sigCfg = state.signatureSettings.daily_student || createDefaultSignatureConfig('daily_student');

    const res = await fetch('/api/render/pdf/daily-attendance', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        academicYearName: ay?.name || '2026/2027',
        className: cls?.name || '-',
        homeroomTeacher: cls?.homeroom_teacher || '',
        homeroomNip: cls?.homeroom_nip || '',
        year,
        month,
        daysInMonth,
        holidays,
        rows,
        template: tpl,
        signatureConfig: sigCfg,
        settings: state.settings,
      }),
    });
    if (!res.ok) throw new Error('Gagal membuat PDF Daftar Hadir.');
    return { blob: await res.blob(), filename: `Daftar_Hadir_Kelas_${cls?.name || 'Siswa'}.pdf` };
  }

  // 4. Attendance Excel Export
  if (pathname === '/api/attendance/export-excel') {
    const classId = Number(qp.get('class_id'));
    const ayId = Number(qp.get('academic_year_id') || 1);
    const semester = qp.get('semester') === 'Genap' ? 'Genap' : 'Ganjil';
    const year = Number(qp.get('year') || new Date().getFullYear());
    const month = Number(qp.get('month') || new Date().getMonth() + 1);
    const cls = state.classes.find((c) => c.id === classId);
    const ay = state.academicYears.find((a) => a.id === ayId);
    const clsStudents = state.students.filter((s) => s.class_id === classId && s.status === 'aktif');
    const daysInMonth = new Date(year, month, 0).getDate();
    const monthPrefix = `${year}-${String(month).padStart(2, '0')}`;
    const sessions = state.dailyAttendance.filter(
      (s) => s.classId === classId && s.academicYearId === ayId && s.semester === semester && s.sessionDate.startsWith(monthPrefix),
    );
    const rows = clsStudents.map((st) => {
      const dayMap: Record<number, string> = {};
      let totalRecorded = 0;
      for (let d = 1; d <= daysInMonth; d++) {
        const dISO = `${monthPrefix}-${String(d).padStart(2, '0')}`;
        const sess = sessions.find((s) => s.sessionDate === dISO);
        const m = sess?.recordsMap?.[String(st.id)] || '';
        if (m) {
          dayMap[d] = m;
          totalRecorded++;
        }
      }
      return { nis: st.nis, full_name: st.full_name, dayMap, totalRecorded };
    });
    const res = await fetch('/api/render/excel/attendance', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'monthly',
        settings: state.settings,
        className: cls?.name || '-',
        academicYearName: ay?.name || '2026/2027',
        semester,
        year,
        month,
        daysInMonth,
        rows,
      }),
    });
    if (!res.ok) throw new Error('Gagal membuat Excel Absensi.');
    return { blob: await res.blob(), filename: `Daftar_Hadir_Kelas_${cls?.name || 'Siswa'}.xlsx` };
  }

  // 5. Outgoing Letter PDF
  const outPdfMatch = /^\/api\/outgoing-letters\/(\d+)\/pdf$/.exec(pathname);
  if (outPdfMatch) {
    const id = Number(outPdfMatch[1]);
    const letter = state.outgoingLetters.find((l) => l.id === id);
    if (!letter) throw new Error('Surat keluar tidak ditemukan.');
    const lh = state.letterheads.find((h) => h.id === letter.letterhead_id) || state.letterheads[0] || null;
    const res = await fetch('/api/render/pdf/outgoing-letter', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ letter: { ...letter, letterhead: lh }, settings: state.settings }),
    });
    if (!res.ok) throw new Error('Gagal membuat PDF Surat Keluar.');
    return { blob: await res.blob(), filename: `Surat_${letter.id}.pdf` };
  }

  // 6. Custom Attendance Sheet PDF
  const custPdfMatch = /^\/api\/custom-attendance\/sheets\/(\d+)\/export-pdf$/.exec(pathname);
  if (custPdfMatch) {
    const id = Number(custPdfMatch[1]);
    const sheet = state.customSheets.find((s) => s.id === id);
    if (!sheet) throw new Error('Lembar daftar hadir tidak ditemukan.');
    const res = await fetch('/api/render/pdf/custom-attendance', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sheet, settings: state.settings }),
    });
    if (!res.ok) throw new Error('Gagal membuat PDF Daftar Hadir Khusus.');
    return { blob: await res.blob(), filename: `${sheet.title.replace(/\s+/g, '_')}.pdf` };
  }

  // 7. Student Excel Import Template
  if (pathname === '/api/students/import-template') {
    const res = await fetch('/api/render/excel/student-template');
    if (!res.ok) throw new Error('Gagal mengunduh template siswa.');
    return { blob: await res.blob(), filename: 'template_impor_siswa_sddk04.xlsx' };
  }

  // 8. Leger PDF
  if (pathname === '/api/leger/export-pdf') {
    const ayId = Number(qp.get('academic_year_id') || 1);
    const semester = qp.get('semester') === 'Genap' ? 'Genap' : 'Ganjil';
    const classId = Number(qp.get('class_id') || 1);
    const cls = state.classes.find((c) => c.id === classId);
    const ay = state.academicYears.find((a) => a.id === ayId);
    const sheet = state.legerSheets.find((l) => l.academic_year_id === ayId && l.semester === semester && l.class_id === classId);
    const clsStudents = state.students.filter((s) => s.class_id === classId && s.status === 'aktif');
    const res = await fetch('/api/render/pdf/leger', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        settings: state.settings,
        data: {
          academicYearName: ay?.name || '2026/2027',
          semester,
          className: cls?.name || '-',
          homeroomTeacher: cls?.homeroom_teacher || '',
          homeroomNip: cls?.homeroom_nip || '',
          documentYear: String(new Date().getFullYear()),
          ekskulName: sheet?.ekskul_name || 'PRAMUKA',
          subjectsConfig: sheet?.subjects_config || [],
          rows: clsStudents.map((st) => {
            const e = sheet?.entries?.[String(st.id)];
            const vals = Object.values(e?.scores || {}).filter((v): v is number => typeof v === 'number');
            const total = vals.reduce((a, b) => a + b, 0);
            return {
              full_name: st.full_name,
              nisn: st.nisn,
              nis: st.nis,
              scores: e?.scores || {},
              total_score: total,
              average_score: vals.length > 0 ? total / vals.length : 0,
              filled_count: vals.length,
              sick_count: e?.sick_count || 0,
              permit_count: e?.permit_count || 0,
              alpha_count: e?.alpha_count || 0,
              extracurricular_name: e?.extracurricular_name || 'PRAMUKA',
              extracurricular_predicate: e?.extracurricular_predicate || '',
            };
          }),
        },
      }),
    });
    if (!res.ok) throw new Error('Gagal membuat PDF Leger.');
    return { blob: await res.blob(), filename: `Leger_Kelas_${cls?.name || 'Siswa'}.pdf` };
  }

  throw new Error('Endpoint unduhan tidak tersedia atau belum didukung.');
}

export async function downloadSubjectTeacherPdfDirect(payload: {
  template: PrintTemplateConfig;
  teacherId?: number | null;
  subjectId?: number | null;
  classId?: number | null;
  month?: number | null;
  year?: number | null;
}): Promise<void> {
  const state = await getDbState();
  const recap = computeSubjectTeacherRecap(state.subjectTeacherMeetings, {
    teacherId: payload.teacherId ?? null,
    subjectId: payload.subjectId ?? null,
    classId: payload.classId ?? null,
    month: payload.month ?? null,
    year: payload.year ?? null,
  });
  const teacher = payload.teacherId ? state.teachers.find((t) => t.id === payload.teacherId) : undefined;
  const subj = payload.subjectId ? state.subjects.find((s) => s.id === payload.subjectId) : undefined;
  const activeAy = state.academicYears.find((a) => a.is_active === 1) || state.academicYears[0];
  const monthNames = [
    'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
    'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember',
  ];
  const sigCfg = state.signatureSettings.subject_teacher || createDefaultSignatureConfig('subject_teacher');

  const res = await fetch('/api/render/pdf/subject-teacher', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      meetings: recap.items,
      academicYearName: activeAy?.name || '2026/2027',
      teacherName: teacher?.full_name || undefined,
      teacherNip: teacher?.nip || undefined,
      subjectName: subj?.name || undefined,
      monthLabel: payload.month ? monthNames[payload.month - 1] : 'Semua Bulan',
      yearLabel: payload.year ? String(payload.year) : String(new Date().getFullYear()),
      template: payload.template,
      signatureConfig: sigCfg,
      settings: state.settings,
    }),
  });
  if (!res.ok) throw new Error('Gagal membuat PDF Daftar Hadir Guru Mata Pelajaran.');
  const blob = await res.blob();
  triggerBlobDownload(
    blob,
    `Daftar_Hadir_Guru_Mapel_${payload.template.paperSize}_${payload.template.orientation}.pdf`,
  );
}

export async function downloadDailyAttendancePdfDirect(payload: {
  template: PrintTemplateConfig;
  classId: number;
  academicYearId: number;
  semester: string;
  year: number;
  month: number;
}): Promise<void> {
  const state = await getDbState();
  const daysInMonth = new Date(payload.year, payload.month, 0).getDate();
  const cls = state.classes.find((c) => c.id === payload.classId);
  const ay = state.academicYears.find((a) => a.id === payload.academicYearId);
  const clsStudents = state.students.filter((s) => s.class_id === payload.classId && s.status === 'aktif');
  const monthPrefix = `${payload.year}-${String(payload.month).padStart(2, '0')}`;
  const sessions = state.dailyAttendance.filter(
    (s) => s.classId === payload.classId && s.academicYearId === payload.academicYearId && s.semester === payload.semester && s.sessionDate.startsWith(monthPrefix),
  );
  const holidays: Record<number, { is_holiday: boolean; notes?: string }> = {};
  for (let d = 1; d <= daysInMonth; d++) {
    const dISO = `${monthPrefix}-${String(d).padStart(2, '0')}`;
    const dow = new Date(Date.UTC(payload.year, payload.month - 1, d)).getUTCDay();
    const sess = sessions.find((s) => s.sessionDate === dISO);
    const hol = state.holidays.find((h) => dISO >= h.start_date && dISO <= h.end_date && (h.scope === 'all' || h.class_ids.includes(payload.classId)));
    if (dow === 0 || dow === 6 || sess?.isHoliday || hol) {
      holidays[d] = { is_holiday: true, notes: hol?.title || sess?.holidayNote || 'Libur' };
    }
  }
  const rows = clsStudents.map((st) => {
    const dayMap: Record<number, string> = {};
    let sakit = 0, izin = 0, alpha = 0;
    for (let d = 1; d <= daysInMonth; d++) {
      const dISO = `${monthPrefix}-${String(d).padStart(2, '0')}`;
      const sess = sessions.find((s) => s.sessionDate === dISO);
      const m = holidays[d]?.is_holiday ? 'LIBUR' : sess?.recordsMap?.[String(st.id)] || '';
      dayMap[d] = m;
      if (m === 'S') sakit++;
      else if (m === 'I') izin++;
      else if (m === 'A') alpha++;
    }
    return { nis: st.nis, full_name: st.full_name, dayMap, sakit, izin, alpha };
  });

  const sigCfg = state.signatureSettings.daily_student || createDefaultSignatureConfig('daily_student');
  const res = await fetch('/api/render/pdf/daily-attendance', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      academicYearName: ay?.name || '2026/2027',
      className: cls?.name || '-',
      homeroomTeacher: cls?.homeroom_teacher || '',
      homeroomNip: cls?.homeroom_nip || '',
      year: payload.year,
      month: payload.month,
      daysInMonth,
      holidays,
      rows,
      template: payload.template,
      signatureConfig: sigCfg,
      settings: state.settings,
    }),
  });
  if (!res.ok) throw new Error('Gagal membuat PDF Daftar Hadir.');
  const blob = await res.blob();
  triggerBlobDownload(
    blob,
    `Daftar_Hadir_Kelas_${cls?.name || 'Siswa'}_${payload.template.paperSize}_${payload.template.orientation}.pdf`,
  );
}

export async function downloadFileAuthenticated(url: string, fallbackName: string): Promise<void> {
  const { blob, filename } = await renderBlobFromUrl(url);
  triggerBlobDownload(blob, filename || fallbackName);
}

export async function fetchPreviewBlobUrl(url: string): Promise<string> {
  const { blob } = await renderBlobFromUrl(url);
  return URL.createObjectURL(blob);
}

export function formatDateId(isoDate: string | null | undefined): string {
  if (!isoDate) return '-';
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDate.trim());
  if (!match) return isoDate;
  const months = [
    'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
    'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember',
  ];
  const m = Number(match[2]);
  if (m < 1 || m > 12) return isoDate;
  return `${Number(match[3])} ${months[m - 1]} ${match[1]}`;
}

export function formatBytes(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
