import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CalendarOff,
  CheckCheck,
  Download,
  Edit3,
  Eye,
  Plus,
  Printer,
  RotateCcw,
  Save,
  Trash2,
  X,
} from 'lucide-react';
import { apiFetch, downloadFileAuthenticated, formatDateId } from '../api/client';
import type { AcademicYear, AuthUser, SchoolClass, SchoolSettings, SubjectItem, TeacherStaff } from '../types';
import {
  getJakartaDayName,
  getTodayJakartaISO,
  SUBJECT_MEETING_STATUSES,
  type SubjectMeetingStatus,
  type SubjectRecapResult,
  type SubjectTeacherMeetingRecord,
} from '../utils/subjectTeacherLogic';
import { SubjectTeacherPrintPreviewModal } from './SubjectTeacherPrintPreviewModal';

type AttStatus = 'H' | 'S' | 'I' | 'A';

interface SubjectStudentRow {
  student_id: number;
  nis: string;
  full_name: string;
  gender: 'L' | 'P';
  status: AttStatus;
  notes: string;
}

interface StudentRecapResponse {
  totalMeetings: number;
  sessions: Array<{
    id: number;
    session_date: string;
    teaching_hour: string;
    topic: string | null;
    teacher_name: string | null;
  }>;
  classInfo: { id: number; name: string } | null;
  subjectInfo: { id: number; code: string; name: string } | null;
  academicYearName: string;
  semester: string;
  teacherName: string | null;
  rows: Array<{
    student_id: number;
    nis: string;
    full_name: string;
    hadir: number;
    sakit: number;
    izin: number;
    alpha: number;
    attendanceRate: number;
    sessionStatuses: Record<number, string>;
  }>;
}

interface BatchMeetingRow {
  localId: string;
  sessionDate: string;
  classId: string;
  teachingHour: string;
  jpCount: number;
  startTime: string;
  endTime: string;
  status: SubjectMeetingStatus;
  substituteTeacherName: string;
  substituteTeacherNip: string;
  notes: string;
}

interface AttendanceSubjectViewProps {
  user: AuthUser;
  settings: SchoolSettings;
  notify: (type: 'success' | 'error' | 'info', text: string) => void;
}

const MONTHS = [
  'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
  'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember',
];

function createEmptyBatchRow(defaultDate: string, defaultClassId: string): BatchMeetingRow {
  return {
    localId: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    sessionDate: defaultDate,
    classId: defaultClassId,
    teachingHour: '1-2',
    jpCount: 2,
    startTime: '07:00',
    endTime: '08:10',
    status: 'Hadir',
    substituteTeacherName: '',
    substituteTeacherNip: '',
    notes: '',
  };
}

export const AttendanceSubjectView: React.FC<AttendanceSubjectViewProps> = ({ user, settings, notify }) => {
  const canManage =
    user.roleCode === 'admin' ||
    user.permissions.includes('attendance.subject.manage') ||
    user.permissions.includes('attendance.manage');
  const todayISO = getTodayJakartaISO();
  const nowParts = todayISO.split('-');
  const currentYear = Number(nowParts[0]) || new Date().getFullYear();
  const currentMonth = Number(nowParts[1]) || new Date().getMonth() + 1;

  const [mainTab, setMainTab] = useState<'teacher_meetings' | 'student_subject'>('teacher_meetings');

  // Shared master options
  const [academicYears, setAcademicYears] = useState<AcademicYear[]>([]);
  const [classes, setClasses] = useState<SchoolClass[]>([]);
  const [subjects, setSubjects] = useState<SubjectItem[]>([]);
  const [teachers, setTeachers] = useState<TeacherStaff[]>([]);

  // --- TAB 1: ABSENSI GURU MATA PELAJARAN (MEETINGS & BATCH) ---
  const [filterTeacherId, setFilterTeacherId] = useState('');
  const [filterSubjectId, setFilterSubjectId] = useState('');
  const [filterClassId, setFilterClassId] = useState('');
  const [filterMonth, setFilterMonth] = useState<number>(0); // 0 = Semua bulan
  const [filterYear, setFilterYear] = useState<number>(currentYear);
  const [meetingsRecap, setMeetingsRecap] = useState<SubjectRecapResult | null>(null);
  const [loadingMeetings, setLoadingMeetings] = useState(false);

  // Batch Multi-Row Form
  const [showBatchForm, setShowBatchForm] = useState(true);
  const [batchTeacherId, setBatchTeacherId] = useState('');
  const [batchSubjectId, setBatchSubjectId] = useState('');
  const [batchAyId, setBatchAyId] = useState('');
  const [batchSemester, setBatchSemester] = useState<'Ganjil' | 'Genap'>('Ganjil');
  const [batchRows, setBatchRows] = useState<BatchMeetingRow[]>([]);
  const [savingBatch, setSavingBatch] = useState(false);
  const [dupWarnings, setDupWarnings] = useState<Array<{ rowIndex: number; message: string }> | null>(null);

  // Modals: Detail, Edit, Delete Confirm, Print Preview
  const [detailItem, setDetailItem] = useState<SubjectTeacherMeetingRecord | null>(null);
  const [editingItem, setEditingItem] = useState<SubjectTeacherMeetingRecord | null>(null);
  const [editForm, setEditForm] = useState({
    teacher_id: '',
    subject_id: '',
    class_id: '',
    session_date: '',
    teaching_hour: '',
    jp_count: 2,
    start_time: '07:00',
    end_time: '08:10',
    status: 'Hadir' as SubjectMeetingStatus,
    substitute_teacher_name: '',
    substitute_teacher_nip: '',
    notes: '',
  });
  const [savingEdit, setSavingEdit] = useState(false);
  const [showPrintPreview, setShowPrintPreview] = useState(false);

  // --- TAB 2: LEGACY ABSENSI SISWA PER MAPEL ---
  const [subTab, setSubTab] = useState<'input' | 'recap'>('input');
  const [ayId, setAyId] = useState('');
  const [semester, setSemester] = useState<'Ganjil' | 'Genap'>('Ganjil');
  const [subjectId, setSubjectId] = useState('');
  const [classId, setClassId] = useState('');
  const [sessionDate, setSessionDate] = useState(todayISO);
  const [teachingHour, setTeachingHour] = useState('JP 1-2');
  const [teacherId, setTeacherId] = useState('');
  const [topic, setTopic] = useState('');
  const [notes, setNotes] = useState('');
  const [holidayInfo, setHolidayInfo] = useState<{ title: string; holiday_type: string } | null>(null);
  const [isSavedSession, setIsSavedSession] = useState(false);
  const [students, setStudents] = useState<SubjectStudentRow[]>([]);
  const [loadingStu, setLoadingStu] = useState(false);
  const [savingStu, setSavingStu] = useState(false);
  const [showResetModal, setShowResetModal] = useState(false);
  const [resetReason, setResetReason] = useState('');
  const [resetting, setResetting] = useState(false);
  const [recapMonth, setRecapMonth] = useState(currentMonth);
  const [recapYear, setRecapYear] = useState(currentYear);
  const [recapData, setRecapData] = useState<StudentRecapResponse | null>(null);

  useEffect(() => {
    apiFetch<{
      academic_years: AcademicYear[];
      classes: SchoolClass[];
      subjects: SubjectItem[];
      teachers: TeacherStaff[];
    }>('/api/subject-attendance/options')
      .then((res) => {
        setAcademicYears(res.academic_years);
        setClasses(res.classes);
        setSubjects(res.subjects);
        setTeachers(res.teachers);

        const activeAy = res.academic_years.find((a) => a.is_active === 1) ?? res.academic_years[0];
        if (activeAy) {
          setAyId(String(activeAy.id));
          setBatchAyId(String(activeAy.id));
          setSemester(activeAy.active_semester);
          setBatchSemester(activeAy.active_semester);
        }
        const mapelTeachers = res.teachers.filter((t) => t.category === 'guru_mapel' && t.is_active !== 0);
        const defaultTeacher =
          (user.teacherStaffId ? res.teachers.find((t) => t.id === user.teacherStaffId) : null) ||
          mapelTeachers[0] ||
          res.teachers[0];
        if (defaultTeacher) {
          setBatchTeacherId(String(defaultTeacher.id));
          setTeacherId(String(defaultTeacher.id));
          const preferredSubj = defaultTeacher.subject_ids?.[0]
            ? res.subjects.find((s) => s.id === defaultTeacher.subject_ids?.[0])
            : res.subjects[0];
          if (preferredSubj) setBatchSubjectId(String(preferredSubj.id));
        } else if (res.subjects[0]) {
          setBatchSubjectId(String(res.subjects[0].id));
        }

        if (res.subjects[0]) setSubjectId(String(res.subjects[0].id));
        const firstCls = activeAy ? res.classes.find((c) => c.academic_year_id === activeAy.id) ?? res.classes[0] : res.classes[0];
        if (firstCls) {
          setClassId(String(firstCls.id));
          setBatchRows([createEmptyBatchRow(todayISO, String(firstCls.id))]);
        }
      })
      .catch((err) => notify('error', (err as Error).message));
  }, [notify, user.teacherStaffId, todayISO]);

  const loadMeetings = useCallback(async () => {
    setLoadingMeetings(true);
    try {
      const qs = new URLSearchParams();
      if (filterTeacherId) qs.set('teacher_id', filterTeacherId);
      if (filterSubjectId) qs.set('subject_id', filterSubjectId);
      if (filterClassId) qs.set('class_id', filterClassId);
      if (filterMonth > 0) qs.set('month', String(filterMonth));
      if (filterYear > 0) qs.set('year', String(filterYear));
      const res = await apiFetch<SubjectRecapResult>(`/api/subject-teacher-meetings?${qs.toString()}`);
      setMeetingsRecap(res);
    } catch (err) {
      notify('error', (err as Error).message);
    } finally {
      setLoadingMeetings(false);
    }
  }, [filterTeacherId, filterSubjectId, filterClassId, filterMonth, filterYear, notify]);

  useEffect(() => {
    if (mainTab === 'teacher_meetings') {
      loadMeetings();
    }
  }, [mainTab, loadMeetings]);

  // --- Batch Form Handlers ---
  const addBatchRow = () => {
    const lastRow = batchRows[batchRows.length - 1];
    const nextClass = lastRow?.classId || (classes[0] ? String(classes[0].id) : '');
    const nextDate = lastRow?.sessionDate || todayISO;
    setBatchRows((prev) => [...prev, createEmptyBatchRow(nextDate, nextClass)]);
  };

  const updateBatchRow = <K extends keyof BatchMeetingRow>(localId: string, key: K, val: BatchMeetingRow[K]) => {
    setBatchRows((prev) => prev.map((r) => (r.localId === localId ? { ...r, [key]: val } : r)));
  };

  const removeBatchRow = (localId: string) => {
    setBatchRows((prev) => (prev.length > 1 ? prev.filter((r) => r.localId !== localId) : prev));
  };

  const submitBatch = async (allowDuplicate = false) => {
    if (!batchTeacherId || !batchSubjectId) {
      notify('error', 'Pilih Guru Mata Pelajaran dan Mata Pelajaran terlebih dahulu.');
      return;
    }
    if (batchRows.length === 0) {
      notify('error', 'Minimal satu baris pertemuan harus diisi.');
      return;
    }
    setSavingBatch(true);
    try {
      const res = await apiFetch<{
        ok?: boolean;
        requiresConfirmation?: boolean;
        warnings?: Array<{ rowIndex: number; message: string }>;
        message?: string;
      }>('/api/subject-teacher-meetings/batch', {
        method: 'POST',
        body: JSON.stringify({
          allow_duplicate: allowDuplicate,
          rows: batchRows.map((r) => ({
            teacher_id: Number(batchTeacherId),
            subject_id: Number(batchSubjectId),
            academic_year_id: Number(batchAyId || 1),
            semester: batchSemester,
            class_id: Number(r.classId),
            session_date: r.sessionDate,
            teaching_hour: r.teachingHour,
            jp_count: Number(r.jpCount),
            start_time: r.startTime,
            end_time: r.endTime,
            status: r.status,
            substitute_teacher_name: r.substituteTeacherName || null,
            substitute_teacher_nip: r.substituteTeacherNip || null,
            notes: r.notes || null,
          })),
        }),
      });

      if (res.requiresConfirmation && res.warnings) {
        setDupWarnings(res.warnings);
        return;
      }

      setDupWarnings(null);
      notify('success', res.message || 'Pertemuan berhasil disimpan.');
      const firstClsId = classes[0] ? String(classes[0].id) : '';
      setBatchRows([createEmptyBatchRow(todayISO, batchRows[0]?.classId || firstClsId)]);
      await loadMeetings();
    } catch (err) {
      notify('error', (err as Error).message);
    } finally {
      setSavingBatch(false);
    }
  };

  const openEditModal = (m: SubjectTeacherMeetingRecord) => {
    setEditingItem(m);
    setEditForm({
      teacher_id: String(m.teacherId),
      subject_id: String(m.subjectId),
      class_id: String(m.classId),
      session_date: m.sessionDate,
      teaching_hour: m.teachingHour,
      jp_count: m.jpCount,
      start_time: m.startTime,
      end_time: m.endTime,
      status: m.status,
      substitute_teacher_name: m.substituteTeacherName || '',
      substitute_teacher_nip: m.substituteTeacherNip || '',
      notes: m.notes || '',
    });
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingItem) return;
    setSavingEdit(true);
    try {
      const res = await apiFetch<{ message: string }>(`/api/subject-teacher-meetings/${editingItem.id}`, {
        method: 'PUT',
        body: JSON.stringify({
          ...editForm,
          teacher_id: Number(editForm.teacher_id),
          subject_id: Number(editForm.subject_id),
          class_id: Number(editForm.class_id),
          jp_count: Number(editForm.jp_count),
        }),
      });
      notify('success', res.message);
      setEditingItem(null);
      await loadMeetings();
    } catch (err) {
      notify('error', (err as Error).message);
    } finally {
      setSavingEdit(false);
    }
  };

  const handleDeleteMeeting = async (m: SubjectTeacherMeetingRecord) => {
    try {
      const res = await apiFetch<{ message: string }>(`/api/subject-teacher-meetings/${m.id}`, {
        method: 'DELETE',
      });
      notify('success', res.message);
      if (detailItem?.id === m.id) setDetailItem(null);
      await loadMeetings();
    } catch (err) {
      notify('error', (err as Error).message);
    }
  };

  // --- TAB 2 HANDLERS (PRESERVED LEGACY STUDENT ATTENDANCE PER SUBJECT) ---
  const loadStudentSession = useCallback(async () => {
    if (!subjectId || !classId || !ayId || !sessionDate) return;
    setLoadingStu(true);
    try {
      const qs = new URLSearchParams({
        subject_id: subjectId,
        class_id: classId,
        academic_year_id: ayId,
        semester,
        date: sessionDate,
        teaching_hour: teachingHour,
      });
      const res = await apiFetch<{
        holiday: { title: string; holiday_type: string } | null;
        session: { teacher_id: number | null; topic: string | null; notes: string | null } | null;
        is_saved: boolean;
        students: SubjectStudentRow[];
      }>(`/api/subject-attendance/session?${qs.toString()}`);

      setHolidayInfo(res.holiday);
      setIsSavedSession(res.is_saved);
      setStudents(res.students);
      if (res.session) {
        if (res.session.teacher_id) setTeacherId(String(res.session.teacher_id));
        setTopic(res.session.topic || '');
        setNotes(res.session.notes || '');
      }
    } catch (err) {
      notify('error', (err as Error).message);
    } finally {
      setLoadingStu(false);
    }
  }, [subjectId, classId, ayId, semester, sessionDate, teachingHour, notify]);

  const loadStudentRecap = useCallback(async () => {
    if (!subjectId || !classId || !ayId) return;
    setLoadingStu(true);
    try {
      const qs = new URLSearchParams({
        subject_id: subjectId,
        class_id: classId,
        academic_year_id: ayId,
        semester,
        year: String(recapYear),
        month: String(recapMonth),
      });
      const res = await apiFetch<StudentRecapResponse>(`/api/subject-attendance/recap?${qs.toString()}`);
      setRecapData(res);
    } catch (err) {
      notify('error', (err as Error).message);
    } finally {
      setLoadingStu(false);
    }
  }, [subjectId, classId, ayId, semester, recapYear, recapMonth, notify]);

  useEffect(() => {
    if (mainTab !== 'student_subject') return;
    if (subTab === 'input') loadStudentSession();
    else loadStudentRecap();
  }, [mainTab, subTab, loadStudentSession, loadStudentRecap]);

  const handleSaveStudentSession = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!subjectId || !classId || !ayId) return;
    setSavingStu(true);
    try {
      const res = await apiFetch<{ message: string }>('/api/subject-attendance/session', {
        method: 'POST',
        body: JSON.stringify({
          subject_id: Number(subjectId),
          class_id: Number(classId),
          academic_year_id: Number(ayId),
          semester,
          session_date: sessionDate,
          teaching_hour: teachingHour,
          teacher_id: teacherId ? Number(teacherId) : null,
          topic: topic.trim() || null,
          notes: notes.trim() || null,
          records: students.map((s) => ({ student_id: s.student_id, status: s.status, notes: s.notes || null })),
        }),
      });
      notify('success', res.message);
      setIsSavedSession(true);
    } catch (err) {
      notify('error', (err as Error).message);
    } finally {
      setSavingStu(false);
    }
  };

  const handleResetStudentSession = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!subjectId || !classId || !ayId || !sessionDate) return;
    if (resetReason.trim().length < 3) {
      notify('error', 'Alasan reset minimal 3 karakter.');
      return;
    }
    setResetting(true);
    try {
      const res = await apiFetch<{ message: string }>('/api/subject-attendance/session/reset', {
        method: 'POST',
        body: JSON.stringify({
          subject_id: Number(subjectId),
          class_id: Number(classId),
          academic_year_id: Number(ayId),
          semester,
          session_date: sessionDate,
          teaching_hour: teachingHour,
          reason: resetReason.trim(),
        }),
      });
      notify('success', res.message || 'Sesi absensi mapel berhasil direset.');
      setShowResetModal(false);
      setResetReason('');
      await loadStudentSession();
    } catch (err) {
      notify('error', (err as Error).message);
    } finally {
      setResetting(false);
    }
  };

  const exportStudentFile = (format: 'pdf' | 'excel') => {
    const qs = new URLSearchParams({
      subject_id: subjectId,
      class_id: classId,
      academic_year_id: ayId,
      semester,
      year: String(recapYear),
      month: String(recapMonth),
    });
    const url =
      format === 'pdf'
        ? `/api/subject-attendance/export-pdf?${qs.toString()}`
        : `/api/subject-attendance/export-excel?${qs.toString()}`;
    const ext = format === 'pdf' ? 'pdf' : 'xlsx';
    downloadFileAuthenticated(url, `Absensi_Mapel_${recapYear}_${recapMonth}.${ext}`).catch((e) =>
      notify('error', (e as Error).message),
    );
  };

  const activeAy = academicYears.find((a) => String(a.id) === batchAyId) || academicYears.find((a) => a.is_active === 1);
  const selectedFilterTeacher = filterTeacherId ? teachers.find((t) => String(t.id) === filterTeacherId) : undefined;
  const selectedFilterSubject = filterSubjectId ? subjects.find((s) => String(s.id) === filterSubjectId) : undefined;
  const activeClasses = classes.filter((c) => !ayId || String(c.academic_year_id) === ayId);
  const allUnrestrictedClasses = classes.filter((c) => c.is_archived !== 1);

  const selectedBatchTeacher = teachers.find((t) => String(t.id) === batchTeacherId);
  const meetingsList = useMemo(() => meetingsRecap?.items || [], [meetingsRecap]);

  return (
    <div className="space-y-5">
      {/* Main Header & Module Switcher */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold text-slate-900">Absensi Guru Mata Pelajaran</h1>
          <p className="text-sm text-slate-500 mt-0.5">
            Pencatatan pertemuan mengajar guru mata pelajaran di kelas 1A–6D secara bebas, rekap pertemuan &amp; JP otomatis, serta absensi siswa per mapel.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg w-fit">
          <button
            type="button"
            onClick={() => setMainTab('teacher_meetings')}
            className={`px-3.5 py-2 text-xs font-semibold rounded-md cursor-pointer whitespace-nowrap shrink-0 ${
              mainTab === 'teacher_meetings' ? 'bg-white text-[#0B4EA2] shadow-sm' : 'text-slate-600'
            }`}
          >
            Absensi Pertemuan Guru Mapel
          </button>
          <button
            type="button"
            onClick={() => setMainTab('student_subject')}
            className={`px-3.5 py-2 text-xs font-semibold rounded-md cursor-pointer whitespace-nowrap shrink-0 ${
              mainTab === 'student_subject' ? 'bg-white text-[#0B4EA2] shadow-sm' : 'text-slate-600'
            }`}
          >
            Absensi Siswa per Mapel
          </button>
        </div>
      </div>

      {mainTab === 'teacher_meetings' ? (
        <div className="space-y-5">
          {/* Batch Add Multi-Row Form */}
          {canManage && (
            <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
              <div className="px-5 py-3.5 border-b border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-sm font-bold text-slate-900">
                    Formulir Tambah Pertemuan Mengajar (Multi-Baris &amp; Kelas Bebas)
                  </h2>
                  <p className="text-xs text-slate-500">
                    Pilih guru, mata pelajaran, tanggal bebas (hari terisi otomatis), dan kelas manapun dari 1A–6D.
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setShowBatchForm((v) => !v)}
                    className="px-3 py-1.5 text-xs font-semibold border border-slate-300 bg-white hover:bg-slate-50 rounded-lg flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
                  >
                    <Plus className="w-3.5 h-3.5 text-[#0B4EA2]" />
                    {showBatchForm ? 'Tutup Form Tambah Pertemuan' : 'Tambah Pertemuan'}
                  </button>
                </div>
              </div>

              {showBatchForm && (
                <div className="p-5 space-y-4">
                  {/* Batch Header Pickers */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">Guru Mata Pelajaran *</label>
                      <select
                        value={batchTeacherId}
                        onChange={(e) => {
                          const tid = e.target.value;
                          setBatchTeacherId(tid);
                          const t = teachers.find((x) => String(x.id) === tid);
                          if (t?.subject_ids && t.subject_ids.length > 0) {
                            setBatchSubjectId(String(t.subject_ids[0]));
                          }
                        }}
                        className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white"
                      >
                        <option value="">-- Pilih Guru --</option>
                        {teachers
                          .filter((t) => t.is_active !== 0)
                          .map((t) => (
                            <option key={t.id} value={t.id}>
                              {t.full_name} {t.nip ? `(${t.nip})` : ''}
                            </option>
                          ))}
                      </select>
                      {selectedBatchTeacher?.subject_ids && selectedBatchTeacher.subject_ids.length > 0 && (
                        <div className="text-[11px] text-slate-500 mt-1">
                          Mapel diampu:{' '}
                          {selectedBatchTeacher.subject_ids
                            .map((sid) => subjects.find((s) => s.id === sid)?.code)
                            .filter(Boolean)
                            .join(', ')}
                        </div>
                      )}
                    </div>

                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">Mata Pelajaran *</label>
                      <select
                        value={batchSubjectId}
                        onChange={(e) => setBatchSubjectId(e.target.value)}
                        className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white"
                      >
                        <option value="">-- Pilih Mata Pelajaran --</option>
                        {subjects
                          .filter((s) => s.is_active !== 0)
                          .map((s) => (
                            <option key={s.id} value={s.id}>
                              [{s.code}] {s.name}
                            </option>
                          ))}
                      </select>
                    </div>

                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">Tahun Ajaran</label>
                      <select
                        value={batchAyId}
                        onChange={(e) => setBatchAyId(e.target.value)}
                        className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white"
                      >
                        {academicYears.map((ay) => (
                          <option key={ay.id} value={ay.id}>TA {ay.name}</option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">Semester</label>
                      <select
                        value={batchSemester}
                        onChange={(e) => setBatchSemester(e.target.value as 'Ganjil' | 'Genap')}
                        className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white"
                      >
                        <option value="Ganjil">Ganjil</option>
                        <option value="Genap">Genap</option>
                      </select>
                    </div>
                  </div>

                  {/* Multi-Row Meeting Grid */}
                  <div className="overflow-x-auto border border-slate-200 rounded-lg">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead>
                        <tr className="bg-slate-50 border-b border-slate-200 font-semibold text-slate-700">
                          <th className="py-2.5 px-2 text-center w-8">#</th>
                          <th className="py-2.5 px-2 min-w-[135px]">Tanggal</th>
                          <th className="py-2.5 px-2 w-24">Hari</th>
                          <th className="py-2.5 px-2 min-w-[100px]">Kelas</th>
                          <th className="py-2.5 px-2 w-20">Jam Ke</th>
                          <th className="py-2.5 px-2 min-w-[78px]">JP</th>
                          <th className="py-2.5 px-2 w-24">Mulai</th>
                          <th className="py-2.5 px-2 w-24">Selesai</th>
                          <th className="py-2.5 px-2 min-w-[165px]">Status Kehadiran</th>
                          <th className="py-2.5 px-2 min-w-[170px]">Keterangan / Pengganti</th>
                          <th className="py-2.5 px-2 w-10 text-center">Hapus</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {batchRows.map((row, idx) => {
                          const autoDay = getJakartaDayName(row.sessionDate);
                          const isSub = row.status === 'Digantikan Guru Lain';
                          return (
                            <tr key={row.localId} className="align-top hover:bg-slate-50/50">
                              <td className="py-2 px-2 text-center font-mono text-slate-500 pt-3">{idx + 1}</td>
                              <td className="py-2 px-2">
                                <input
                                  type="date"
                                  aria-label={`Tanggal baris ${idx + 1}`}
                                  value={row.sessionDate}
                                  onChange={(e) => updateBatchRow(row.localId, 'sessionDate', e.target.value)}
                                  className="w-full px-2 py-1.5 border border-slate-300 rounded font-mono bg-white"
                                />
                              </td>
                              <td className="py-2 px-2 pt-3 font-semibold text-[#0B4EA2]">
                                {autoDay || '-'}
                              </td>
                              <td className="py-2 px-2">
                                <select
                                  aria-label={`Kelas baris ${idx + 1}`}
                                  value={row.classId}
                                  onChange={(e) => updateBatchRow(row.localId, 'classId', e.target.value)}
                                  className="w-full px-2 py-1.5 border border-slate-300 rounded bg-white"
                                >
                                  {allUnrestrictedClasses.map((c) => (
                                    <option key={c.id} value={c.id}>Kelas {c.name}</option>
                                  ))}
                                </select>
                              </td>
                              <td className="py-2 px-2">
                                <input
                                  type="text"
                                  aria-label={`Jam ke baris ${idx + 1}`}
                                  value={row.teachingHour}
                                  onChange={(e) => updateBatchRow(row.localId, 'teachingHour', e.target.value)}
                                  placeholder="1-2"
                                  className="w-full px-2 py-1.5 border border-slate-300 rounded font-mono"
                                />
                              </td>
                              <td className="py-2 px-2">
                                <input
                                  type="number"
                                  aria-label={`Jumlah JP baris ${idx + 1}`}
                                  min={1}
                                  max={12}
                                  value={row.jpCount}
                                  onChange={(e) => updateBatchRow(row.localId, 'jpCount', Math.max(1, Number(e.target.value) || 1))}
                                  className="w-full min-w-[66px] px-2 py-1.5 border border-slate-300 rounded font-mono text-center bg-white"
                                />
                              </td>
                              <td className="py-2 px-2">
                                <input
                                  type="time"
                                  aria-label={`Jam mulai baris ${idx + 1}`}
                                  value={row.startTime}
                                  onChange={(e) => updateBatchRow(row.localId, 'startTime', e.target.value)}
                                  className="w-full px-1.5 py-1.5 border border-slate-300 rounded font-mono"
                                />
                              </td>
                              <td className="py-2 px-2">
                                <input
                                  type="time"
                                  aria-label={`Jam selesai baris ${idx + 1}`}
                                  value={row.endTime}
                                  onChange={(e) => updateBatchRow(row.localId, 'endTime', e.target.value)}
                                  className="w-full px-1.5 py-1.5 border border-slate-300 rounded font-mono"
                                />
                              </td>
                              <td className="py-2 px-2">
                                <select
                                  aria-label={`Status baris ${idx + 1}`}
                                  value={row.status}
                                  onChange={(e) => updateBatchRow(row.localId, 'status', e.target.value as SubjectMeetingStatus)}
                                  className="w-full px-2 py-1.5 border border-slate-300 rounded bg-white font-medium"
                                >
                                  {SUBJECT_MEETING_STATUSES.map((st) => (
                                    <option key={st} value={st}>{st}</option>
                                  ))}
                                </select>
                              </td>
                              <td className="py-2 px-2 space-y-1">
                                {isSub && (
                                  <div className="grid grid-cols-1 gap-1">
                                    <input
                                      type="text"
                                      required
                                      value={row.substituteTeacherName}
                                      onChange={(e) => updateBatchRow(row.localId, 'substituteTeacherName', e.target.value)}
                                      placeholder="Nama guru pengganti *"
                                      className="w-full px-2 py-1 border border-amber-400 bg-amber-50 rounded"
                                    />
                                    <input
                                      type="text"
                                      value={row.substituteTeacherNip}
                                      onChange={(e) => updateBatchRow(row.localId, 'substituteTeacherNip', e.target.value)}
                                      placeholder="NIP pengganti (opsional)"
                                      className="w-full px-2 py-1 border border-slate-300 rounded font-mono"
                                    />
                                  </div>
                                )}
                                <input
                                  type="text"
                                  value={row.notes}
                                  onChange={(e) => updateBatchRow(row.localId, 'notes', e.target.value)}
                                  placeholder="Materi / keterangan..."
                                  className="w-full px-2 py-1.5 border border-slate-300 rounded"
                                />
                              </td>
                              <td className="py-2 px-2 text-center pt-2.5">
                                <button
                                  type="button"
                                  aria-label={`Hapus baris ${idx + 1}`}
                                  onClick={() => removeBatchRow(row.localId)}
                                  className="p-1 text-slate-400 hover:text-red-600 cursor-pointer"
                                >
                                  <Trash2 className="w-4 h-4" />
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>

                  {/* Batch Actions */}
                  <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                    <button
                      type="button"
                      onClick={addBatchRow}
                      className="px-3.5 py-2 text-xs font-semibold border border-[#0B4EA2]/40 bg-sky-50 text-[#0B4EA2] hover:bg-sky-100 rounded-lg flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      Tambah Baris ({batchRows.length} baris)
                    </button>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          const firstCls = classes[0] ? String(classes[0].id) : '';
                          setBatchRows([createEmptyBatchRow(todayISO, firstCls)]);
                        }}
                        className="px-3.5 py-2 text-xs font-semibold border border-slate-300 bg-white hover:bg-slate-50 rounded-lg cursor-pointer whitespace-nowrap shrink-0"
                      >
                        Batalkan
                      </button>
                      <button
                        type="button"
                        disabled={savingBatch}
                        onClick={() => submitBatch(false)}
                        className="px-4 py-2 text-xs font-semibold bg-[#0B4EA2] hover:bg-[#083D82] text-white rounded-lg flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-60"
                      >
                        <Save className="w-3.5 h-3.5" />
                        {savingBatch ? 'Menyimpan...' : 'Simpan Semua'}
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Filter Bar & Print Trigger */}
          <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3 items-end">
              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">Filter Guru</label>
                <select value={filterTeacherId} onChange={(e) => setFilterTeacherId(e.target.value)} className="w-full px-2.5 py-2 text-xs border border-slate-300 rounded-lg bg-white">
                  <option value="">Semua Guru</option>
                  {teachers.map((t) => (
                    <option key={t.id} value={t.id}>{t.full_name}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">Filter Mata Pelajaran</label>
                <select value={filterSubjectId} onChange={(e) => setFilterSubjectId(e.target.value)} className="w-full px-2.5 py-2 text-xs border border-slate-300 rounded-lg bg-white">
                  <option value="">Semua Mapel</option>
                  {subjects.map((s) => (
                    <option key={s.id} value={s.id}>[{s.code}] {s.name}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">Filter Kelas</label>
                <select value={filterClassId} onChange={(e) => setFilterClassId(e.target.value)} className="w-full px-2.5 py-2 text-xs border border-slate-300 rounded-lg bg-white">
                  <option value="">Semua Kelas</option>
                  {allUnrestrictedClasses.map((c) => (
                    <option key={c.id} value={c.id}>Kelas {c.name}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">Bulan</label>
                <select value={filterMonth} onChange={(e) => setFilterMonth(Number(e.target.value))} className="w-full px-2.5 py-2 text-xs border border-slate-300 rounded-lg bg-white">
                  <option value={0}>Semua Bulan</option>
                  {MONTHS.map((m, i) => (
                    <option key={m} value={i + 1}>{m}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">Tahun</label>
                <input
                  type="number"
                  min={2020}
                  max={2040}
                  value={filterYear}
                  onChange={(e) => setFilterYear(Number(e.target.value) || currentYear)}
                  className="w-full px-2.5 py-2 text-xs border border-slate-300 rounded-lg font-mono"
                />
              </div>
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={() => setShowPrintPreview(true)}
                  className="w-full px-3 py-2 text-xs font-semibold bg-[#0B4EA2] hover:bg-[#083D82] text-white rounded-lg flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
                >
                  <Printer className="w-3.5 h-3.5" />
                  Pratinjau &amp; Cetak PDF
                </button>
              </div>
            </div>

            {meetingsRecap && (
              <div className="pt-2 border-t border-slate-100 flex flex-wrap gap-x-6 gap-y-1 text-xs text-slate-600 font-mono tabular-nums">
                <span>
                  Pertemuan: <strong className="text-slate-900">{meetingsRecap.summary.totalMeetings}</strong>
                </span>
                <span>
                  Total JP: <strong className="text-[#0B4EA2]">{meetingsRecap.summary.totalJp} JP</strong>
                </span>
                <span>
                  Kelas Diajar: <strong className="text-slate-900">{meetingsRecap.summary.uniqueClassesCount}</strong>
                </span>
                <span>Hadir: {meetingsRecap.summary.hadirMeetings} ({meetingsRecap.summary.hadirJp} JP)</span>
                <span>Izin/Sakit/Alpa: {meetingsRecap.summary.izinMeetings + meetingsRecap.summary.sakitMeetings + meetingsRecap.summary.alpaMeetings}</span>
                <span>Digantikan: {meetingsRecap.summary.digantikanMeetings}</span>
              </div>
            )}
          </div>

          {/* Meetings List Table */}
          <div className="bg-white border border-slate-200 rounded-xl overflow-x-auto">
            {loadingMeetings ? (
              <div className="p-8 text-center text-sm text-slate-500">Memuat daftar pertemuan guru mapel...</div>
            ) : meetingsList.length === 0 ? (
              <div className="p-8 text-center text-sm text-slate-500">
                Belum ada catatan pertemuan mengajar untuk filter yang dipilih. Gunakan formulir di atas untuk menambahkan pertemuan.
              </div>
            ) : (
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 font-semibold text-slate-700">
                    <th className="py-2.5 px-3 text-center w-10">No</th>
                    <th className="py-2.5 px-3">Tanggal &amp; Hari</th>
                    <th className="py-2.5 px-3">Guru &amp; Mapel</th>
                    <th className="py-2.5 px-3 text-center">Kelas</th>
                    <th className="py-2.5 px-3 text-center">Jam Ke / JP</th>
                    <th className="py-2.5 px-3 text-center">Waktu</th>
                    <th className="py-2.5 px-3">Status</th>
                    <th className="py-2.5 px-3">Keterangan</th>
                    <th className="py-2.5 px-3 text-right">Aksi</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {meetingsList.map((m, idx) => (
                    <tr key={m.id} className="hover:bg-slate-50/70">
                      <td className="py-2.5 px-3 text-center font-mono text-slate-500">{idx + 1}</td>
                      <td className="py-2.5 px-3">
                        <div className="font-mono font-semibold text-slate-900">{formatDateId(m.sessionDate)}</div>
                        <div className="text-slate-500">{m.dayName}</div>
                      </td>
                      <td className="py-2.5 px-3">
                        <div className="font-semibold text-slate-900">{m.teacherName}</div>
                        <div className="text-[#0B4EA2] font-medium">{m.subjectName}</div>
                      </td>
                      <td className="py-2.5 px-3 text-center font-bold text-slate-900">{m.className}</td>
                      <td className="py-2.5 px-3 text-center font-mono">
                        <div>Ke-{m.teachingHour}</div>
                        <div className="font-bold text-[#007D99]">{m.jpCount} JP</div>
                      </td>
                      <td className="py-2.5 px-3 text-center font-mono text-slate-700">
                        {m.startTime}–{m.endTime}
                      </td>
                      <td className="py-2.5 px-3 font-semibold">
                        <span
                          className={
                            m.status === 'Hadir'
                              ? 'text-emerald-700'
                              : m.status === 'Digantikan Guru Lain'
                                ? 'text-amber-700'
                                : m.status === 'Alpa'
                                  ? 'text-red-700'
                                  : 'text-slate-700'
                          }
                        >
                          {m.status}
                        </span>
                        {m.status === 'Digantikan Guru Lain' && m.substituteTeacherName && (
                          <div className="text-[11px] font-normal text-amber-800">
                            Pengganti: {m.substituteTeacherName}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-slate-600 max-w-[200px] truncate">{m.notes || '-'}</td>
                      <td className="py-2.5 px-3 text-right">
                        <div className="flex items-center justify-end gap-1">
                          <button
                            type="button"
                            onClick={() => setDetailItem(m)}
                            title="Lihat Detail"
                            aria-label="Lihat Detail"
                            className="p-1.5 text-slate-600 hover:text-[#0B4EA2] rounded cursor-pointer"
                          >
                            <Eye className="w-4 h-4" />
                          </button>
                          {canManage && (
                            <>
                              <button
                                type="button"
                                onClick={() => openEditModal(m)}
                                title="Edit Pertemuan"
                                aria-label="Edit Pertemuan"
                                className="p-1.5 text-slate-600 hover:text-[#0B4EA2] rounded cursor-pointer"
                              >
                                <Edit3 className="w-4 h-4" />
                              </button>
                              <button
                                type="button"
                                onClick={() => handleDeleteMeeting(m)}
                                title="Hapus Pertemuan"
                                aria-label="Hapus Pertemuan"
                                className="p-1.5 text-slate-600 hover:text-red-600 rounded cursor-pointer"
                              >
                                <Trash2 className="w-4 h-4" />
                              </button>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      ) : (
        /* --- TAB 2: PRESERVED LEGACY STUDENT ATTENDANCE PER SUBJECT --- */
        <div className="space-y-4">
          <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
            <div className="text-xs text-slate-600">
              Pencatatan daftar hadir siswa di dalam kelas saat mata pelajaran tertentu berlangsung.
            </div>
            <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg w-fit">
              <button
                type="button"
                onClick={() => setSubTab('input')}
                className={`px-3 py-1.5 text-xs font-semibold rounded-md cursor-pointer ${
                  subTab === 'input' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
                }`}
              >
                Input Kehadiran Siswa
              </button>
              <button
                type="button"
                onClick={() => setSubTab('recap')}
                className={`px-3 py-1.5 text-xs font-semibold rounded-md cursor-pointer ${
                  subTab === 'recap' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
                }`}
              >
                Rekap Kehadiran Siswa
              </button>
            </div>
          </div>

          <div className="bg-white border border-slate-200 rounded-xl p-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">Tahun Ajaran</label>
              <select value={ayId} onChange={(e) => setAyId(e.target.value)} className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white">
                {academicYears.map((ay) => (
                  <option key={ay.id} value={ay.id}>TA {ay.name}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">Semester</label>
              <select value={semester} onChange={(e) => setSemester(e.target.value as 'Ganjil' | 'Genap')} className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white">
                <option value="Ganjil">Ganjil</option>
                <option value="Genap">Genap</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">Mata Pelajaran</label>
              <select value={subjectId} onChange={(e) => setSubjectId(e.target.value)} className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white">
                {subjects.map((s) => (
                  <option key={s.id} value={s.id}>[{s.code}] {s.name}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">Kelas</label>
              <select value={classId} onChange={(e) => setClassId(e.target.value)} className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white">
                {activeClasses.map((c) => (
                  <option key={c.id} value={c.id}>Kelas {c.name}</option>
                ))}
              </select>
            </div>

            {subTab === 'input' ? (
              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">Tanggal Pertemuan</label>
                <input type="date" value={sessionDate} onChange={(e) => setSessionDate(e.target.value)} className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg" />
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">Bulan</label>
                  <select value={recapMonth} onChange={(e) => setRecapMonth(Number(e.target.value))} className="w-full px-2.5 py-2 text-sm border border-slate-300 rounded-lg bg-white">
                    {MONTHS.map((m, i) => (
                      <option key={m} value={i + 1}>{m}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">Tahun</label>
                  <input type="number" min={2020} max={2040} value={recapYear} onChange={(e) => setRecapYear(Number(e.target.value))} className="w-full px-2.5 py-2 text-sm border border-slate-300 rounded-lg font-mono" />
                </div>
              </div>
            )}
          </div>

          {subTab === 'input' ? (
            <form onSubmit={handleSaveStudentSession} className="space-y-4">
              {holidayInfo && (
                <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 flex items-center gap-3 text-sm text-amber-900">
                  <CalendarOff className="w-5 h-5 shrink-0 text-amber-700" />
                  <div>
                    <strong>Hari Libur Kalender Sekolah:</strong> {holidayInfo.title} ({holidayInfo.holiday_type}).
                  </div>
                </div>
              )}

              <div className="bg-white border border-slate-200 rounded-xl p-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">Jam Pelajaran (JP)</label>
                  <input type="text" value={teachingHour} onChange={(e) => setTeachingHour(e.target.value)} placeholder="JP 1-2" className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg" />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">Guru Mata Pelajaran</label>
                  <select value={teacherId} onChange={(e) => setTeacherId(e.target.value)} className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white">
                    <option value="">-- Pilih Guru --</option>
                    {teachers.map((t) => (
                      <option key={t.id} value={t.id}>{t.full_name}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">Materi / Topik Pembelajaran</label>
                  <input type="text" value={topic} onChange={(e) => setTopic(e.target.value)} placeholder="mis. Senam Lantai / Pecahan" className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg" />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">Catatan Sesi</label>
                  <input type="text" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Opsional" className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg" />
                </div>
              </div>

              <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
                <div className="px-5 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2 bg-slate-50">
                  <div className="text-xs font-semibold text-slate-700">
                    {isSavedSession ? 'Sesi tersimpan di database (dapat diperbarui)' : 'Sesi baru belum disimpan'} · {students.length} siswa
                  </div>
                  {canManage && students.length > 0 && (
                    <div className="flex flex-wrap items-center gap-2">
                      {isSavedSession && (
                        <button
                          type="button"
                          onClick={() => {
                            setResetReason('');
                            setShowResetModal(true);
                          }}
                          className="px-3 py-1.5 text-xs font-semibold border border-red-300 text-red-700 bg-white hover:bg-red-50 rounded-lg flex items-center gap-1.5 cursor-pointer"
                        >
                          <RotateCcw className="w-3.5 h-3.5" />
                          Reset Sesi
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setStudents((prev) => prev.map((s) => ({ ...s, status: 'H' })))}
                        className="px-3 py-1.5 text-xs font-semibold bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg flex items-center gap-1.5 cursor-pointer"
                      >
                        <CheckCheck className="w-3.5 h-3.5" />
                        Semua Hadir (H)
                      </button>
                      <button
                        type="submit"
                        disabled={savingStu}
                        className="px-4 py-1.5 text-xs font-semibold bg-[#0B4EA2] hover:bg-[#083D82] text-white rounded-lg flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                      >
                        <Save className="w-3.5 h-3.5" />
                        {savingStu ? 'Menyimpan...' : 'Simpan Absensi Siswa'}
                      </button>
                    </div>
                  )}
                </div>

                {loadingStu ? (
                  <div className="p-8 text-center text-sm text-slate-500">Memuat daftar siswa...</div>
                ) : students.length === 0 ? (
                  <div className="p-8 text-center text-sm text-slate-500">Belum ada siswa aktif pada kelas ini.</div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse text-sm">
                      <thead>
                        <tr className="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-600">
                          <th className="py-2.5 px-4 w-12 text-center">No</th>
                          <th className="py-2.5 px-4 w-28">NIS</th>
                          <th className="py-2.5 px-4">Nama Siswa</th>
                          <th className="py-2.5 px-4 text-center">Status Kehadiran</th>
                          <th className="py-2.5 px-4">Catatan Siswa</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {students.map((stu, idx) => (
                          <tr key={stu.student_id} className="hover:bg-slate-50/70">
                            <td className="py-2 px-4 text-center font-mono text-xs text-slate-500">{idx + 1}</td>
                            <td className="py-2 px-4 font-mono text-xs text-slate-700">{stu.nis}</td>
                            <td className="py-2 px-4 font-medium text-slate-900">{stu.full_name}</td>
                            <td className="py-2 px-4">
                              <div className="flex items-center justify-center gap-1">
                                {(['H', 'S', 'I', 'A'] as AttStatus[]).map((st) => (
                                  <button
                                    key={st}
                                    type="button"
                                    disabled={!canManage}
                                    onClick={() =>
                                      setStudents((prev) =>
                                        prev.map((row) => (row.student_id === stu.student_id ? { ...row, status: st } : row)),
                                      )
                                    }
                                    className={`w-8 h-7 text-xs font-mono font-bold rounded border cursor-pointer ${
                                      stu.status === st
                                        ? st === 'H'
                                          ? 'bg-emerald-600 text-white border-emerald-600'
                                          : st === 'S'
                                            ? 'bg-amber-600 text-white border-amber-600'
                                            : st === 'I'
                                              ? 'bg-sky-600 text-white border-sky-600'
                                              : 'bg-red-600 text-white border-red-600'
                                        : 'bg-white text-slate-600 border-slate-300 hover:bg-slate-100'
                                    }`}
                                  >
                                    {st}
                                  </button>
                                ))}
                              </div>
                            </td>
                            <td className="py-2 px-4">
                              <input
                                type="text"
                                disabled={!canManage}
                                value={stu.notes || ''}
                                onChange={(e) =>
                                  setStudents((prev) =>
                                    prev.map((row) =>
                                      row.student_id === stu.student_id ? { ...row, notes: e.target.value } : row,
                                    ),
                                  )
                                }
                                placeholder="Opsional"
                                className="w-full px-2.5 py-1 text-xs border border-slate-200 rounded"
                              />
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </form>
          ) : (
            <div className="space-y-4">
              <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
                <div className="text-xs text-slate-600">
                  Total Pertemuan Tercatat: <strong className="font-mono text-slate-900">{recapData?.totalMeetings ?? 0}</strong> ·{' '}
                  {recapData?.subjectInfo ? `${recapData.subjectInfo.name} · Kelas ${recapData.classInfo?.name}` : ''}
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => exportStudentFile('excel')}
                    className="px-3 py-1.5 text-xs font-semibold border border-slate-300 bg-white hover:bg-slate-50 rounded-lg flex items-center gap-1.5 cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5 text-emerald-700" />
                    Excel F4 Landscape
                  </button>
                </div>
              </div>

              <div className="bg-white border border-slate-200 rounded-xl overflow-x-auto">
                {loadingStu ? (
                  <div className="p-8 text-center text-sm text-slate-500">Menghitung rekap pertemuan mapel...</div>
                ) : !recapData || recapData.rows.length === 0 ? (
                  <div className="p-8 text-center text-sm text-slate-500">Belum ada data siswa atau pertemuan di bulan ini.</div>
                ) : (
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="border-b border-slate-200 bg-slate-50 font-bold text-slate-700">
                        <th className="py-2.5 px-3 text-center w-10">No</th>
                        <th className="py-2.5 px-3">NIS</th>
                        <th className="py-2.5 px-3 min-w-[160px]">Nama Siswa</th>
                        {recapData.sessions.map((ses, i) => (
                          <th key={ses.id} className="py-2.5 px-2 text-center font-mono whitespace-nowrap" title={`${ses.session_date} (${ses.teaching_hour}) ${ses.topic || ''}`}>
                            P{i + 1}
                            <div className="text-[10px] font-normal text-slate-500">{formatDateId(ses.session_date).slice(0, 6)}</div>
                          </th>
                        ))}
                        <th className="py-2.5 px-2 text-center bg-emerald-50 text-emerald-800">H</th>
                        <th className="py-2.5 px-2 text-center bg-amber-50 text-amber-800">S</th>
                        <th className="py-2.5 px-2 text-center bg-sky-50 text-sky-800">I</th>
                        <th className="py-2.5 px-2 text-center bg-red-50 text-red-800">A</th>
                        <th className="py-2.5 px-3 text-right">% Hadir</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {recapData.rows.map((r, idx) => (
                        <tr key={r.student_id} className="hover:bg-slate-50/70">
                          <td className="py-2 px-3 text-center font-mono text-slate-500">{idx + 1}</td>
                          <td className="py-2 px-3 font-mono text-slate-700">{r.nis}</td>
                          <td className="py-2 px-3 font-medium text-slate-900">{r.full_name}</td>
                          {recapData.sessions.map((ses) => (
                            <td key={ses.id} className="py-2 px-2 text-center font-mono font-semibold">
                              {r.sessionStatuses[ses.id] || '-'}
                            </td>
                          ))}
                          <td className="py-2 px-2 text-center font-mono font-bold text-emerald-700">{r.hadir}</td>
                          <td className="py-2 px-2 text-center font-mono font-bold text-amber-700">{r.sakit}</td>
                          <td className="py-2 px-2 text-center font-mono font-bold text-sky-700">{r.izin}</td>
                          <td className="py-2 px-2 text-center font-mono font-bold text-red-700">{r.alpha}</td>
                          <td className="py-2 px-3 text-right font-mono font-bold text-slate-900">{r.attendanceRate}%</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Duplicate Confirmation Modal */}
      {dupWarnings && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl border border-slate-200 w-full max-w-lg p-6 space-y-4">
            <div className="flex items-start gap-3">
              <AlertTriangle className="w-6 h-6 text-amber-600 shrink-0 mt-0.5" />
              <div>
                <h3 className="text-base font-bold text-slate-900">Konfirmasi Pertemuan Ganda</h3>
                <p className="text-xs text-slate-600 mt-1">
                  Ditemukan catatan pertemuan dengan guru, tanggal, kelas, dan jam pelajaran yang sama. Apakah Anda tetap ingin menyimpan pertemuan ini?
                </p>
              </div>
            </div>
            <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 space-y-1.5 text-xs text-amber-900 max-h-48 overflow-y-auto">
              {dupWarnings.map((w, i) => (
                <div key={i}>• {w.message}</div>
              ))}
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setDupWarnings(null)}
                className="px-4 py-2 text-xs font-semibold border border-slate-300 rounded-lg cursor-pointer"
              >
                Batalkan
              </button>
              <button
                type="button"
                disabled={savingBatch}
                onClick={() => submitBatch(true)}
                className="px-4 py-2 text-xs font-semibold bg-[#0B4EA2] text-white rounded-lg cursor-pointer"
              >
                Simpan Tetap
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Detail Meeting Modal */}
      {detailItem && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl border border-slate-200 w-full max-w-lg p-6 space-y-4 max-h-[88vh] overflow-y-auto">
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-slate-900">Detail Pertemuan Mengajar #{detailItem.id}</h3>
              <button type="button" onClick={() => setDetailItem(null)} className="p-1 text-slate-500 cursor-pointer">
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="grid grid-cols-2 gap-3 text-xs border border-slate-200 rounded-lg p-3.5 bg-slate-50/70">
              <div><span className="text-slate-500 block">Guru</span><strong>{detailItem.teacherName}</strong></div>
              <div><span className="text-slate-500 block">Mata Pelajaran</span><strong>{detailItem.subjectName}</strong></div>
              <div><span className="text-slate-500 block">Tanggal &amp; Hari</span><strong className="font-mono">{formatDateId(detailItem.sessionDate)} ({detailItem.dayName})</strong></div>
              <div><span className="text-slate-500 block">Kelas</span><strong>Kelas {detailItem.className}</strong></div>
              <div><span className="text-slate-500 block">Jam Ke / Jumlah JP</span><strong className="font-mono">Ke-{detailItem.teachingHour} · {detailItem.jpCount} JP</strong></div>
              <div><span className="text-slate-500 block">Waktu Mengajar</span><strong className="font-mono">{detailItem.startTime} – {detailItem.endTime}</strong></div>
              <div><span className="text-slate-500 block">Status Kehadiran</span><strong>{detailItem.status}</strong></div>
              {detailItem.substituteTeacherName && (
                <div><span className="text-slate-500 block">Guru Pengganti</span><strong>{detailItem.substituteTeacherName} {detailItem.substituteTeacherNip ? `(${detailItem.substituteTeacherNip})` : ''}</strong></div>
              )}
              <div className="col-span-2"><span className="text-slate-500 block">Keterangan</span><span>{detailItem.notes || '-'}</span></div>
            </div>

            <div className="space-y-2">
              <div className="text-xs font-bold text-slate-800">Riwayat Perubahan (Audit Trail)</div>
              <div className="divide-y divide-slate-100 border border-slate-200 rounded-lg text-xs max-h-40 overflow-y-auto">
                {(detailItem.editHistory || []).map((h, i) => (
                  <div key={i} className="p-2.5 flex justify-between gap-3">
                    <div>
                      <span className="font-semibold text-slate-900">{h.action}</span> · {h.summary}
                      <div className="text-[11px] text-slate-500">Oleh {h.editedByName}</div>
                    </div>
                    <div className="font-mono text-[11px] text-slate-400 shrink-0">{h.editedAt.slice(0, 16).replace('T', ' ')}</div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Edit Meeting Modal */}
      {editingItem && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-white rounded-xl border border-slate-200 w-full max-w-xl p-6 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-slate-900">Edit Catatan Pertemuan Mengajar</h3>
              <button type="button" onClick={() => setEditingItem(null)} className="p-1 text-slate-500 cursor-pointer">
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleSaveEdit} className="space-y-3 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Guru Mata Pelajaran *</label>
                  <select value={editForm.teacher_id} onChange={(e) => setEditForm({ ...editForm, teacher_id: e.target.value })} className="w-full px-3 py-2 text-sm border rounded-lg bg-white">
                    {teachers.map((t) => <option key={t.id} value={t.id}>{t.full_name}</option>)}
                  </select>
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Mata Pelajaran *</label>
                  <select value={editForm.subject_id} onChange={(e) => setEditForm({ ...editForm, subject_id: e.target.value })} className="w-full px-3 py-2 text-sm border rounded-lg bg-white">
                    {subjects.map((s) => <option key={s.id} value={s.id}>[{s.code}] {s.name}</option>)}
                  </select>
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Tanggal ({getJakartaDayName(editForm.session_date) || '-'}) *</label>
                  <input type="date" required value={editForm.session_date} onChange={(e) => setEditForm({ ...editForm, session_date: e.target.value })} className="w-full px-3 py-2 text-sm border rounded-lg font-mono" />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Kelas *</label>
                  <select value={editForm.class_id} onChange={(e) => setEditForm({ ...editForm, class_id: e.target.value })} className="w-full px-3 py-2 text-sm border rounded-lg bg-white">
                    {allUnrestrictedClasses.map((c) => <option key={c.id} value={c.id}>Kelas {c.name}</option>)}
                  </select>
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Jam Ke *</label>
                  <input type="text" required value={editForm.teaching_hour} onChange={(e) => setEditForm({ ...editForm, teaching_hour: e.target.value })} className="w-full px-3 py-2 text-sm border rounded-lg font-mono" />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Jumlah JP *</label>
                  <input type="number" required min={1} max={12} value={editForm.jp_count} onChange={(e) => setEditForm({ ...editForm, jp_count: Number(e.target.value) })} className="w-full px-3 py-2 text-sm border rounded-lg font-mono" />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Jam Mulai</label>
                  <input type="time" value={editForm.start_time} onChange={(e) => setEditForm({ ...editForm, start_time: e.target.value })} className="w-full px-3 py-2 text-sm border rounded-lg font-mono" />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Jam Selesai</label>
                  <input type="time" value={editForm.end_time} onChange={(e) => setEditForm({ ...editForm, end_time: e.target.value })} className="w-full px-3 py-2 text-sm border rounded-lg font-mono" />
                </div>
              </div>

              <div>
                <label className="block font-semibold text-slate-700 mb-1">Status Kehadiran</label>
                <select value={editForm.status} onChange={(e) => setEditForm({ ...editForm, status: e.target.value as SubjectMeetingStatus })} className="w-full px-3 py-2 text-sm border rounded-lg bg-white">
                  {SUBJECT_MEETING_STATUSES.map((st) => <option key={st} value={st}>{st}</option>)}
                </select>
              </div>

              {editForm.status === 'Digantikan Guru Lain' && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-3 bg-amber-50 border border-amber-200 rounded-lg">
                  <div>
                    <label className="block font-semibold text-slate-700 mb-1">Nama Guru Pengganti *</label>
                    <input type="text" required value={editForm.substitute_teacher_name} onChange={(e) => setEditForm({ ...editForm, substitute_teacher_name: e.target.value })} className="w-full px-3 py-2 text-sm border rounded-lg bg-white" />
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-700 mb-1">NIP Pengganti (Opsional)</label>
                    <input type="text" value={editForm.substitute_teacher_nip} onChange={(e) => setEditForm({ ...editForm, substitute_teacher_nip: e.target.value })} className="w-full px-3 py-2 text-sm border rounded-lg bg-white font-mono" />
                  </div>
                </div>
              )}

              <div>
                <label className="block font-semibold text-slate-700 mb-1">Keterangan Tambahan</label>
                <textarea rows={2} value={editForm.notes} onChange={(e) => setEditForm({ ...editForm, notes: e.target.value })} className="w-full px-3 py-2 text-sm border rounded-lg" />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button type="button" onClick={() => setEditingItem(null)} className="px-4 py-2 text-xs font-semibold border rounded-lg cursor-pointer">Batal</button>
                <button type="submit" disabled={savingEdit} className="px-4 py-2 text-xs font-semibold bg-[#0B4EA2] text-white rounded-lg cursor-pointer">
                  {savingEdit ? 'Menyimpan...' : 'Simpan Perubahan'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Legacy Student Reset Modal */}
      {showResetModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl border border-slate-200 w-full max-w-md p-6 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-slate-900">Reset Sesi Absensi Siswa</h3>
              <button type="button" onClick={() => setShowResetModal(false)} className="p-1 text-slate-500 cursor-pointer">
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleResetStudentSession} className="space-y-3">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Alasan Reset *</label>
                <textarea rows={2} required minLength={3} value={resetReason} onChange={(e) => setResetReason(e.target.value)} placeholder="Contoh: Kesalahan pemilihan jam pelajaran" className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg" />
              </div>
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setShowResetModal(false)} className="px-4 py-2 text-sm border rounded-lg cursor-pointer">Batal</button>
                <button type="submit" disabled={resetting} className="px-4 py-2 text-sm font-semibold bg-red-600 text-white rounded-lg cursor-pointer">
                  {resetting ? 'Mereset...' : 'Ya, Reset Sesi'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Print Preview Modal */}
      <SubjectTeacherPrintPreviewModal
        open={showPrintPreview}
        onClose={() => setShowPrintPreview(false)}
        meetings={meetingsList}
        academicYearName={activeAy?.name || '2026/2027'}
        teacherId={filterTeacherId ? Number(filterTeacherId) : null}
        teacherName={selectedFilterTeacher?.full_name}
        teacherNip={selectedFilterTeacher?.nip || undefined}
        subjectId={filterSubjectId ? Number(filterSubjectId) : null}
        subjectName={selectedFilterSubject?.name}
        classId={filterClassId ? Number(filterClassId) : null}
        month={filterMonth > 0 ? filterMonth : null}
        year={filterYear > 0 ? filterYear : null}
        monthLabel={filterMonth > 0 ? MONTHS[filterMonth - 1] : 'Semua Bulan'}
        yearLabel={String(filterYear || currentYear)}
        settings={settings}
        notify={notify}
      />
    </div>
  );
};
