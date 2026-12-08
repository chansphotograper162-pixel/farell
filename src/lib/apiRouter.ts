import { auth } from './firebase';
import {
  appendActivityLog,
  commitLocalIfNeeded,
  getActiveAuthUser,
  getDbState,
  isCloudFirestoreActive,
  persistDoc,
  persistSubjectMeetingDoc,
  persistTeacherDoc,
  removeDoc,
  restoreFullDatabaseState,
} from './dataStore';
import {
  ALL_PERMISSIONS,
  createInitialSeedState,
  type AppDatabaseState,
  type ArchiveRecord,
  type BackupMetadataRecord,
  type CustomSheetRecord,
  type DailyAttendanceSession,
  type IncomingLetterRecord,
  type LegerSheetRecord,
  type OutgoingLetterRecord,
  type StudentRecord,
  type SubjectStudentSession,
} from './seedData';
import {
  computeSubjectTeacherRecap,
  detectDuplicateMeetings,
  getJakartaDayName,
  getNowJakartaISO,
  getTodayJakartaISO,
  validateSubjectMeetingRow,
  type SubjectMeetingStatus,
  type SubjectTeacherMeetingRecord,
} from '../utils/subjectTeacherLogic';
import {
  createDefaultPrintTemplate,
  type PrintDocScope,
  type PrintTemplateConfig,
} from '../utils/printLayoutLogic';
import {
  createDefaultSignatureConfig,
  type SignatureConfig,
  type SignatureDocScope,
} from '../utils/signatureLogic';

function parseBody(body: BodyInit | null | undefined): Record<string, unknown> {
  if (!body) return {};
  if (typeof body === 'string') {
    try {
      return JSON.parse(body) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return {};
}

async function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Gagal membaca file.'));
    reader.readAsDataURL(file);
  });
}

function getDaysInMonth(year: number, month: number): number {
  return new Date(year, month, 0).getDate();
}

function isWeekend(year: number, month: number, day: number): boolean {
  const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return dow === 0 || dow === 6;
}

function matchHoliday(dateISO: string, classId: number | null, state: AppDatabaseState) {
  return state.holidays.find((h) => {
    if (dateISO < h.start_date || dateISO > h.end_date) return false;
    return h.scope === 'all' || !classId || h.class_ids.includes(classId);
  });
}

function nextNumericId(arr: Array<{ id: number }>): number {
  return arr.reduce((max, item) => Math.max(max, Number(item.id || 0)), 0) + 1;
}

export async function dispatchLocalApiRequest<T = unknown>(
  url: string,
  options: RequestInit = {},
): Promise<T> {
  const method = (options.method || 'GET').toUpperCase();
  const parsedUrl = new URL(url, 'http://localhost');
  const pathname = parsedUrl.pathname;
  const qp = parsedUrl.searchParams;
  const state = await getDbState();
  const now = getNowJakartaISO();
  const activeUser = getActiveAuthUser();
  const actorUid = auth.currentUser?.uid || 'local-operator';
  const actorName = activeUser?.fullName || 'Operator Sekolah';

  // --- AUTH ---
  if (pathname === '/api/auth/status') {
    return {
      authenticated: Boolean(activeUser),
      googleLoginEnabled: state.settings.google_login_enabled !== '0',
      user: activeUser,
      settings: state.settings,
      school: {
        school_name: state.settings.school_name || 'SD NEGERI DURI KOSAMBI 04 PAGI',
        npsn: state.settings.npsn || '20202080',
        jenjang: state.settings.jenjang || 'SD',
        status_sekolah: state.settings.status_sekolah || 'Negeri',
        logo_path: state.settings.logo_path || '/assets/logo-jaya-raya.jpg',
      },
    } as T;
  }

  if (pathname === '/api/auth/session-verify' && method === 'POST') {
    if (!activeUser) {
      throw new Error('Sesi pengguna belum aktif.');
    }
    return { ok: true, user: activeUser, settings: state.settings } as T;
  }

  if (pathname === '/api/auth/login' && method === 'POST') {
    const b = parseBody(options.body);
    const uname = String(b.username || '').trim().toLowerCase();
    const pwd = String(b.password || '');
    if (!uname || !pwd) {
      throw new Error('Username dan kata sandi wajib diisi.');
    }
    const matched = state.users.find(
      (u) => u.is_active !== 0 && (u.username.toLowerCase() === uname || (u.email || '').toLowerCase() === uname),
    );
    if (!matched) {
      throw new Error('Akun tidak ditemukan. Silakan masuk dengan Google atau Mode Operator.');
    }
    if (pwd.length < 4) {
      throw new Error('Kata sandi tidak valid.');
    }
    return {
      token: `sddk1.${matched.id}.${Date.now()}`,
      user: matched,
      settings: state.settings,
    } as T;
  }

  if (pathname === '/api/auth/forgot-password' && method === 'POST') {
    const b = parseBody(options.body);
    await appendActivityLog({
      action: `Permintaan reset sandi (${String(b.identifier || '-')})`,
      module: 'Autentikasi',
    });
    return {
      ok: true,
      message: 'Permintaan reset sandi dicatat. Hubungi Administrator atau gunakan login Google.',
    } as T;
  }

  if (pathname === '/api/auth/change-password' && method === 'POST') {
    await appendActivityLog({ action: 'Memperbarui kata sandi akun', module: 'Autentikasi' });
    return { ok: true, message: 'Pengaturan keamanan akun berhasil diperbarui.' } as T;
  }

  if (pathname === '/api/auth/logout') {
    return { ok: true } as T;
  }

  // --- DASHBOARD ---
  if (pathname === '/api/dashboard') {
    const activeStudents = state.students.filter((s) => s.status === 'aktif').length;
    const today = getTodayJakartaISO();
    const dow = new Date(`${today}T00:00:00Z`).getUTCDay();
    const isWeekendToday = dow === 0 || dow === 6;
    const hol = matchHoliday(today, null, state);
    const activeClasses = state.classes.filter((c) => c.is_active !== 0 && c.is_archived !== 1);
    const todaySessions = state.dailyAttendance.filter((s) => s.sessionDate === today);
    let todayHadir = 0, todaySakit = 0, todayIzin = 0, todayAlpha = 0;
    const filledClassIds = new Set<number>();
    for (const s of todaySessions) {
      filledClassIds.add(s.classId);
      for (const val of Object.values(s.recordsMap)) {
        if (val === 'H') todayHadir++;
        else if (val === 'S') todaySakit++;
        else if (val === 'I') todayIzin++;
        else if (val === 'A') todayAlpha++;
      }
    }
    const unfilledClassesToday = isWeekendToday || hol
      ? []
      : activeClasses.filter((c) => !filledClassIds.has(c.id)).map((c) => ({ id: c.id, name: c.name }));

    const recapMeetings = computeSubjectTeacherRecap(state.subjectTeacherMeetings, {});
    const attendanceByClass = activeClasses.slice(0, 8).map((c) => {
      const clsSess = state.dailyAttendance.filter((s) => s.classId === c.id);
      let h = 0, s = 0, i = 0, a = 0;
      for (const sess of clsSess) {
        for (const v of Object.values(sess.recordsMap)) {
          if (v === 'H') h++;
          else if (v === 'S') s++;
          else if (v === 'I') i++;
          else if (v === 'A') a++;
        }
      }
      return { class_name: c.name, hadir: h, sakit: s, izin: i, alpha: a };
    });

    const mSums = attendanceByClass.reduce(
      (acc, cur) => ({
        hadir: acc.hadir + cur.hadir,
        sakit: acc.sakit + cur.sakit,
        izin: acc.izin + cur.izin,
        alpha: acc.alpha + cur.alpha,
      }),
      { hadir: 0, sakit: 0, izin: 0, alpha: 0 },
    );

    return {
      todayISO: today,
      isWeekendToday,
      todayHoliday: hol ? { title: hol.title, holiday_type: hol.holiday_type } : null,
      stats: {
        totalArchives: state.archives.length,
        totalIncoming: state.incomingLetters.length,
        totalOutgoing: state.outgoingLetters.length,
        outgoingDraftCount: state.outgoingLetters.filter((l) => l.status === 'Draft').length,
        outgoingFinalCount: state.outgoingLetters.filter((l) => l.status !== 'Draft').length,
        totalStudents: activeStudents,
        totalTeachersStaff: state.teachers.filter((t) => t.is_active !== 0).length,
        totalClasses: activeClasses.length,
        totalUsers: state.users.length,
        unfilledClassesCount: unfilledClassesToday.length,
        todayHadir,
        todaySakit,
        todayIzin,
        todayAlpha,
        subjectMeetingsCount: recapMeetings.summary.totalMeetings,
        subjectTotalJp: recapMeetings.summary.totalJp,
      },
      unfilledClassesToday,
      upcomingHolidays: state.holidays.filter((h) => h.end_date >= today).slice(0, 5),
      charts: {
        lettersMonthly: {
          labels: ['Jul', 'Agt', 'Sep', 'Okt', 'Nov', 'Des'],
          incoming: [2, 3, 4, 2, 5, state.incomingLetters.length],
          outgoing: [1, 2, 3, 4, 3, state.outgoingLetters.length],
        },
        archivesActivity: {
          labels: ['Jul', 'Agt', 'Sep', 'Okt', 'Nov', 'Des'],
          uploads: [1, 2, 1, 3, 2, state.archives.length],
          byCategory: [{ category: 'SK & Kurikulum', count: state.archives.length }],
        },
        attendanceStatusMonth: mSums.hadir + mSums.sakit + mSums.izin + mSums.alpha > 0
          ? mSums
          : { hadir: 95, sakit: 2, izin: 2, alpha: 1 },
        attendanceByClass,
      },
      recentActivities: state.activityLogs.slice(0, 10),
    } as T;
  }

  // --- SETTINGS ---
  if (pathname === '/api/settings' && method === 'GET') {
    return { settings: state.settings } as T;
  }

  if (pathname === '/api/settings' && method === 'PUT') {
    const body = parseBody(options.body);
    const updates = (body.settings as Record<string, string>) || body;
    for (const [k, v] of Object.entries(updates)) {
      const val = String(v ?? '');
      state.settings[k] = val;
      await persistDoc('school_settings', k, {
        settingKey: k,
        settingValue: val,
        updatedByUid: actorUid,
        updatedAt: now,
      });
    }
    await appendActivityLog({ action: 'Memperbarui pengaturan sekolah', module: 'Pengaturan' });
    return { ok: true, settings: state.settings, message: 'Pengaturan sekolah berhasil disimpan.' } as T;
  }

  if (pathname === '/api/settings/asset' && method === 'POST' && options.body instanceof FormData) {
    const assetKey = String(options.body.get('asset_key') || '');
    const file = options.body.get('file') as File | null;
    if (!file) throw new Error('File gambar tidak ditemukan.');
    const dataUrl = await fileToDataUrl(file);
    if (dataUrl.length > 450000) {
      throw new Error('Ukuran gambar terlalu besar (maksimal ~300 KB setelah dikodekan).');
    }
    state.settings[assetKey] = dataUrl;
    await persistDoc('school_settings', assetKey, {
      settingKey: assetKey,
      settingValue: dataUrl,
      updatedByUid: actorUid,
      updatedAt: now,
    });
    await appendActivityLog({ action: `Mengunggah aset visual (${assetKey})`, module: 'Pengaturan' });
    return { ok: true, setting_key: assetKey, value: dataUrl, message: 'Aset visual berhasil disimpan.' } as T;
  }

  // --- SIGNATURE SETTINGS (INDEPENDENT PER DOC SCOPE) ---
  const sigMatch = /^\/api\/signature-settings\/(daily_student|subject_teacher)(\/reset)?$/.exec(pathname);
  if (sigMatch) {
    const scope = sigMatch[1] as SignatureDocScope;
    const isReset = Boolean(sigMatch[2]);
    if (method === 'GET') {
      return { setting: state.signatureSettings[scope] || createDefaultSignatureConfig(scope) } as T;
    }
    if (method === 'POST' && isReset) {
      const def = { ...createDefaultSignatureConfig(scope), updatedByUid: actorUid, updatedAt: now };
      state.signatureSettings[scope] = def;
      await persistDoc('signature_settings', scope, def as unknown as Record<string, unknown>);
      await appendActivityLog({
        action: `Mengembalikan pengaturan tanda tangan (${scope}) ke default`,
        module: 'Pengaturan Tanda Tangan',
      });
      return { ok: true, setting: def, message: 'Pengaturan tanda tangan dikembalikan ke default.' } as T;
    }
    if (method === 'PUT') {
      const body = parseBody(options.body);
      const next: SignatureConfig = {
        ...createDefaultSignatureConfig(scope),
        ...state.signatureSettings[scope],
        ...(body as Partial<SignatureConfig>),
        docScope: scope,
        updatedByUid: actorUid,
        updatedAt: now,
      };
      state.signatureSettings[scope] = next;
      await persistDoc('signature_settings', scope, next as unknown as Record<string, unknown>);
      await appendActivityLog({
        action: `Memperbarui pengaturan tanda tangan (${scope === 'daily_student' ? 'Absensi Siswa' : 'Guru Mapel'})`,
        module: 'Pengaturan Tanda Tangan',
      });
      return { ok: true, setting: next, message: 'Pengaturan tanda tangan berhasil disimpan.' } as T;
    }
  }

  // --- PRINT TEMPLATES & SETTINGS (SEPARATE PER DOC SCOPE) ---
  if (pathname === '/api/print-templates' && method === 'GET') {
    const scopeKey = qp.get('scope');
    const items = scopeKey
      ? state.printTemplates.filter((t) => t.scopeKey === scopeKey)
      : state.printTemplates;
    return { items } as T;
  }

  if (pathname === '/api/print-templates' && method === 'POST') {
    const body = parseBody(options.body) as Partial<PrintTemplateConfig>;
    const scopeKey = (body.scopeKey || 'subject_teacher') as PrintDocScope;
    const id = String(body.id || `tpl_${scopeKey}_${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, '_');
    const item: PrintTemplateConfig = {
      ...createDefaultPrintTemplate(scopeKey),
      ...body,
      id,
      scopeKey,
      name: String(body.name || 'Template Cetak Baru').trim(),
      isDefault: Boolean(body.isDefault),
      updatedByUid: actorUid,
      updatedAt: now,
    };
    const existingIdx = state.printTemplates.findIndex((t) => t.id === id);
    if (existingIdx >= 0) state.printTemplates[existingIdx] = item;
    else state.printTemplates.push(item);
    await persistDoc('print_templates', item.id, item as unknown as Record<string, unknown>);
    await appendActivityLog({ action: `Menyimpan template cetak "${item.name}"`, module: 'Template Cetak' });
    return { ok: true, item, message: 'Template cetak berhasil disimpan.' } as T;
  }

  const ptMatch = /^\/api\/print-templates\/([a-zA-Z0-9_-]+)(\/reset)?$/.exec(pathname);
  if (ptMatch) {
    const id = ptMatch[1];
    const isReset = Boolean(ptMatch[2]);
    if (method === 'POST' && isReset) {
      const current = state.printTemplates.find((t) => t.id === id);
      const scope = (current?.scopeKey || id.replace(/^default_/, '') || 'subject_teacher') as PrintDocScope;
      const resetItem = { ...createDefaultPrintTemplate(scope), id, updatedByUid: actorUid, updatedAt: now };
      const idx = state.printTemplates.findIndex((t) => t.id === id);
      if (idx >= 0) state.printTemplates[idx] = resetItem;
      else state.printTemplates.push(resetItem);
      await persistDoc('print_templates', id, resetItem as unknown as Record<string, unknown>);
      return { ok: true, item: resetItem, message: 'Pengaturan cetak dikembalikan ke pengaturan awal.' } as T;
    }
    if (method === 'PUT') {
      const body = parseBody(options.body) as Partial<PrintTemplateConfig>;
      const idx = state.printTemplates.findIndex((t) => t.id === id);
      const base = idx >= 0
        ? state.printTemplates[idx]
        : createDefaultPrintTemplate((body.scopeKey || 'subject_teacher') as PrintDocScope);
      const updated: PrintTemplateConfig = {
        ...base,
        ...body,
        id,
        updatedByUid: actorUid,
        updatedAt: now,
      };
      if (idx >= 0) state.printTemplates[idx] = updated;
      else state.printTemplates.push(updated);
      await persistDoc('print_templates', id, updated as unknown as Record<string, unknown>);
      await appendActivityLog({ action: `Memperbarui pengaturan cetak (${updated.name})`, module: 'Template Cetak' });
      return { ok: true, item: updated, message: 'Pengaturan cetak berhasil disimpan.' } as T;
    }
    if (method === 'DELETE') {
      state.printTemplates = state.printTemplates.filter((t) => t.id !== id);
      await removeDoc('print_templates', id);
      return { ok: true, message: 'Template cetak dihapus.' } as T;
    }
  }

  // --- LEGACY PRINT SETTINGS COMPATIBILITY ---
  if (pathname === '/api/attendance/print-settings') {
    const dailyTpl =
      state.printTemplates.find((t) => t.id === 'default_daily_student') ||
      createDefaultPrintTemplate('daily_student');
    if (method === 'GET') {
      return {
        settings: {
          paper_size: dailyTpl.paperSize,
          orientation: dailyTpl.orientation,
          f4_width_mm: dailyTpl.f4WidthMm,
          f4_height_mm: dailyTpl.f4HeightMm,
          custom_width_mm: dailyTpl.customWidthMm,
          custom_height_mm: dailyTpl.customHeightMm,
          unit: dailyTpl.unit,
          fit_one_page: dailyTpl.fitOnePage,
          shrink_percent: dailyTpl.scalePercent,
          row_height_px: dailyTpl.rowHeightPx,
          font_size_pt: dailyTpl.fontSizePt,
          font_family: dailyTpl.fontFamily,
          line_height: dailyTpl.lineHeight,
          margin_top_mm: dailyTpl.marginTopMm,
          margin_bottom_mm: dailyTpl.marginBottomMm,
          margin_left_mm: dailyTpl.marginLeftMm,
          margin_right_mm: dailyTpl.marginRightMm,
          show_totals: dailyTpl.showTotals,
          show_signatures: dailyTpl.showSignatures,
          show_holidays_gray: dailyTpl.showHolidaysGray,
        },
      } as T;
    }
    if (method === 'PUT') {
      const b = parseBody(options.body);
      const updated: PrintTemplateConfig = {
        ...dailyTpl,
        paperSize: (b.paper_size as PrintTemplateConfig['paperSize']) || dailyTpl.paperSize,
        orientation: (b.orientation as PrintTemplateConfig['orientation']) || dailyTpl.orientation,
        f4WidthMm: Number(b.f4_width_mm ?? dailyTpl.f4WidthMm),
        f4HeightMm: Number(b.f4_height_mm ?? dailyTpl.f4HeightMm),
        customWidthMm: Number(b.custom_width_mm ?? dailyTpl.customWidthMm),
        customHeightMm: Number(b.custom_height_mm ?? dailyTpl.customHeightMm),
        unit: (b.unit as PrintTemplateConfig['unit']) || dailyTpl.unit,
        fitOnePage: Boolean(b.fit_one_page),
        scalePercent: Number(b.shrink_percent ?? dailyTpl.scalePercent),
        rowHeightPx: Number(b.row_height_px ?? dailyTpl.rowHeightPx),
        fontSizePt: Number(b.font_size_pt ?? dailyTpl.fontSizePt),
        fontFamily: (b.font_family as PrintTemplateConfig['fontFamily']) || dailyTpl.fontFamily,
        lineHeight: Number(b.line_height ?? dailyTpl.lineHeight),
        marginTopMm: Number(b.margin_top_mm ?? dailyTpl.marginTopMm),
        marginBottomMm: Number(b.margin_bottom_mm ?? dailyTpl.marginBottomMm),
        marginLeftMm: Number(b.margin_left_mm ?? dailyTpl.marginLeftMm),
        marginRightMm: Number(b.margin_right_mm ?? dailyTpl.marginRightMm),
        showTotals: b.show_totals !== false,
        showSignatures: b.show_signatures !== false,
        showHolidaysGray: b.show_holidays_gray !== false,
        updatedByUid: actorUid,
        updatedAt: now,
      };
      const idx = state.printTemplates.findIndex((t) => t.id === updated.id);
      if (idx >= 0) state.printTemplates[idx] = updated;
      else state.printTemplates.push(updated);
      await persistDoc('print_templates', updated.id, updated as unknown as Record<string, unknown>);
      return {
        settings: b,
        message: 'Pengaturan cetak absensi berhasil disimpan.',
      } as T;
    }
  }

  // --- SUBJECT TEACHER MEETINGS (ABSENSI GURU MATA PELAJARAN) ---
  if (pathname === '/api/subject-teacher-meetings' && method === 'GET') {
    const recap = computeSubjectTeacherRecap(state.subjectTeacherMeetings, {
      teacherId: qp.get('teacher_id') ? Number(qp.get('teacher_id')) : null,
      subjectId: qp.get('subject_id') ? Number(qp.get('subject_id')) : null,
      classId: qp.get('class_id') ? Number(qp.get('class_id')) : null,
      month: qp.get('month') ? Number(qp.get('month')) : null,
      year: qp.get('year') ? Number(qp.get('year')) : null,
      academicYearId: qp.get('academic_year_id') ? Number(qp.get('academic_year_id')) : null,
      dateFrom: qp.get('date_from') || null,
      dateTo: qp.get('date_to') || null,
      dayName: qp.get('day_name') || null,
      status: (qp.get('status') as SubjectMeetingStatus) || null,
    });
    return recap as T;
  }

  if (pathname === '/api/subject-teacher-meetings/batch' && method === 'POST') {
    const body = parseBody(options.body);
    const rows = Array.isArray(body.rows) ? (body.rows as Array<Record<string, unknown>>) : [];
    const allowDuplicate = Boolean(body.allow_duplicate);
    if (rows.length === 0) {
      throw new Error('Minimal satu baris pertemuan wajib diisi.');
    }

    const prepared: SubjectTeacherMeetingRecord[] = [];
    let runningId = nextNumericId(state.subjectTeacherMeetings);

    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const teacher = state.teachers.find((t) => t.id === Number(r.teacher_id));
      const subject = state.subjects.find((s) => s.id === Number(r.subject_id));
      const cls = state.classes.find((c) => c.id === Number(r.class_id));
      const sessionDate = String(r.session_date || '').trim();
      const dayName = getJakartaDayName(sessionDate);
      const validation = validateSubjectMeetingRow({
        teacherId: teacher?.id,
        subjectId: subject?.id,
        classId: cls?.id,
        sessionDate,
        dayName,
        teachingHour: String(r.teaching_hour || ''),
        jpCount: Number(r.jp_count ?? 0),
        startTime: String(r.start_time || ''),
        endTime: String(r.end_time || ''),
        status: String(r.status || ''),
        substituteTeacherName: r.substitute_teacher_name ? String(r.substitute_teacher_name) : null,
        notes: r.notes ? String(r.notes) : null,
      });
      if (!validation.valid) {
        throw new Error(`Baris #${i + 1}: ${validation.errors.join(' ')}`);
      }
      const [yStr, mStr] = sessionDate.split('-');
      prepared.push({
        id: runningId++,
        teacherId: teacher!.id,
        teacherName: teacher!.full_name,
        teacherNip: teacher!.nip || null,
        subjectId: subject!.id,
        subjectName: subject!.name,
        classId: cls!.id,
        className: cls!.name,
        academicYearId: Number(r.academic_year_id || state.academicYears.find((a) => a.is_active === 1)?.id || 1),
        semester: r.semester === 'Genap' ? 'Genap' : 'Ganjil',
        sessionDate,
        month: Number(mStr),
        year: Number(yStr),
        dayName,
        teachingHour: String(r.teaching_hour).trim(),
        jpCount: Number(r.jp_count),
        startTime: String(r.start_time || '07:00').trim(),
        endTime: String(r.end_time || '08:10').trim(),
        status: r.status as SubjectMeetingStatus,
        substituteTeacherName: r.substitute_teacher_name ? String(r.substitute_teacher_name).trim() : null,
        substituteTeacherNip: r.substitute_teacher_nip ? String(r.substitute_teacher_nip).trim() : null,
        isPlannedOnly: r.is_planned_only ? 1 : 0,
        notes: r.notes ? String(r.notes).trim() : null,
        editHistory: [
          {
            editedAt: now,
            editedByName: actorName,
            action: 'Dibuat',
            summary: `Pertemuan kelas ${cls!.name} (${subject!.code}, ${r.jp_count} JP) - ${r.status}`,
          },
        ],
        createdByUid: actorUid,
        createdByName: actorName,
        updatedByUid: actorUid,
        updatedByName: actorName,
        createdAt: now,
        updatedAt: now,
      });
    }

    const duplicates = detectDuplicateMeetings(prepared, state.subjectTeacherMeetings);
    if (duplicates.length > 0 && !allowDuplicate) {
      return {
        requiresConfirmation: true,
        warnings: duplicates,
        message: duplicates.map((d) => d.message).join(' '),
      } as T;
    }

    for (const item of prepared) {
      await persistSubjectMeetingDoc(item);
      state.subjectTeacherMeetings.push(item);
    }
    commitLocalIfNeeded(state);
    await appendActivityLog({
      action: `Menyimpan ${prepared.length} pertemuan Absensi Guru Mata Pelajaran`,
      module: 'Absensi Guru Mapel',
      details: `${prepared[0]?.teacherName} (${prepared[0]?.subjectName})`,
    });
    return {
      ok: true,
      items: prepared,
      message: `${prepared.length} catatan pertemuan mengajar berhasil disimpan permanen.`,
    } as T;
  }

  const stmMatch = /^\/api\/subject-teacher-meetings\/(\d+)$/.exec(pathname);
  if (stmMatch) {
    const id = Number(stmMatch[1]);
    const idx = state.subjectTeacherMeetings.findIndex((m) => m.id === id);
    if (idx < 0) throw new Error('Data pertemuan guru mata pelajaran tidak ditemukan.');

    if (method === 'PUT') {
      const r = parseBody(options.body);
      const existing = state.subjectTeacherMeetings[idx];
      const teacher = state.teachers.find((t) => t.id === Number(r.teacher_id ?? existing.teacherId));
      const subject = state.subjects.find((s) => s.id === Number(r.subject_id ?? existing.subjectId));
      const cls = state.classes.find((c) => c.id === Number(r.class_id ?? existing.classId));
      const sessionDate = String(r.session_date ?? existing.sessionDate).trim();
      const dayName = getJakartaDayName(sessionDate);
      const validation = validateSubjectMeetingRow({
        teacherId: teacher?.id,
        subjectId: subject?.id,
        classId: cls?.id,
        sessionDate,
        dayName,
        teachingHour: String(r.teaching_hour ?? existing.teachingHour),
        jpCount: Number(r.jp_count ?? existing.jpCount),
        startTime: String(r.start_time ?? existing.startTime),
        endTime: String(r.end_time ?? existing.endTime),
        status: String(r.status ?? existing.status),
        substituteTeacherName:
          r.substitute_teacher_name !== undefined
            ? (r.substitute_teacher_name as string | null)
            : existing.substituteTeacherName,
        notes: r.notes !== undefined ? (r.notes as string | null) : existing.notes,
      });
      if (!validation.valid) {
        throw new Error(validation.errors.join(' '));
      }
      const [yStr, mStr] = sessionDate.split('-');
      const updated: SubjectTeacherMeetingRecord = {
        ...existing,
        teacherId: teacher!.id,
        teacherName: teacher!.full_name,
        teacherNip: teacher!.nip || null,
        subjectId: subject!.id,
        subjectName: subject!.name,
        classId: cls!.id,
        className: cls!.name,
        academicYearId: Number(r.academic_year_id ?? existing.academicYearId),
        semester: r.semester === 'Genap' ? 'Genap' : r.semester === 'Ganjil' ? 'Ganjil' : existing.semester,
        sessionDate,
        month: Number(mStr),
        year: Number(yStr),
        dayName,
        teachingHour: String(r.teaching_hour ?? existing.teachingHour).trim(),
        jpCount: Number(r.jp_count ?? existing.jpCount),
        startTime: String(r.start_time ?? existing.startTime).trim(),
        endTime: String(r.end_time ?? existing.endTime).trim(),
        status: (r.status ?? existing.status) as SubjectMeetingStatus,
        substituteTeacherName:
          r.substitute_teacher_name !== undefined
            ? (r.substitute_teacher_name ? String(r.substitute_teacher_name).trim() : null)
            : existing.substituteTeacherName,
        substituteTeacherNip:
          r.substitute_teacher_nip !== undefined
            ? (r.substitute_teacher_nip ? String(r.substitute_teacher_nip).trim() : null)
            : existing.substituteTeacherNip,
        isPlannedOnly: r.is_planned_only !== undefined ? (r.is_planned_only ? 1 : 0) : existing.isPlannedOnly,
        notes: r.notes !== undefined ? (r.notes ? String(r.notes).trim() : null) : existing.notes,
        editHistory: [
          ...(existing.editHistory || []),
          {
            editedAt: now,
            editedByName: actorName,
            action: 'Diubah',
            summary: `Status: ${r.status ?? existing.status}, Kelas ${cls!.name}, ${r.jp_count ?? existing.jpCount} JP`,
          },
        ],
        updatedByUid: actorUid,
        updatedByName: actorName,
        updatedAt: now,
      };
      await persistSubjectMeetingDoc(updated);
      state.subjectTeacherMeetings[idx] = updated;
      commitLocalIfNeeded(state);
      await appendActivityLog({
        action: `Memperbarui pertemuan guru mapel #${id}`,
        module: 'Absensi Guru Mapel',
        entity_type: 'subject_teacher_meeting',
        entity_id: id,
        details: `${updated.teacherName} - ${updated.className} (${updated.sessionDate})`,
      });
      return { ok: true, item: updated, message: 'Catatan pertemuan berhasil diperbarui.' } as T;
    }

    if (method === 'DELETE') {
      const target = state.subjectTeacherMeetings[idx];
      await removeDoc('subject_teacher_meetings', String(id));
      state.subjectTeacherMeetings.splice(idx, 1);
      commitLocalIfNeeded(state);
      await appendActivityLog({
        action: `Menghapus pertemuan guru mapel #${id}`,
        module: 'Absensi Guru Mapel',
        details: `${target.teacherName} - ${target.className} (${target.sessionDate})`,
      });
      return { ok: true, message: 'Catatan pertemuan berhasil dihapus.' } as T;
    }
  }

  // --- STUDENTS & CLASSES & ACADEMIC YEARS ---
  if (pathname === '/api/students/academic-years') {
    if (method === 'GET') return { academic_years: state.academicYears } as T;
    if (method === 'POST') {
      const b = parseBody(options.body);
      const name = String(b.name || '').trim();
      if (!name) throw new Error('Nama tahun ajaran wajib diisi.');
      const newAy = {
        id: nextNumericId(state.academicYears),
        name,
        active_semester: (b.active_semester === 'Genap' ? 'Genap' : 'Ganjil') as 'Ganjil' | 'Genap',
        is_active: b.is_active ? 1 : 0,
        updatedAt: now,
      };
      if (newAy.is_active) {
        for (const a of state.academicYears) {
          a.is_active = 0;
          await persistDoc('academic_years', String(a.id), a);
        }
      }
      state.academicYears.unshift(newAy);
      await persistDoc('academic_years', String(newAy.id), newAy);
      if (b.auto_create_classes) {
        let nextClsId = nextNumericId(state.classes);
        for (let g = 1; g <= 6; g++) {
          for (const sec of ['A', 'B']) {
            const cls = {
              id: nextClsId++,
              name: `${g}${sec}`,
              grade_level: g,
              academic_year_id: newAy.id,
              academic_year_name: newAy.name,
              homeroom_teacher: `Wali Kelas ${g}${sec}`,
              homeroom_nip: '',
              is_active: 1,
              is_archived: 0,
              updatedAt: now,
            };
            state.classes.push(cls);
            await persistDoc('classes', String(cls.id), cls);
          }
        }
      }
      commitLocalIfNeeded(state);
      return { ok: true, academic_year: newAy } as T;
    }
  }

  const ayActMatch = /^\/api\/students\/academic-years\/(\d+)\/activate$/.exec(pathname);
  if (ayActMatch && method === 'PUT') {
    const id = Number(ayActMatch[1]);
    const b = parseBody(options.body);
    for (const a of state.academicYears) {
      a.is_active = a.id === id ? 1 : 0;
      if (a.id === id && (b.active_semester === 'Ganjil' || b.active_semester === 'Genap')) {
        a.active_semester = b.active_semester;
      }
      a.updatedAt = now;
      await persistDoc('academic_years', String(a.id), a);
    }
    commitLocalIfNeeded(state);
    return { ok: true } as T;
  }

  if (pathname === '/api/students/classes') {
    if (method === 'GET') {
      const includeArchived = qp.get('include_archived') === '1';
      const classesWithCount = state.classes
        .filter((c) => includeArchived || c.is_archived !== 1)
        .map((c) => ({
          ...c,
          student_count: state.students.filter((s) => s.class_id === c.id && s.status === 'aktif').length,
        }));
      return { classes: classesWithCount } as T;
    }
    if (method === 'POST') {
      const b = parseBody(options.body);
      const ayId = Number(b.academic_year_id);
      const ay = state.academicYears.find((a) => a.id === ayId);
      const newCls = {
        id: nextNumericId(state.classes),
        name: String(b.name || '').trim(),
        grade_level: Number(b.grade_level || 1),
        academic_year_id: ayId,
        academic_year_name: ay?.name || '2026/2027',
        homeroom_teacher: b.homeroom_teacher ? String(b.homeroom_teacher) : null,
        homeroom_nip: b.homeroom_nip ? String(b.homeroom_nip) : null,
        is_active: 1,
        is_archived: 0,
        updatedAt: now,
      };
      if (!newCls.name) throw new Error('Nama kelas wajib diisi.');
      state.classes.push(newCls);
      await persistDoc('classes', String(newCls.id), newCls);
      commitLocalIfNeeded(state);
      await appendActivityLog({ action: `Menambahkan kelas ${newCls.name}`, module: 'Data Kelas' });
      return { ok: true, item: newCls } as T;
    }
  }

  const clsIdMatch = /^\/api\/students\/classes\/(\d+)$/.exec(pathname);
  if (clsIdMatch) {
    const id = Number(clsIdMatch[1]);
    const idx = state.classes.findIndex((c) => c.id === id);
    if (idx < 0) throw new Error('Kelas tidak ditemukan.');
    if (method === 'PUT') {
      const b = parseBody(options.body);
      state.classes[idx] = {
        ...state.classes[idx],
        name: b.name ? String(b.name).trim() : state.classes[idx].name,
        grade_level: b.grade_level !== undefined ? Number(b.grade_level) : state.classes[idx].grade_level,
        homeroom_teacher:
          b.homeroom_teacher !== undefined ? (b.homeroom_teacher as string | null) : state.classes[idx].homeroom_teacher,
        homeroom_nip:
          b.homeroom_nip !== undefined ? (b.homeroom_nip as string | null) : state.classes[idx].homeroom_nip,
        is_archived: b.is_archived !== undefined ? Number(b.is_archived) : state.classes[idx].is_archived,
        updatedAt: now,
      };
      await persistDoc('classes', String(id), state.classes[idx]);
      commitLocalIfNeeded(state);
      return { ok: true, item: state.classes[idx] } as T;
    }
    if (method === 'DELETE') {
      await removeDoc('classes', String(id));
      state.classes.splice(idx, 1);
      commitLocalIfNeeded(state);
      return { ok: true } as T;
    }
  }

  if (pathname === '/api/students' && method === 'GET') {
    const q = (qp.get('q') || '').toLowerCase();
    const classId = qp.get('class_id') ? Number(qp.get('class_id')) : null;
    const ayId = qp.get('academic_year_id') ? Number(qp.get('academic_year_id')) : null;
    const status = qp.get('status') || '';
    const items = state.students.filter((s) => {
      if (classId && s.class_id !== classId) return false;
      if (ayId && s.academic_year_id !== ayId) return false;
      if (status && s.status !== status) return false;
      if (q && !s.full_name.toLowerCase().includes(q) && !s.nis.toLowerCase().includes(q) && !(s.nisn || '').includes(q)) return false;
      return true;
    });
    return { items, total: items.length, totalPages: 1 } as T;
  }

  if (pathname === '/api/students' && method === 'POST') {
    const b = parseBody(options.body);
    const cls = state.classes.find((c) => c.id === Number(b.class_id));
    const item: StudentRecord = {
      id: nextNumericId(state.students),
      nis: String(b.nis || '').trim(),
      nisn: b.nisn ? String(b.nisn).trim() : null,
      full_name: String(b.full_name || '').trim(),
      gender: b.gender === 'P' ? 'P' : 'L',
      class_id: cls ? cls.id : null,
      class_name: cls ? cls.name : null,
      academic_year_id: Number(b.academic_year_id || 1),
      birth_place: b.birth_place ? String(b.birth_place) : null,
      birth_date: b.birth_date ? String(b.birth_date) : null,
      parent_name: b.parent_name ? String(b.parent_name) : null,
      parent_phone: b.parent_phone ? String(b.parent_phone) : null,
      address: b.address ? String(b.address) : null,
      status: String(b.status || 'aktif'),
      updatedAt: now,
    };
    if (!item.full_name || !item.nis) throw new Error('Nama siswa dan NIS wajib diisi.');
    state.students.push(item);
    await persistDoc('students', String(item.id), item as unknown as Record<string, unknown>);
    commitLocalIfNeeded(state);
    return { ok: true, item } as T;
  }

  const stuMatch = /^\/api\/students\/(\d+)$/.exec(pathname);
  if (stuMatch) {
    const id = Number(stuMatch[1]);
    const idx = state.students.findIndex((s) => s.id === id);
    if (idx < 0) throw new Error('Siswa tidak ditemukan.');
    if (method === 'PUT') {
      const b = parseBody(options.body);
      const cls = b.class_id ? state.classes.find((c) => c.id === Number(b.class_id)) : undefined;
      state.students[idx] = {
        ...state.students[idx],
        ...(b as Partial<StudentRecord>),
        class_name: cls ? cls.name : state.students[idx].class_name,
        updatedAt: now,
      };
      await persistDoc('students', String(id), state.students[idx] as unknown as Record<string, unknown>);
      commitLocalIfNeeded(state);
      return { ok: true, item: state.students[idx] } as T;
    }
    if (method === 'DELETE') {
      await removeDoc('students', String(id));
      state.students.splice(idx, 1);
      commitLocalIfNeeded(state);
      return { ok: true } as T;
    }
  }

  if (pathname === '/api/students/roster-action' && method === 'POST') {
    const b = parseBody(options.body);
    const stuId = Number(b.student_id);
    const stu = state.students.find((s) => s.id === stuId);
    if (!stu) throw new Error('Siswa tidak ditemukan.');
    if (b.action_type === 'remove_from_class') {
      stu.class_id = null;
      stu.class_name = null;
    } else if (b.target_class_id) {
      const targetCls = state.classes.find((c) => c.id === Number(b.target_class_id));
      stu.class_id = targetCls?.id ?? stu.class_id;
      stu.class_name = targetCls?.name ?? stu.class_name;
    }
    stu.updatedAt = now;
    await persistDoc('students', String(stu.id), stu as unknown as Record<string, unknown>);
    commitLocalIfNeeded(state);
    return { ok: true, message: 'Perubahan anggota kelas berhasil disimpan.' } as T;
  }

  if (pathname === '/api/students/bulk-action' && method === 'POST') {
    const b = parseBody(options.body);
    const ids = Array.isArray(b.student_ids) ? (b.student_ids as number[]) : [];
    for (const id of ids) {
      const stu = state.students.find((s) => s.id === id);
      if (!stu) continue;
      if (b.action === 'set_status' && b.status) stu.status = String(b.status);
      if (b.action === 'move_class' && b.target_class_id) {
        const cls = state.classes.find((c) => c.id === Number(b.target_class_id));
        if (cls) {
          stu.class_id = cls.id;
          stu.class_name = cls.name;
        }
      }
      stu.updatedAt = now;
      await persistDoc('students', String(stu.id), stu as unknown as Record<string, unknown>);
    }
    commitLocalIfNeeded(state);
    return { ok: true, message: `${ids.length} siswa berhasil diperbarui.` } as T;
  }

  // --- MASTER DATA: TEACHERS, SUBJECTS, ASSIGNMENTS, HOLIDAYS, HOMEROOM, PARENTS, LETTERHEADS ---
  if (pathname === '/api/master/teachers') {
    if (method === 'GET') {
      const q = (qp.get('q') || '').toLowerCase();
      const cat = qp.get('category') || '';
      const activeOnly = qp.get('active_only') === '1';
      const items = state.teachers.filter((t) => {
        if (cat && t.category !== cat) return false;
        if (activeOnly && t.is_active !== 1) return false;
        if (q && !t.full_name.toLowerCase().includes(q) && !(t.nip || '').includes(q) && !(t.nuptk || '').includes(q)) return false;
        return true;
      });
      return { items } as T;
    }
    if (method === 'POST') {
      const b = parseBody(options.body);
      const fullName = String(b.full_name || '').trim();
      if (!fullName) throw new Error('Nama guru wajib diisi.');
      const newTeacher = {
        id: nextNumericId(state.teachers),
        full_name: fullName,
        nip: b.nip ? String(b.nip).trim() : null,
        nuptk: b.nuptk ? String(b.nuptk).trim() : null,
        nrk: b.nrk ? String(b.nrk).trim() : null,
        category: (b.category as typeof state.teachers[number]['category']) || 'guru_mapel',
        position: b.position ? String(b.position).trim() : null,
        employment_status: b.employment_status ? String(b.employment_status).trim() : 'PNS',
        subject_ids: Array.isArray(b.subject_ids) ? b.subject_ids.map(Number) : [],
        assigned_class_ids: Array.isArray(b.assigned_class_ids) ? b.assigned_class_ids.map(Number) : [],
        notes: b.notes ? String(b.notes).trim() : null,
        email: b.email ? String(b.email).trim() : null,
        phone: b.phone ? String(b.phone).trim() : null,
        user_id: null,
        is_active: b.is_active === false || b.is_active === 0 ? 0 : 1,
        created_at: now,
        updatedAt: now,
      };
      await persistTeacherDoc(newTeacher);
      state.teachers.push(newTeacher);
      commitLocalIfNeeded(state);
      await appendActivityLog({ action: `Menambahkan data guru: ${newTeacher.full_name}`, module: 'Data Guru' });
      return { ok: true, item: newTeacher, message: 'Data guru berhasil ditambahkan.' } as T;
    }
  }

  const teacherMatch = /^\/api\/master\/teachers\/(\d+)$/.exec(pathname);
  if (teacherMatch) {
    const id = Number(teacherMatch[1]);
    const idx = state.teachers.findIndex((t) => t.id === id);
    if (idx < 0) throw new Error('Data guru tidak ditemukan.');
    if (method === 'PUT') {
      const b = parseBody(options.body);
      const updated = {
        ...state.teachers[idx],
        full_name: b.full_name !== undefined ? String(b.full_name).trim() : state.teachers[idx].full_name,
        nip: b.nip !== undefined ? (b.nip ? String(b.nip).trim() : null) : state.teachers[idx].nip,
        nuptk: b.nuptk !== undefined ? (b.nuptk ? String(b.nuptk).trim() : null) : state.teachers[idx].nuptk,
        nrk: b.nrk !== undefined ? (b.nrk ? String(b.nrk).trim() : null) : state.teachers[idx].nrk,
        category: (b.category as typeof state.teachers[number]['category']) || state.teachers[idx].category,
        position: b.position !== undefined ? (b.position ? String(b.position).trim() : null) : state.teachers[idx].position,
        employment_status:
          b.employment_status !== undefined
            ? (b.employment_status ? String(b.employment_status).trim() : null)
            : state.teachers[idx].employment_status,
        subject_ids: Array.isArray(b.subject_ids) ? b.subject_ids.map(Number) : state.teachers[idx].subject_ids || [],
        assigned_class_ids: Array.isArray(b.assigned_class_ids)
          ? b.assigned_class_ids.map(Number)
          : state.teachers[idx].assigned_class_ids || [],
        notes: b.notes !== undefined ? (b.notes ? String(b.notes).trim() : null) : state.teachers[idx].notes,
        email: b.email !== undefined ? (b.email ? String(b.email).trim() : null) : state.teachers[idx].email,
        phone: b.phone !== undefined ? (b.phone ? String(b.phone).trim() : null) : state.teachers[idx].phone,
        is_active: b.is_active !== undefined ? (b.is_active ? 1 : 0) : state.teachers[idx].is_active,
        updatedAt: now,
      };
      await persistTeacherDoc(updated);
      state.teachers[idx] = updated;
      commitLocalIfNeeded(state);
      await appendActivityLog({ action: `Memperbarui data guru: ${updated.full_name}`, module: 'Data Guru' });
      return { ok: true, item: updated, message: 'Data guru berhasil diperbarui.' } as T;
    }
    if (method === 'DELETE') {
      await removeDoc('teachers_staff', String(id));
      state.teachers.splice(idx, 1);
      commitLocalIfNeeded(state);
      return { ok: true, message: 'Data guru dihapus.' } as T;
    }
  }

  const homeroomMatch = /^\/api\/master\/classes\/(\d+)\/homeroom$/.exec(pathname);
  if (homeroomMatch && method === 'PUT') {
    const id = Number(homeroomMatch[1]);
    const b = parseBody(options.body);
    const cls = state.classes.find((c) => c.id === id);
    if (!cls) throw new Error('Kelas tidak ditemukan.');
    cls.homeroom_teacher = b.homeroom_teacher ? String(b.homeroom_teacher) : null;
    cls.homeroom_nip = b.homeroom_nip ? String(b.homeroom_nip) : null;
    cls.updatedAt = now;
    await persistDoc('classes', String(id), cls);
    commitLocalIfNeeded(state);
    return { ok: true, item: cls, message: 'Wali kelas berhasil diperbarui.' } as T;
  }

  if (pathname === '/api/master/subjects') {
    if (method === 'GET') return { items: state.subjects } as T;
    if (method === 'POST') {
      const b = parseBody(options.body);
      const item = {
        id: nextNumericId(state.subjects),
        code: String(b.code || '').trim().toUpperCase(),
        name: String(b.name || '').trim(),
        category: String(b.category || 'Wajib'),
        is_active: b.is_active === false ? 0 : 1,
        updatedAt: now,
      };
      if (!item.code || !item.name) throw new Error('Kode dan nama mata pelajaran wajib diisi.');
      state.subjects.push(item);
      await persistDoc('subjects', String(item.id), item);
      commitLocalIfNeeded(state);
      return { ok: true, item } as T;
    }
  }

  const subjMatch = /^\/api\/master\/subjects\/(\d+)$/.exec(pathname);
  if (subjMatch) {
    const id = Number(subjMatch[1]);
    const idx = state.subjects.findIndex((s) => s.id === id);
    if (idx < 0) throw new Error('Mata pelajaran tidak ditemukan.');
    if (method === 'PUT') {
      const b = parseBody(options.body);
      state.subjects[idx] = {
        ...state.subjects[idx],
        code: b.code ? String(b.code).trim().toUpperCase() : state.subjects[idx].code,
        name: b.name ? String(b.name).trim() : state.subjects[idx].name,
        category: b.category ? String(b.category) : state.subjects[idx].category,
        is_active: b.is_active !== undefined ? (b.is_active ? 1 : 0) : state.subjects[idx].is_active,
        updatedAt: now,
      };
      await persistDoc('subjects', String(id), state.subjects[idx]);
      commitLocalIfNeeded(state);
      return { ok: true, item: state.subjects[idx] } as T;
    }
    if (method === 'DELETE') {
      await removeDoc('subjects', String(id));
      state.subjects.splice(idx, 1);
      commitLocalIfNeeded(state);
      return { ok: true } as T;
    }
  }

  if (pathname === '/api/master/assignments') {
    if (method === 'GET') {
      const teacherId = qp.get('teacher_id') ? Number(qp.get('teacher_id')) : null;
      const items = state.assignments.filter((a) => !teacherId || a.teacher_id === teacherId);
      return { items } as T;
    }
    if (method === 'POST') {
      const b = parseBody(options.body);
      const teacher = state.teachers.find((t) => t.id === Number(b.teacher_id));
      const subject = state.subjects.find((s) => s.id === Number(b.subject_id));
      const ay = state.academicYears.find((a) => a.id === Number(b.academic_year_id));
      const classIds = Array.isArray(b.class_ids) ? b.class_ids.map(Number) : b.class_id ? [Number(b.class_id)] : [];
      const created = [];
      let nextId = nextNumericId(state.assignments);
      for (const cid of classIds) {
        const cls = state.classes.find((c) => c.id === cid);
        const item = {
          id: nextId++,
          teacher_id: teacher?.id || Number(b.teacher_id),
          teacher_name: teacher?.full_name || '',
          teacher_nip: teacher?.nip || null,
          subject_id: subject?.id || Number(b.subject_id),
          subject_code: subject?.code || '',
          subject_name: subject?.name || '',
          class_id: cid,
          class_name: cls?.name || '',
          academic_year_id: ay?.id || Number(b.academic_year_id || 1),
          academic_year_name: ay?.name || '2026/2027',
          semester: (b.semester === 'Genap' ? 'Genap' : 'Ganjil') as 'Ganjil' | 'Genap',
          day_of_week: b.day_of_week ? String(b.day_of_week) : null,
          time_slot: b.time_slot ? String(b.time_slot) : null,
          start_period: b.start_period ? Number(b.start_period) : null,
          end_period: b.end_period ? Number(b.end_period) : null,
          start_time: b.start_time ? String(b.start_time) : null,
          end_time: b.end_time ? String(b.end_time) : null,
          notes: b.notes ? String(b.notes) : null,
          is_active: 1,
          updatedAt: now,
        };
        state.assignments.push(item);
        await persistDoc('teacher_subject_assignments', String(item.id), item);
        created.push(item);
      }
      commitLocalIfNeeded(state);
      return { ok: true, items: created, conflicts: [] } as T;
    }
  }

  if (pathname === '/api/master/assignments/weekly') {
    const byDay: Record<string, typeof state.assignments> = {
      Senin: [], Selasa: [], Rabu: [], Kamis: [], Jumat: [], Sabtu: [],
    };
    for (const a of state.assignments) {
      const d = a.day_of_week || 'Senin';
      if (!byDay[d]) byDay[d] = [];
      byDay[d].push(a);
    }
    return { byDay } as T;
  }

  const assignMatch = /^\/api\/master\/assignments\/(\d+)$/.exec(pathname);
  if (assignMatch && method === 'DELETE') {
    const id = Number(assignMatch[1]);
    await removeDoc('teacher_subject_assignments', String(id));
    state.assignments = state.assignments.filter((a) => a.id !== id);
    commitLocalIfNeeded(state);
    return { ok: true } as T;
  }

  if (pathname === '/api/master/parents-overview') {
    const q = (qp.get('q') || '').toLowerCase();
    const classId = qp.get('class_id') ? Number(qp.get('class_id')) : null;
    const items = state.students
      .filter((s) => (!classId || s.class_id === classId) && (!q || s.full_name.toLowerCase().includes(q) || (s.parent_name || '').toLowerCase().includes(q)))
      .map((s) => ({
        student_id: s.id,
        nis: s.nis,
        student_name: s.full_name,
        class_id: s.class_id,
        class_name: s.class_name,
        parent_name: s.parent_name,
        father_name: s.father_name || s.parent_name,
        mother_name: s.mother_name || null,
        guardian_name: s.guardian_name || null,
        parent_phone: s.parent_phone,
        address: s.address,
      }));
    return { items } as T;
  }

  if (pathname === '/api/master/holidays') {
    if (method === 'GET') {
      const year = qp.get('year');
      const items = year ? state.holidays.filter((h) => h.start_date.startsWith(year) || h.end_date.startsWith(year)) : state.holidays;
      return { items } as T;
    }
    if (method === 'POST') {
      const b = parseBody(options.body);
      const item = {
        id: nextNumericId(state.holidays),
        title: String(b.title || '').trim(),
        start_date: String(b.start_date || ''),
        end_date: String(b.end_date || b.start_date || ''),
        holiday_type: String(b.holiday_type || 'Libur Nasional'),
        scope: (b.scope === 'classes' ? 'classes' : 'all') as 'all' | 'classes',
        class_ids: Array.isArray(b.class_ids) ? b.class_ids.map(Number) : [],
        description: b.description ? String(b.description) : null,
        updatedAt: now,
      };
      state.holidays.push(item);
      await persistDoc('school_holidays', String(item.id), item);
      commitLocalIfNeeded(state);
      return { ok: true, item } as T;
    }
  }

  const holMatch = /^\/api\/master\/holidays\/(\d+)$/.exec(pathname);
  if (holMatch) {
    const id = Number(holMatch[1]);
    const idx = state.holidays.findIndex((h) => h.id === id);
    if (idx < 0) throw new Error('Jadwal libur tidak ditemukan.');
    if (method === 'PUT') {
      const b = parseBody(options.body);
      state.holidays[idx] = { ...state.holidays[idx], ...b, updatedAt: now };
      await persistDoc('school_holidays', String(id), state.holidays[idx]);
      commitLocalIfNeeded(state);
      return { ok: true, item: state.holidays[idx] } as T;
    }
    if (method === 'DELETE') {
      await removeDoc('school_holidays', String(id));
      state.holidays.splice(idx, 1);
      commitLocalIfNeeded(state);
      return { ok: true } as T;
    }
  }

  if (pathname === '/api/master/letterheads') {
    if (method === 'GET') return { items: state.letterheads } as T;
    if (method === 'POST') {
      const b = parseBody(options.body);
      const item = {
        id: nextNumericId(state.letterheads),
        code: String(b.code || `KOP_${Date.now()}`),
        name: String(b.name || 'Kop Surat Baru'),
        is_default: b.is_default ? 1 : 0,
        mode: (b.mode === 'custom_image' ? 'custom_image' : 'template') as 'template' | 'custom_image',
        line1: String(b.line1 || ''),
        line2: String(b.line2 || ''),
        line3: String(b.line3 || ''),
        address_line1: String(b.address_line1 || ''),
        address_line2: String(b.address_line2 || ''),
        postal_code: b.postal_code ? String(b.postal_code) : null,
        phone: b.phone ? String(b.phone) : null,
        email: b.email ? String(b.email) : null,
        show_npsn: b.show_npsn ? 1 : 0,
        show_postal_right: b.show_postal_right ? 1 : 0,
        left_logo_path: b.left_logo_path ? String(b.left_logo_path) : '/assets/logo-jaya-raya.jpg',
        right_logo_path: b.right_logo_path ? String(b.right_logo_path) : null,
        show_right_logo: b.show_right_logo ? 1 : 0,
        custom_image_path: b.custom_image_path ? String(b.custom_image_path) : null,
        rule_style: (b.rule_style as 'single' | 'double' | 'triple') || 'double',
        font_family: (b.font_family as 'times' | 'sans') || 'times',
        config: (b.config as Record<string, unknown>) || {},
        is_active: 1,
        updatedAt: now,
      };
      state.letterheads.push(item);
      await persistDoc('letterheads', String(item.id), item);
      commitLocalIfNeeded(state);
      return { ok: true, item } as T;
    }
  }

  const lhMatch = /^\/api\/master\/letterheads\/(\d+)$/.exec(pathname);
  if (lhMatch) {
    const id = Number(lhMatch[1]);
    const idx = state.letterheads.findIndex((l) => l.id === id);
    if (idx < 0) throw new Error('Kop surat tidak ditemukan.');
    if (method === 'PUT') {
      const b = parseBody(options.body);
      state.letterheads[idx] = { ...state.letterheads[idx], ...b, updatedAt: now };
      await persistDoc('letterheads', String(id), state.letterheads[idx]);
      commitLocalIfNeeded(state);
      return { ok: true, item: state.letterheads[idx] } as T;
    }
    if (method === 'DELETE') {
      await removeDoc('letterheads', String(id));
      state.letterheads.splice(idx, 1);
      commitLocalIfNeeded(state);
      return { ok: true } as T;
    }
  }

  // --- DAILY ATTENDANCE (ABSENSI HARIAN & WALI KELAS) ---
  if (pathname === '/api/attendance/monthly') {
    if (method === 'GET') {
      const classId = Number(qp.get('class_id'));
      const ayId = Number(qp.get('academic_year_id'));
      const semester = qp.get('semester') === 'Genap' ? 'Genap' : 'Ganjil';
      const year = Number(qp.get('year') || new Date().getFullYear());
      const month = Number(qp.get('month') || new Date().getMonth() + 1);
      const daysInMonth = getDaysInMonth(year, month);
      const cls = state.classes.find((c) => c.id === classId);
      const ay = state.academicYears.find((a) => a.id === ayId);
      const classStudents = state.students.filter((s) => s.class_id === classId && s.status === 'aktif');

      const holidays: Record<number, { is_holiday: boolean; notes: string | null }> = {};
      const monthPrefix = `${year}-${String(month).padStart(2, '0')}`;
      const sessions = state.dailyAttendance.filter(
        (s) => s.classId === classId && s.academicYearId === ayId && s.semester === semester && s.sessionDate.startsWith(monthPrefix),
      );
      for (let d = 1; d <= daysInMonth; d++) {
        const dISO = `${monthPrefix}-${String(d).padStart(2, '0')}`;
        const sess = sessions.find((s) => s.sessionDate === dISO);
        const calHol = matchHoliday(dISO, classId, state);
        if (sess?.isHoliday || calHol || isWeekend(year, month, d)) {
          holidays[d] = {
            is_holiday: true,
            notes: sess?.holidayNote || calHol?.title || (isWeekend(year, month, d) ? 'Akhir Pekan' : 'Libur'),
          };
        }
      }
      const rows = classStudents.map((st) => {
        const dayMap: Record<number, 'H' | 'S' | 'I' | 'A' | 'LIBUR' | null> = {};
        let hadir = 0, sakit = 0, izin = 0, alpha = 0;
        for (let d = 1; d <= daysInMonth; d++) {
          const dISO = `${monthPrefix}-${String(d).padStart(2, '0')}`;
          const sess = sessions.find((s) => s.sessionDate === dISO);
          const mark = holidays[d]?.is_holiday ? 'LIBUR' : sess?.recordsMap?.[String(st.id)] || null;
          dayMap[d] = mark;
          if (mark === 'H') hadir++;
          else if (mark === 'S') sakit++;
          else if (mark === 'I') izin++;
          else if (mark === 'A') alpha++;
        }
        const totalRecorded = hadir + sakit + izin + alpha;
        return {
          student_id: st.id,
          nis: st.nis,
          full_name: st.full_name,
          gender: st.gender,
          dayMap,
          hadir,
          sakit,
          izin,
          alpha,
          totalRecorded,
          attendanceRate: totalRecorded > 0 ? Math.round((hadir / totalRecorded) * 100) : 100,
        };
      });
      const romanMap = ['I', 'II', 'III', 'IV', 'V', 'VI'];
      const romanPrefix = cls ? romanMap[(cls.grade_level || 1) - 1] || String(cls.grade_level) : '';
      const secSuffix = cls?.name?.replace(/^\d+/, '') || '';
      return {
        classInfo: cls
          ? {
              id: cls.id,
              name: cls.name,
              roman_name: `${romanPrefix}${secSuffix ? ` ${secSuffix}` : ''}`,
              homeroom_teacher: cls.homeroom_teacher || '',
              homeroom_nip: cls.homeroom_nip || '',
            }
          : null,
        academicYearName: ay?.name || '2026/2027',
        daysInMonth,
        holidays,
        rows,
        students: rows,
      } as T;
    }

    if (method === 'PUT' || method === 'POST') {
      const b = parseBody(options.body);
      const bClassId = Number(b.class_id);
      const bAyId = Number(b.academic_year_id);
      const bSem = b.semester === 'Genap' ? 'Genap' : 'Ganjil';
      const bYear = Number(b.year);
      const bMonth = Number(b.month);
      const daysPayload = Array.isArray(b.days) ? (b.days as Array<Record<string, unknown>>) : [];
      const monthPrefix = `${bYear}-${String(bMonth).padStart(2, '0')}`;

      if (b.homeroom_teacher !== undefined || b.homeroom_nip !== undefined) {
        const targetCls = state.classes.find((c) => c.id === bClassId);
        if (targetCls) {
          targetCls.homeroom_teacher = String(b.homeroom_teacher ?? targetCls.homeroom_teacher ?? '');
          targetCls.homeroom_nip = String(b.homeroom_nip ?? targetCls.homeroom_nip ?? '');
          targetCls.updatedAt = now;
          await persistDoc('classes', String(targetCls.id), targetCls);
        }
      }

      for (const d of daysPayload) {
        const dayNum = Number(d.day);
        const sessionDate = `${monthPrefix}-${String(dayNum).padStart(2, '0')}`;
        const docId = `${bClassId}_${bAyId}_${bSem}_${sessionDate}`;
        const recordsMap: Record<string, 'H' | 'S' | 'I' | 'A'> = {};
        const list = (Array.isArray(d.records) ? d.records : Array.isArray(d.entries) ? d.entries : []) as Array<{
          student_id: number;
          status: 'H' | 'S' | 'I' | 'A' | null;
        }>;
        for (const entry of list) {
          if (entry.status) recordsMap[String(entry.student_id)] = entry.status;
        }
        const sessObj: DailyAttendanceSession = {
          id: docId,
          classId: bClassId,
          academicYearId: bAyId,
          semester: bSem,
          sessionDate,
          isHoliday: d.is_holiday ? 1 : 0,
          holidayNote: d.holiday_note ? String(d.holiday_note) : null,
          recordsMap,
          updatedAt: now,
        };
        const existingIdx = state.dailyAttendance.findIndex((s) => s.id === docId);
        if (existingIdx >= 0) state.dailyAttendance[existingIdx] = sessObj;
        else state.dailyAttendance.push(sessObj);
        await persistDoc('attendance_sessions', docId, sessObj as unknown as Record<string, unknown>);
      }
      commitLocalIfNeeded(state);
      await appendActivityLog({ action: `Menyimpan absensi harian kelas`, module: 'Absensi Harian' });
      return { ok: true, message: 'Absensi harian berhasil disimpan permanen.' } as T;
    }
  }

  if (pathname === '/api/attendance/daily/reset' && method === 'POST') {
    const b = parseBody(options.body);
    const resetDate = String(b.session_date || b.date || '');
    const docId = `${b.class_id}_${b.academic_year_id}_${b.semester}_${resetDate}`;
    await removeDoc('attendance_sessions', docId);
    state.dailyAttendance = state.dailyAttendance.filter((s) => s.id !== docId);
    commitLocalIfNeeded(state);
    await appendActivityLog({ action: `Mereset absensi harian tanggal ${resetDate}`, module: 'Absensi Harian' });
    return { ok: true, message: 'Absensi tanggal tersebut berhasil direset.' } as T;
  }

  if (pathname === '/api/attendance/individual' && method === 'GET') {
    const stuId = Number(qp.get('student_id'));
    const ayId = Number(qp.get('academic_year_id') || 1);
    const stu = state.students.find((s) => s.id === stuId);
    const ay = state.academicYears.find((a) => a.id === ayId);
    const sessions = state.dailyAttendance.filter((s) => s.recordsMap[String(stuId)] || s.classId === stu?.class_id);
    let hadir = 0, sakit = 0, izin = 0, alpha = 0, holidayDays = 0;
    const byMonth = new Map<string, { hadir: number; sakit: number; izin: number; alpha: number }>();
    const entries = sessions.map((s) => {
      const st = s.isHoliday ? ('LIBUR' as const) : (s.recordsMap[String(stuId)] || null);
      const ym = s.sessionDate.slice(0, 7);
      if (!byMonth.has(ym)) byMonth.set(ym, { hadir: 0, sakit: 0, izin: 0, alpha: 0 });
      const bm = byMonth.get(ym)!;
      if (st === 'LIBUR') holidayDays++;
      else if (st === 'H') { hadir++; bm.hadir++; }
      else if (st === 'S') { sakit++; bm.sakit++; }
      else if (st === 'I') { izin++; bm.izin++; }
      else if (st === 'A') { alpha++; bm.alpha++; }
      return { dateISO: s.sessionDate, semester: s.semester, status: st, note: s.holidayNote || '' };
    });
    const effectiveRecordedDays = hadir + sakit + izin + alpha;
    return {
      student: {
        id: stuId,
        nis: stu?.nis || '-',
        nisn: stu?.nisn || null,
        full_name: stu?.full_name || '-',
        gender: stu?.gender || 'L',
        class_id: stu?.class_id || null,
        class_name: stu?.class_name || '-',
      },
      academicYearName: ay?.name || '2026/2027',
      semester: qp.get('semester') || 'Semua',
      summary: {
        effectiveRecordedDays,
        holidayDays,
        unfilledDays: 0,
        hadir,
        sakit,
        izin,
        alpha,
        attendanceRate: effectiveRecordedDays > 0 ? Math.round((hadir / effectiveRecordedDays) * 100) : 100,
        monthlyBreakdown: Array.from(byMonth.entries()).map(([ym, c]) => {
          const eff = c.hadir + c.sakit + c.izin + c.alpha;
          return {
            ym,
            ...c,
            effectiveDays: eff,
            attendanceRate: eff > 0 ? Math.round((c.hadir / eff) * 100) : 100,
          };
        }),
      },
      entries,
    } as T;
  }

  if (pathname === '/api/attendance/semester-summary' && method === 'GET') {
    const ayId = Number(qp.get('academic_year_id'));
    const semester = qp.get('semester') === 'Genap' ? 'Genap' : 'Ganjil';
    const classIdFilter = qp.get('class_id') ? Number(qp.get('class_id')) : null;
    const classSummaries = state.classes
      .filter((c) => c.academic_year_id === ayId && (!classIdFilter || c.id === classIdFilter))
      .map((c) => {
        const clsStudents = state.students.filter((s) => s.class_id === c.id && s.status === 'aktif');
        const clsSessions = state.dailyAttendance.filter((s) => s.classId === c.id && s.academicYearId === ayId && s.semester === semester);
        let hadir = 0, sakit = 0, izin = 0, alpha = 0;
        for (const sess of clsSessions) {
          for (const st of Object.values(sess.recordsMap)) {
            if (st === 'H') hadir++;
            else if (st === 'S') sakit++;
            else if (st === 'I') izin++;
            else if (st === 'A') alpha++;
          }
        }
        const totalRecorded = hadir + sakit + izin + alpha;
        return {
          class_id: c.id,
          class_name: c.name,
          student_count: clsStudents.length,
          hadir,
          sakit,
          izin,
          alpha,
          totalRecorded,
          attendanceRate: totalRecorded > 0 ? Math.round((hadir / totalRecorded) * 100) : 100,
        };
      });
    const studentRows = classIdFilter
      ? state.students
          .filter((s) => s.class_id === classIdFilter && s.status === 'aktif')
          .map((st) => {
            const clsSessions = state.dailyAttendance.filter((s) => s.classId === classIdFilter && s.academicYearId === ayId && s.semester === semester);
            let hadir = 0, sakit = 0, izin = 0, alpha = 0;
            for (const sess of clsSessions) {
              const mark = sess.recordsMap[String(st.id)];
              if (mark === 'H') hadir++;
              else if (mark === 'S') sakit++;
              else if (mark === 'I') izin++;
              else if (mark === 'A') alpha++;
            }
            const totalRecorded = hadir + sakit + izin + alpha;
            return {
              student_id: st.id,
              nis: st.nis,
              full_name: st.full_name,
              hadir,
              sakit,
              izin,
              alpha,
              totalRecorded,
              attendanceRate: totalRecorded > 0 ? Math.round((hadir / totalRecorded) * 100) : 100,
            };
          })
      : [];
    return { classSummaries, classRows: classSummaries, studentRows } as T;
  }

  // --- SUBJECT ATTENDANCE (PER-STUDENT IN CLASS - LEGACY COMPATIBILITY) ---
  if (pathname === '/api/subject-attendance/options') {
    return {
      academic_years: state.academicYears,
      classes: state.classes,
      subjects: state.subjects,
      teachers: state.teachers,
      assignments: state.assignments,
      myAssignments: [],
    } as T;
  }

  if (pathname === '/api/subject-attendance/session' && method === 'GET') {
    const subjectId = Number(qp.get('subject_id'));
    const classId = Number(qp.get('class_id'));
    const ayId = Number(qp.get('academic_year_id'));
    const semester = qp.get('semester') === 'Genap' ? 'Genap' : 'Ganjil';
    const sessionDate = qp.get('date') || getTodayJakartaISO();
    const teachingHour = qp.get('teaching_hour') || 'JP 1-2';
    const id = `${subjectId}_${classId}_${ayId}_${semester}_${sessionDate}_${teachingHour}`.replace(/[^a-zA-Z0-9_-]/g, '_');
    const sess = state.subjectStudentSessions.find((s) => s.id === id) || null;
    const hol = matchHoliday(sessionDate, classId, state);
    const clsStudents = state.students.filter((s) => s.class_id === classId && s.status === 'aktif');
    return {
      holiday: hol ? { title: hol.title, holiday_type: hol.holiday_type } : null,
      session: sess ? { teacher_id: sess.teacherId, topic: sess.topic, notes: sess.notes } : null,
      is_saved: Boolean(sess),
      students: clsStudents.map((st) => ({
        student_id: st.id,
        nis: st.nis,
        full_name: st.full_name,
        status: sess?.recordsMap?.[String(st.id)] || 'H',
      })),
    } as T;
  }

  if (pathname === '/api/subject-attendance/session' && (method === 'PUT' || method === 'POST')) {
    const b = parseBody(options.body);
    const subjectId = Number(b.subject_id);
    const classId = Number(b.class_id);
    const ayId = Number(b.academic_year_id);
    const semester = b.semester === 'Genap' ? 'Genap' : 'Ganjil';
    const sessionDate = String(b.session_date || getTodayJakartaISO());
    const teachingHour = String(b.teaching_hour || 'JP 1-2');
    const id = `${subjectId}_${classId}_${ayId}_${semester}_${sessionDate}_${teachingHour}`.replace(/[^a-zA-Z0-9_-]/g, '_');
    const recordsMap: Record<string, 'H' | 'S' | 'I' | 'A'> = {};
    const rowsList = Array.isArray(b.records) ? b.records : Array.isArray(b.entries) ? b.entries : [];
    for (const e of rowsList as Array<{ student_id: number; status: 'H' | 'S' | 'I' | 'A' }>) {
      recordsMap[String(e.student_id)] = e.status || 'H';
    }
    const existing = state.subjectStudentSessions.find((s) => s.id === id);
    const sessObj: SubjectStudentSession = {
      id,
      numericId: existing?.numericId || state.subjectStudentSessions.reduce((m, x) => Math.max(m, x.numericId), 0) + 1,
      subjectId,
      classId,
      academicYearId: ayId,
      semester,
      sessionDate,
      teachingHour,
      teacherId: b.teacher_id ? Number(b.teacher_id) : null,
      topic: b.topic ? String(b.topic) : null,
      notes: b.notes ? String(b.notes) : null,
      recordsMap,
      updatedAt: now,
    };
    const idx = state.subjectStudentSessions.findIndex((s) => s.id === id);
    if (idx >= 0) state.subjectStudentSessions[idx] = sessObj;
    else state.subjectStudentSessions.push(sessObj);
    await persistDoc('subject_attendance_sessions', id, sessObj as unknown as Record<string, unknown>);
    commitLocalIfNeeded(state);
    await appendActivityLog({ action: `Menyimpan absensi siswa per mapel (${sessionDate})`, module: 'Absensi Siswa Mapel' });
    return { ok: true, message: 'Absensi siswa per mata pelajaran berhasil disimpan.' } as T;
  }

  if (pathname === '/api/subject-attendance/session/reset' && method === 'POST') {
    const b = parseBody(options.body);
    const subjectId = Number(b.subject_id);
    const classId = Number(b.class_id);
    const ayId = Number(b.academic_year_id);
    const semester = b.semester === 'Genap' ? 'Genap' : 'Ganjil';
    const sessionDate = String(b.session_date || getTodayJakartaISO());
    const teachingHour = String(b.teaching_hour || 'JP 1-2');
    const id = `${subjectId}_${classId}_${ayId}_${semester}_${sessionDate}_${teachingHour}`.replace(/[^a-zA-Z0-9_-]/g, '_');
    await removeDoc('subject_attendance_sessions', id);
    state.subjectStudentSessions = state.subjectStudentSessions.filter((s) => s.id !== id);
    commitLocalIfNeeded(state);
    await appendActivityLog({ action: `Mereset sesi absensi mapel (${sessionDate})`, module: 'Absensi Siswa Mapel' });
    return { ok: true, message: 'Sesi absensi mapel berhasil direset.' } as T;
  }

  if (pathname === '/api/subject-attendance/recap') {
    const subjectId = Number(qp.get('subject_id'));
    const classId = Number(qp.get('class_id'));
    const ayId = Number(qp.get('academic_year_id'));
    const semester = qp.get('semester') === 'Genap' ? 'Genap' : 'Ganjil';
    const month = qp.get('month') ? Number(qp.get('month')) : undefined;
    const year = qp.get('year') ? Number(qp.get('year')) : undefined;
    const sessions = state.subjectStudentSessions.filter((s) => {
      if (s.subjectId !== subjectId || s.classId !== classId || s.academicYearId !== ayId || s.semester !== semester) return false;
      if (year && month) {
        const prefix = `${year}-${String(month).padStart(2, '0')}`;
        if (!s.sessionDate.startsWith(prefix)) return false;
      }
      return true;
    });
    const cls = state.classes.find((c) => c.id === classId) || null;
    const subj = state.subjects.find((s) => s.id === subjectId) || null;
    const ay = state.academicYears.find((a) => a.id === ayId);
    const clsStudents = state.students.filter((s) => s.class_id === classId && s.status === 'aktif');
    const teacher = state.teachers.find((t) => sessions[0]?.teacherId === t.id);
    return {
      totalMeetings: sessions.length,
      sessions: sessions.map((s) => ({
        id: s.numericId,
        session_date: s.sessionDate,
        teaching_hour: s.teachingHour,
        topic: s.topic,
        teacher_name: state.teachers.find((t) => t.id === s.teacherId)?.full_name || null,
      })),
      classInfo: cls ? { id: cls.id, name: cls.name } : null,
      subjectInfo: subj ? { id: subj.id, code: subj.code, name: subj.name } : null,
      academicYearName: ay?.name || '2026/2027',
      semester,
      teacherName: teacher?.full_name || null,
      rows: clsStudents.map((st) => {
        let hadir = 0, sakit = 0, izin = 0, alpha = 0;
        const sessionStatuses: Record<number, string> = {};
        for (const s of sessions) {
          const mark = s.recordsMap[String(st.id)] || 'H';
          sessionStatuses[s.numericId] = mark;
          if (mark === 'H') hadir++;
          else if (mark === 'S') sakit++;
          else if (mark === 'I') izin++;
          else if (mark === 'A') alpha++;
        }
        const total = hadir + sakit + izin + alpha;
        return {
          student_id: st.id,
          nis: st.nis,
          full_name: st.full_name,
          hadir,
          sakit,
          izin,
          alpha,
          attendanceRate: total > 0 ? Math.round((hadir / total) * 100) : 100,
          sessionStatuses,
        };
      }),
    } as T;
  }

  // --- CUSTOM ATTENDANCE ---
  if (pathname === '/api/custom-attendance/templates') {
    return { items: state.customTemplates } as T;
  }
  if (pathname === '/api/custom-attendance/sheets') {
    if (method === 'GET') return { items: state.customSheets } as T;
    if (method === 'POST') {
      const b = parseBody(options.body);
      const item: CustomSheetRecord = {
        id: nextNumericId(state.customSheets),
        template_id: b.template_id ? Number(b.template_id) : null,
        title: String(b.title || 'Daftar Hadir Kegiatan'),
        activity_type: String(b.activity_type || 'Kegiatan Sekolah'),
        activity_date: String(b.activity_date || getTodayJakartaISO()),
        location: b.location ? String(b.location) : null,
        subject_name: b.subject_name ? String(b.subject_name) : null,
        examiner_name: b.examiner_name ? String(b.examiner_name) : null,
        academic_year_id: b.academic_year_id ? Number(b.academic_year_id) : 1,
        semester: String(b.semester || 'Ganjil'),
        class_ids: Array.isArray(b.class_ids) ? b.class_ids.map(Number) : [],
        columns: (b.columns as CustomSheetRecord['columns']) || [],
        rows: (b.rows as CustomSheetRecord['rows']) || [],
        entry_mode: b.entry_mode === 'manual' ? 'manual' : 'auto',
        use_letterhead: b.use_letterhead ? 1 : 0,
        letterhead_id: b.letterhead_id ? Number(b.letterhead_id) : null,
        paper_size: b.paper_size === 'A4' ? 'A4' : 'F4',
        orientation: b.orientation === 'portrait' ? 'portrait' : 'landscape',
        start_time: b.start_time ? String(b.start_time) : null,
        end_time: b.end_time ? String(b.end_time) : null,
        show_signature_column: b.show_signature_column === 0 ? 0 : 1,
        notes: b.notes ? String(b.notes) : null,
        created_by_name: actorName,
        created_at: now,
        updated_at: now,
        updatedAt: now,
      };
      state.customSheets.unshift(item);
      await persistDoc('custom_attendance_sheets', String(item.id), item as unknown as Record<string, unknown>);
      commitLocalIfNeeded(state);
      return { ok: true, item } as T;
    }
  }
  const custMatch = /^\/api\/custom-attendance\/sheets\/(\d+)$/.exec(pathname);
  if (custMatch) {
    const id = Number(custMatch[1]);
    const idx = state.customSheets.findIndex((s) => s.id === id);
    if (idx < 0) throw new Error('Lembar daftar hadir tidak ditemukan.');
    if (method === 'PUT') {
      const b = parseBody(options.body);
      state.customSheets[idx] = { ...state.customSheets[idx], ...(b as Partial<CustomSheetRecord>), updated_at: now, updatedAt: now };
      await persistDoc('custom_attendance_sheets', String(id), state.customSheets[idx] as unknown as Record<string, unknown>);
      commitLocalIfNeeded(state);
      return { ok: true, item: state.customSheets[idx] } as T;
    }
    if (method === 'DELETE') {
      await removeDoc('custom_attendance_sheets', String(id));
      state.customSheets.splice(idx, 1);
      commitLocalIfNeeded(state);
      return { ok: true } as T;
    }
  }

  // --- ARCHIVES, INCOMING LETTERS, OUTGOING LETTERS, LEGER, PRIVATE DRAFTS, USERS, LOGS, BACKUPS ---
  if (pathname === '/api/archives/categories') {
    return { categories: ['SK Kepala Sekolah', 'Surat Edaran', 'Kurikulum', 'Kesiswaan', 'Sarana Prasarana', 'Keuangan / BOS', 'Lainnya'] } as T;
  }
  if (pathname === '/api/archives') {
    if (method === 'GET') return { items: state.archives } as T;
    if (method === 'POST') {
      let title = '', category = 'Lainnya', archive_number = '', document_date = getTodayJakartaISO(), description = '', file_name = null as string | null, mime_type = null as string | null, file_size = 0, file_data_url = null as string | null;
      if (options.body instanceof FormData) {
        title = String(options.body.get('title') || '');
        category = String(options.body.get('category') || 'Lainnya');
        archive_number = String(options.body.get('archive_number') || '');
        document_date = String(options.body.get('document_date') || getTodayJakartaISO());
        description = String(options.body.get('description') || '');
        const f = options.body.get('file') as File | null;
        if (f) {
          file_name = f.name;
          mime_type = f.type;
          file_size = f.size;
          if (f.size < 350000) file_data_url = await fileToDataUrl(f);
        }
      } else {
        const b = parseBody(options.body);
        title = String(b.title || '');
        category = String(b.category || 'Lainnya');
        archive_number = String(b.archive_number || '');
        document_date = String(b.document_date || getTodayJakartaISO());
        description = String(b.description || '');
      }
      const item: ArchiveRecord = {
        id: nextNumericId(state.archives),
        title,
        category,
        archive_number: archive_number || null,
        document_date,
        description: description || null,
        file_name,
        mime_type,
        file_size,
        file_data_url,
        created_by_name: actorName,
        created_at: now,
        updatedAt: now,
      };
      state.archives.unshift(item);
      await persistDoc('archives', String(item.id), item as unknown as Record<string, unknown>);
      commitLocalIfNeeded(state);
      return { ok: true, item } as T;
    }
  }
  const archMatch = /^\/api\/archives\/(\d+)$/.exec(pathname);
  if (archMatch) {
    const id = Number(archMatch[1]);
    if (method === 'DELETE') {
      await removeDoc('archives', String(id));
      state.archives = state.archives.filter((a) => a.id !== id);
      commitLocalIfNeeded(state);
      return { ok: true } as T;
    }
  }

  if (pathname === '/api/incoming-letters/next-agenda') {
    return { agenda_number: `AGD-${String(state.incomingLetters.length + 1).padStart(3, '0')}/${new Date().getFullYear()}` } as T;
  }
  if (pathname === '/api/incoming-letters') {
    if (method === 'GET') return { items: state.incomingLetters } as T;
    if (method === 'POST') {
      const b = options.body instanceof FormData ? Object.fromEntries(options.body.entries()) : parseBody(options.body);
      const item: IncomingLetterRecord = {
        id: nextNumericId(state.incomingLetters),
        agenda_number: String(b.agenda_number || `AGD-${state.incomingLetters.length + 1}`),
        letter_number: String(b.letter_number || '-'),
        letter_date: String(b.letter_date || getTodayJakartaISO()),
        received_date: String(b.received_date || getTodayJakartaISO()),
        sender_name: String(b.sender_name || '-'),
        subject: String(b.subject || '-'),
        category: String(b.category || 'Dinas'),
        disposition: b.disposition ? String(b.disposition) : null,
        status: String(b.status || 'Diterima'),
        notes: b.notes ? String(b.notes) : null,
        file_name: null,
        created_by_name: actorName,
        created_at: now,
        updatedAt: now,
        history: [{ timestamp: now, actor: actorName, note: 'Surat masuk dicatat' }],
      };
      state.incomingLetters.unshift(item);
      await persistDoc('incoming_letters', String(item.id), item as unknown as Record<string, unknown>);
      commitLocalIfNeeded(state);
      return { ok: true, item } as T;
    }
  }
  const inMatch = /^\/api\/incoming-letters\/(\d+)$/.exec(pathname);
  if (inMatch) {
    const id = Number(inMatch[1]);
    if (method === 'DELETE') {
      await removeDoc('incoming_letters', String(id));
      state.incomingLetters = state.incomingLetters.filter((l) => l.id !== id);
      commitLocalIfNeeded(state);
      return { ok: true } as T;
    }
  }

  if (pathname === '/api/outgoing-letters/templates') {
    return { items: state.letterTemplates, templates: state.letterTemplates } as T;
  }
  if (pathname === '/api/outgoing-letters/next-number') {
    const seq = String(state.outgoingLetters.length + 1).padStart(3, '0');
    const code = qp.get('code') || 'SDDK04';
    const nextNum = `${seq}/${code}/XII/${new Date().getFullYear()}`;
    return { letter_number: nextNum, next_number: nextNum } as T;
  }
  if (pathname === '/api/outgoing-letters/students-picker') {
    return { items: state.students.filter((s) => s.status === 'aktif') } as T;
  }
  if (pathname === '/api/outgoing-letters/teachers-picker') {
    return { items: state.teachers.filter((t) => t.is_active !== 0) } as T;
  }
  if (pathname === '/api/outgoing-letters') {
    if (method === 'GET') return { items: state.outgoingLetters, totalPages: 1 } as T;
    if (method === 'POST') {
      const b = parseBody(options.body);
      const item: OutgoingLetterRecord = {
        id: nextNumericId(state.outgoingLetters),
        letter_type: String(b.letter_type || 'Surat Umum'),
        template_id: b.template_id ? Number(b.template_id) : null,
        letterhead_id: b.letterhead_id ? Number(b.letterhead_id) : 1,
        layout_style: b.layout_style === 'official_memo' ? 'official_memo' : 'centered_title',
        paper_size: (b.paper_size as OutgoingLetterRecord['paper_size']) || 'A4',
        subject: String(b.subject || 'Surat Resmi'),
        letter_date: String(b.letter_date || getTodayJakartaISO()),
        letter_number: b.letter_number ? String(b.letter_number) : null,
        numbering_mode: b.numbering_mode === 'manual' ? 'manual' : 'auto',
        letter_code: String(b.letter_code || 'SDDK04'),
        nature: b.nature ? String(b.nature) : 'Biasa',
        attachment_text: b.attachment_text ? String(b.attachment_text) : '-',
        recipient_name: b.recipient_name ? String(b.recipient_name) : null,
        recipient_address: b.recipient_address ? String(b.recipient_address) : null,
        opening_salutation: b.opening_salutation ? String(b.opening_salutation) : null,
        body_html: String(b.body_html || ''),
        closing_text: b.closing_text ? String(b.closing_text) : null,
        signer_name: String(b.signer_name || state.settings.signer_name || 'SUKAESIH, S.Pd'),
        signer_title: String(b.signer_title || state.settings.signer_title || 'Kepala Sekolah'),
        signer_nip: b.signer_nip ? String(b.signer_nip) : state.settings.signer_nip || null,
        cc_list: b.cc_list ? String(b.cc_list) : null,
        include_digital_signature: b.include_digital_signature ? 1 : 0,
        include_stamp: b.include_stamp ? 1 : 0,
        status: String(b.status || 'Draft'),
        requires_approval: b.requires_approval ? 1 : 0,
        created_by_name: actorName,
        created_at: now,
        updatedAt: now,
        revisions: [{ timestamp: now, actor: actorName, summary: 'Surat dibuat' }],
      };
      state.outgoingLetters.unshift(item);
      await persistDoc('outgoing_letters', String(item.id), item as unknown as Record<string, unknown>);
      commitLocalIfNeeded(state);
      return { ok: true, item } as T;
    }
  }
  const outMatch = /^\/api\/outgoing-letters\/(\d+)$/.exec(pathname);
  if (outMatch) {
    const id = Number(outMatch[1]);
    const idx = state.outgoingLetters.findIndex((o) => o.id === id);
    if (idx < 0) throw new Error('Surat keluar tidak ditemukan.');
    if (method === 'PUT') {
      const b = parseBody(options.body);
      state.outgoingLetters[idx] = { ...state.outgoingLetters[idx], ...(b as Partial<OutgoingLetterRecord>), updatedAt: now };
      await persistDoc('outgoing_letters', String(id), state.outgoingLetters[idx] as unknown as Record<string, unknown>);
      commitLocalIfNeeded(state);
      return { ok: true, item: state.outgoingLetters[idx] } as T;
    }
    if (method === 'DELETE') {
      await removeDoc('outgoing_letters', String(id));
      state.outgoingLetters.splice(idx, 1);
      commitLocalIfNeeded(state);
      return { ok: true } as T;
    }
  }

  // --- LEGER ---
  if (pathname === '/api/leger/options') {
    return { academic_years: state.academicYears, classes: state.classes } as T;
  }
  if (pathname === '/api/leger/sheet') {
    const ayId = Number(qp.get('academic_year_id') || 1);
    const semester = qp.get('semester') === 'Genap' ? 'Genap' : 'Ganjil';
    const classId = Number(qp.get('class_id') || 1);
    let sheet = state.legerSheets.find((l) => l.academic_year_id === ayId && l.semester === semester && l.class_id === classId);
    const cls = state.classes.find((c) => c.id === classId);
    const ay = state.academicYears.find((a) => a.id === ayId);
    if (!sheet) {
      sheet = {
        id: nextNumericId(state.legerSheets),
        academic_year_id: ayId,
        semester,
        class_id: classId,
        homeroom_teacher: cls?.homeroom_teacher || '',
        homeroom_nip: cls?.homeroom_nip || '',
        document_year: String(new Date().getFullYear()),
        subjects_config: state.subjects.slice(0, 7).map((s) => ({ key: s.code.toLowerCase(), code: s.code, label: s.name })),
        ekskul_name: 'PRAMUKA',
        status: 'Draft',
        notes: '',
        entries: {},
        updatedAt: now,
      };
      state.legerSheets.push(sheet);
    }
    const clsStudents = state.students.filter((s) => s.class_id === classId && s.status === 'aktif');
    return {
      sheet: { ...sheet, academic_year_name: ay?.name || '2026/2027', class_name: cls?.name || '-', updated_at: sheet.updatedAt },
      entries: clsStudents.map((st) => {
        const e = sheet!.entries[String(st.id)] || {
          scores: {},
          sick_count: 0,
          permit_count: 0,
          alpha_count: 0,
          attendance_override: false,
          extracurricular_name: sheet!.ekskul_name,
          extracurricular_predicate: '',
          notes: '',
        };
        const vals = Object.values(e.scores).filter((v): v is number => typeof v === 'number');
        const total = vals.reduce((a, b) => a + b, 0);
        return {
          student_id: st.id,
          nis: st.nis,
          nisn: st.nisn,
          full_name: st.full_name,
          gender: st.gender,
          ...e,
          total_score: total,
          average_score: vals.length > 0 ? Math.round((total / vals.length) * 100) / 100 : 0,
        };
      }),
    } as T;
  }
  if (pathname === '/api/leger/entries' && method === 'PUT') {
    const b = parseBody(options.body);
    const sheetId = Number(b.leger_sheet_id);
    const sheet = state.legerSheets.find((l) => l.id === sheetId);
    if (sheet && Array.isArray(b.entries)) {
      for (const entry of b.entries as Array<Record<string, unknown>>) {
        sheet.entries[String(entry.student_id)] = {
          scores: (entry.scores as Record<string, number | null>) || {},
          sick_count: Number(entry.sick_count || 0),
          permit_count: Number(entry.permit_count || 0),
          alpha_count: Number(entry.alpha_count || 0),
          attendance_override: Boolean(entry.attendance_override),
          extracurricular_name: String(entry.extracurricular_name || sheet.ekskul_name),
          extracurricular_predicate: String(entry.extracurricular_predicate || ''),
          notes: String(entry.notes || ''),
        };
      }
      sheet.updatedAt = now;
      await persistDoc('leger_sheets', String(sheet.id), sheet as unknown as Record<string, unknown>);
      commitLocalIfNeeded(state);
    }
    return { ok: true, message: 'Leger nilai berhasil disimpan.' } as T;
  }

  if (pathname === '/api/private-drafts/folders') {
    const myFolders = state.privateDraftFolders.filter((f) => f.ownerUid === actorUid);
    if (method === 'GET') return { items: myFolders, folders: myFolders } as T;
    if (method === 'POST') {
      const b = parseBody(options.body);
      const item = {
        id: nextNumericId(state.privateDraftFolders),
        ownerUid: actorUid,
        owner_user_id: activeUser?.id || 1,
        parent_id: b.parent_id ? Number(b.parent_id) : null,
        name: String(b.name || 'Folder Baru'),
        title: String(b.name || 'Folder Baru'),
        category: String(b.category || 'Catatan Pribadi'),
        color: String(b.color || '#0B4EA2'),
        created_at: now,
        updatedAt: now,
      };
      state.privateDraftFolders.push(item);
      await persistDoc('private_draft_folders', String(item.id), item);
      commitLocalIfNeeded(state);
      return { ok: true, item } as T;
    }
  }
  if (pathname === '/api/private-drafts/files' || pathname === '/api/private-drafts/notes') {
    const myFiles = state.privateDraftFiles.filter((f) => f.ownerUid === actorUid);
    if (method === 'GET') return { items: myFiles, files: myFiles } as T;
    if (method === 'POST') {
      const b = options.body instanceof FormData ? Object.fromEntries(options.body.entries()) : parseBody(options.body);
      const item = {
        id: nextNumericId(state.privateDraftFiles),
        ownerUid: actorUid,
        owner_user_id: activeUser?.id || 1,
        owner_name: actorName,
        folder_id: b.folder_id ? Number(b.folder_id) : null,
        title: String(b.title || 'Catatan Pribadi'),
        category: String(b.category || 'Draft Pribadi'),
        item_type: (pathname.endsWith('/notes') ? 'note' : 'file') as 'file' | 'note',
        file_name: null,
        mime_type: null,
        file_size: 0,
        notes: b.notes ? String(b.notes) : null,
        note_content: b.note_content ? String(b.note_content) : null,
        created_at: now,
        updatedAt: now,
      };
      state.privateDraftFiles.unshift(item);
      await persistDoc('private_draft_files', String(item.id), item);
      commitLocalIfNeeded(state);
      return { ok: true, item } as T;
    }
  }
  if (pathname === '/api/private-drafts/shared-with-me') {
    return { items: [], files: [] } as T;
  }

  // --- USERS, ACTIVITY LOGS, SEARCH ---
  if (pathname === '/api/users/roles-permissions') {
    const roles = [
      { id: 1, code: 'admin', name: 'Administrator', description: 'Akses penuh sistem' },
      { id: 2, code: 'kepala_sekolah', name: 'Kepala Sekolah', description: 'Persetujuan surat dan laporan' },
      { id: 3, code: 'guru', name: 'Guru Kelas / Wali Kelas', description: 'Absensi harian & data siswa' },
      { id: 4, code: 'guru_mapel', name: 'Guru Mata Pelajaran', description: 'Absensi pertemuan & rekap mapel' },
      { id: 5, code: 'staf', name: 'Staf Administrasi', description: 'Arsip & tata usaha' },
    ];
    const permissions = ALL_PERMISSIONS.map((code, i) => ({ id: i + 1, code, name: code, module: code.split('.')[0] }));
    const rolePermissions = roles.flatMap((r) => permissions.map((p) => ({ role_id: r.id, permission_id: p.id })));
    return { roles, permissions, rolePermissions } as T;
  }

  if (pathname === '/api/users') {
    const mappedUsers = state.users.map((u) => ({
      id: u.id,
      username: u.username,
      full_name: u.fullName,
      email: u.email,
      nip: u.nip,
      position: u.position,
      role_id: u.roleId,
      role_code: u.roleCode,
      role_name: u.roleName,
      assigned_class_ids: u.assignedClassIds,
      is_active: u.is_active,
    }));
    if (method === 'GET') {
      return {
        items: mappedUsers,
        users: mappedUsers,
      } as T;
    }
    if (method === 'POST') {
      const b = parseBody(options.body);
      const roleCode = String(b.role_code || 'staf');
      const newUser = {
        id: nextNumericId(state.users),
        username: String(b.username || '').trim() || `user_${Date.now()}`,
        fullName: String(b.full_name || 'Pengguna Baru'),
        email: b.email ? String(b.email).toLowerCase() : null,
        nip: b.nip ? String(b.nip) : null,
        position: b.position ? String(b.position) : null,
        roleId: roleCode === 'admin' ? 1 : 2,
        roleCode,
        roleName: roleCode === 'admin' ? 'Administrator' : roleCode === 'guru_mapel' ? 'Guru Mata Pelajaran' : 'Guru / Staf',
        assignedClassIds: Array.isArray(b.assigned_class_ids) ? b.assigned_class_ids.map(Number) : [],
        assignedSubjectIds: [],
        teacherStaffId: null,
        avatarPath: null,
        permissions: [...ALL_PERMISSIONS],
        is_active: 1,
        updatedAt: now,
      };
      state.users.push(newUser);
      commitLocalIfNeeded(state);
      return { ok: true, item: newUser } as T;
    }
  }

  if (pathname === '/api/activity-logs') {
    const limitNum = Number(qp.get('limit') || 50);
    return { items: state.activityLogs.slice(0, limitNum) } as T;
  }

  if (pathname === '/api/search') {
    const q = (qp.get('q') || '').toLowerCase();
    const students = state.students
      .filter((s) => s.full_name.toLowerCase().includes(q) || s.nis.includes(q) || (s.nisn || '').includes(q))
      .slice(0, 10)
      .map((s) => ({ id: s.id, nis: s.nis, nisn: s.nisn, full_name: s.full_name, status: s.status, class_name: s.class_name }));
    const archives = state.archives
      .filter((a) => a.title.toLowerCase().includes(q))
      .slice(0, 10)
      .map((a) => ({ id: a.id, title: a.title, document_number: a.archive_number, document_date: a.document_date, category_name: a.category }));
    const incoming_letters = state.incomingLetters
      .filter((l) => l.subject.toLowerCase().includes(q) || l.letter_number.toLowerCase().includes(q))
      .slice(0, 10)
      .map((l) => ({ id: l.id, agenda_number: l.agenda_number, letter_number: l.letter_number, subject: l.subject, origin: l.sender_name, received_date: l.received_date, status: l.status }));
    const outgoing_letters = state.outgoingLetters
      .filter((l) => l.subject.toLowerCase().includes(q) || (l.letter_number || '').toLowerCase().includes(q))
      .slice(0, 10)
      .map((l) => ({ id: l.id, letter_number: l.letter_number, letter_type: l.letter_type, subject: l.subject, recipient_name: l.recipient_name, letter_date: l.letter_date, status: l.status }));
    return {
      archives,
      incoming_letters,
      outgoing_letters,
      students,
      total: archives.length + incoming_letters.length + outgoing_letters.length + students.length,
    } as T;
  }

  // --- BACKUPS & RESTORE ---
  if (pathname === '/api/backups' && method === 'GET') {
    return { items: state.backups } as T;
  }
  if (pathname === '/api/backups' && method === 'POST') {
    const b = parseBody(options.body);
    const payloadStr = JSON.stringify(state);
    const id = nextNumericId(state.backups);
    const backupMeta: BackupMetadataRecord = {
      id,
      file_name: `backup_sddk04_${now.slice(0, 10)}_${id}.json`,
      file_size: payloadStr.length,
      checksum_sha256: `v1-${payloadStr.length}-${state.subjectTeacherMeetings.length}-${state.students.length}`,
      backup_type: isCloudFirestoreActive() ? 'Firestore Cloud Backup' : 'Local Snapshot Backup',
      notes: b.notes ? String(b.notes) : 'Cadangan berkala database sekolah',
      created_by_name: actorName,
      created_at: now,
      updatedAt: now,
    };
    state.backups.unshift(backupMeta);
    await persistDoc('backups', String(id), backupMeta as unknown as Record<string, unknown>);
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem(`sddk04_backup_blob_${id}`, payloadStr);
      } catch {
        // Ignore if backup blob exceeds localStorage limit
      }
    }
    commitLocalIfNeeded(state);
    await appendActivityLog({ action: `Membuat cadangan database (${backupMeta.file_name})`, module: 'Backup & Restore' });
    return { ok: true, item: backupMeta, message: 'Cadangan database berhasil dibuat.' } as T;
  }

  if (pathname === '/api/backups/validate' && method === 'POST' && options.body instanceof FormData) {
    const file = options.body.get('file') as File | null;
    if (!file) throw new Error('Pilih file backup terlebih dahulu.');
    const text = await file.text();
    let parsed: { app?: string; state?: AppDatabaseState; manifest?: { app: string; npsn: string; created_at: string; file_count: number } };
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error('Format file backup tidak valid (harus berupa file JSON cadangan SD Negeri Duri Kosambi 04 Pagi).');
    }
    if (!parsed.state || !parsed.state.settings) {
      throw new Error('Struktur cadangan tidak lengkap.');
    }
    return {
      valid: true,
      manifest: parsed.manifest || {
        app: 'SDN Duri Kosambi 04 Pagi',
        npsn: parsed.state.settings.npsn || '20202080',
        created_at: now,
        file_count: (parsed.state.students?.length || 0) + (parsed.state.subjectTeacherMeetings?.length || 0),
      },
    } as T;
  }

  if (pathname === '/api/backups/restore' && method === 'POST' && options.body instanceof FormData) {
    const file = options.body.get('file') as File | null;
    if (!file) throw new Error('Pilih file backup untuk dipulihkan.');
    const text = await file.text();
    let parsed: { state?: AppDatabaseState };
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error('File backup tidak valid.');
    }
    if (!parsed.state || !parsed.state.settings) {
      throw new Error('Struktur cadangan tidak valid untuk pemulihan.');
    }
    const base = createInitialSeedState();
    await restoreFullDatabaseState({ ...base, ...parsed.state });
    await appendActivityLog({ action: 'Memulihkan database penuh dari file backup', module: 'Backup & Restore' });
    return { ok: true, message: 'Pemulihan seluruh database berhasil dan tersimpan permanen.' } as T;
  }

  return {} as T;
}
