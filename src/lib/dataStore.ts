import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  setDoc,
  writeBatch,
} from 'firebase/firestore';
import { auth, db, handleFirestoreError, OperationType } from './firebase';
import {
  ALL_PERMISSIONS,
  createInitialSeedState,
  type ActivityLogRecord,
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
import type { AuthUser, SchoolSettings } from '../types';
import type { PrintTemplateConfig } from '../utils/printLayoutLogic';
import type { SignatureConfig } from '../utils/signatureLogic';
import { getNowJakartaISO, type SubjectTeacherMeetingRecord } from '../utils/subjectTeacherLogic';

const LOCAL_STORAGE_KEY = 'sddk04_local_db_v1';

let memoryState: AppDatabaseState | null = null;
let loadedMode: 'cloud' | 'local' | null = null;
let currentAuthUser: AuthUser | null = null;

export function isCloudFirestoreActive(): boolean {
  return Boolean(auth.currentUser && auth.currentUser.emailVerified);
}

export function getActiveAuthUser(): AuthUser | null {
  return currentAuthUser;
}

export function setActiveAuthUser(user: AuthUser | null): void {
  currentAuthUser = user;
}

function loadLocalState(): AppDatabaseState {
  if (typeof window === 'undefined') return createInitialSeedState();
  try {
    const raw = window.localStorage.getItem(LOCAL_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<AppDatabaseState>;
      const base = createInitialSeedState();
      return {
        ...base,
        ...parsed,
        settings: { ...base.settings, ...(parsed.settings || {}) },
        signatureSettings: {
          daily_student: { ...base.signatureSettings.daily_student, ...(parsed.signatureSettings?.daily_student || {}) },
          subject_teacher: { ...base.signatureSettings.subject_teacher, ...(parsed.signatureSettings?.subject_teacher || {}) },
        },
        printTemplates: parsed.printTemplates && parsed.printTemplates.length > 0 ? parsed.printTemplates : base.printTemplates,
      };
    }
  } catch {
    // Fallback to initial seed
  }
  const initial = createInitialSeedState();
  saveLocalState(initial);
  return initial;
}

export function saveLocalState(state: AppDatabaseState): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota warning in preview
  }
}

async function fetchCollectionDocs<T>(colName: string, maxDocs = 500): Promise<T[]> {
  try {
    const snap = await getDocs(query(collection(db, colName), limit(maxDocs)));
    return snap.docs.map((d) => d.data() as T);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, colName);
  }
}

async function writeCollectionBatch<T extends Record<string, unknown>>(
  colName: string,
  items: Array<{ docId: string; data: T }>,
): Promise<void> {
  const chunkSize = 400;
  for (let i = 0; i < items.length; i += chunkSize) {
    const batch = writeBatch(db);
    const chunk = items.slice(i, i + chunkSize);
    for (const item of chunk) {
      batch.set(doc(db, colName, item.docId), item.data);
    }
    try {
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, colName);
    }
  }
}

export async function ensureCloudUserRecord(firebaseUser: {
  uid: string;
  email: string | null;
  displayName: string | null;
}): Promise<AuthUser> {
  const email = (firebaseUser.email || '').toLowerCase();
  const isPrimaryAdmin = email === 'chansphotograper162@gmail.com';
  const now = getNowJakartaISO();

  const userRef = doc(db, 'users', firebaseUser.uid);
  let userDoc;
  try {
    userDoc = await getDoc(userRef);
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `users/${firebaseUser.uid}`);
  }

  if (userDoc.exists()) {
    const data = userDoc.data() as Record<string, unknown>;
    const roleCode = String(data.roleCode || (isPrimaryAdmin ? 'admin' : 'staf'));
    const authUser: AuthUser = {
      id: 1,
      username: String(data.username || email.split('@')[0] || 'operator'),
      fullName: String(data.fullName || firebaseUser.displayName || 'Operator Sekolah'),
      email,
      nip: null,
      position: roleCode === 'admin' ? 'Administrator Sekolah' : 'Operator Sekolah',
      roleId: roleCode === 'admin' ? 1 : 2,
      roleCode,
      roleName: roleCode === 'admin' ? 'Administrator' : 'Operator / Guru',
      assignedClassIds: Array.isArray(data.assignedClassIds) ? (data.assignedClassIds as number[]) : [],
      assignedSubjectIds: Array.isArray(data.assignedSubjectIds) ? (data.assignedSubjectIds as number[]) : [],
      teacherStaffId: typeof data.teacherStaffId === 'number' ? data.teacherStaffId : null,
      avatarPath: null,
      permissions: [...ALL_PERMISSIONS],
    };
    return authUser;
  }

  const roleCode = isPrimaryAdmin ? 'admin' : 'staf';
  const newUserPayload = {
    uid: firebaseUser.uid,
    username: (email.split('@')[0] || 'operator').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 60),
    fullName: firebaseUser.displayName || 'Operator Sekolah',
    email,
    roleCode,
    assignedClassIds: [] as number[],
    assignedSubjectIds: [] as number[],
    isActive: 1,
    createdAt: now,
    updatedAt: now,
  };

  try {
    await setDoc(userRef, newUserPayload);
    await setDoc(doc(db, 'school_staff', firebaseUser.uid), {
      uid: firebaseUser.uid,
      email,
      roleCode,
      createdAt: now,
    });
    if (isPrimaryAdmin) {
      await setDoc(doc(db, 'admins', firebaseUser.uid), {
        uid: firebaseUser.uid,
        email,
        grantedBy: 'bootstrap',
        createdAt: now,
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `users/${firebaseUser.uid}`);
  }

  return {
    id: 1,
    username: newUserPayload.username,
    fullName: newUserPayload.fullName,
    email,
    nip: null,
    position: isPrimaryAdmin ? 'Administrator Sekolah' : 'Operator Sekolah',
    roleId: isPrimaryAdmin ? 1 : 2,
    roleCode,
    roleName: isPrimaryAdmin ? 'Administrator' : 'Staf Administrasi',
    assignedClassIds: [],
    assignedSubjectIds: [],
    teacherStaffId: null,
    avatarPath: null,
    permissions: [...ALL_PERMISSIONS],
  };
}

export async function seedCloudIfEmpty(uid: string): Promise<void> {
  const sentinelRef = doc(db, 'school_settings', 'school_name');
  let sentinelSnap;
  try {
    sentinelSnap = await getDoc(sentinelRef);
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, 'school_settings/school_name');
  }
  if (sentinelSnap.exists()) return;

  const seed = createInitialSeedState();
  const now = getNowJakartaISO();

  await writeCollectionBatch(
    'school_settings',
    Object.entries(seed.settings).map(([k, v]) => ({
      docId: k,
      data: { settingKey: k, settingValue: String(v ?? ''), updatedByUid: uid, updatedAt: now },
    })),
  );
  await writeCollectionBatch(
    'academic_years',
    seed.academicYears.map((x) => ({ docId: String(x.id), data: { ...x, updatedAt: now } })),
  );
  await writeCollectionBatch(
    'classes',
    seed.classes.map((x) => ({ docId: String(x.id), data: { ...x, updatedAt: now } })),
  );
  await writeCollectionBatch(
    'subjects',
    seed.subjects.map((x) => ({ docId: String(x.id), data: { ...x, updatedAt: now } })),
  );
  await writeCollectionBatch(
    'teachers_staff',
    seed.teachers.map((t) => ({
      docId: String(t.id),
      data: {
        id: t.id,
        fullName: t.full_name,
        nip: t.nip,
        nuptk: t.nuptk,
        nrk: t.nrk,
        category: t.category,
        position: t.position,
        employmentStatus: t.employment_status,
        subjectIds: t.subject_ids || [],
        assignedClassIds: t.assigned_class_ids || [],
        notes: t.notes || null,
        email: t.email,
        phone: t.phone,
        userId: t.user_id,
        isActive: t.is_active,
        createdAt: t.created_at || now,
        updatedAt: now,
        updatedByUid: uid,
      },
    })),
  );
  await writeCollectionBatch(
    'teacher_subject_assignments',
    seed.assignments.map((x) => ({ docId: String(x.id), data: { ...x, updatedAt: now } })),
  );
  await writeCollectionBatch(
    'students',
    seed.students.map((x) => ({ docId: String(x.id), data: { ...x, updatedAt: now } })),
  );
  await writeCollectionBatch(
    'subject_teacher_meetings',
    seed.subjectTeacherMeetings.map((m) => ({
      docId: String(m.id),
      data: {
        ...m,
        createdByUid: uid,
        updatedByUid: uid,
        updatedAt: now,
      },
    })),
  );
  await writeCollectionBatch(
    'custom_attendance_templates',
    seed.customTemplates.map((x) => ({ docId: String(x.id), data: { ...x, updatedAt: now } })),
  );
  await writeCollectionBatch(
    'school_holidays',
    seed.holidays.map((x) => ({ docId: String(x.id), data: { ...x, updatedAt: now } })),
  );
  await writeCollectionBatch(
    'letter_templates',
    seed.letterTemplates.map((x) => ({ docId: String(x.id), data: { ...x, updatedAt: now } })),
  );
  await writeCollectionBatch(
    'letterheads',
    seed.letterheads.map((x) => ({ docId: String(x.id), data: { ...x, updatedAt: now } })),
  );
  await writeCollectionBatch('signature_settings', [
    { docId: 'daily_student', data: { ...seed.signatureSettings.daily_student, updatedByUid: uid, updatedAt: now } },
    { docId: 'subject_teacher', data: { ...seed.signatureSettings.subject_teacher, updatedByUid: uid, updatedAt: now } },
  ]);
  await writeCollectionBatch(
    'print_templates',
    seed.printTemplates.map((pt) => ({ docId: pt.id, data: { ...pt, updatedByUid: uid, updatedAt: now } })),
  );
  await writeCollectionBatch(
    'activity_logs',
    seed.activityLogs.map((l) => ({ docId: String(l.id), data: { ...l, updatedAt: now } })),
  );
}

export async function getDbState(forceRefresh = false): Promise<AppDatabaseState> {
  const cloud = isCloudFirestoreActive();
  const mode = cloud ? 'cloud' : 'local';

  if (memoryState && loadedMode === mode && !forceRefresh) {
    return memoryState;
  }

  if (!cloud) {
    memoryState = loadLocalState();
    loadedMode = 'local';
    return memoryState;
  }

  const uid = auth.currentUser!.uid;
  await seedCloudIfEmpty(uid);

  const base = createInitialSeedState();
  const [
    settingsDocs,
    ayDocs,
    classDocs,
    teacherDocs,
    subjectDocs,
    assignDocs,
    studentDocs,
    dailyAttDocs,
    meetingDocs,
    subjSessionDocs,
    customTplDocs,
    customSheetDocs,
    holidayDocs,
    archiveDocs,
    inDocs,
    outDocs,
    letterTplDocs,
    letterheadDocs,
    legerDocs,
    sigDocs,
    printTplDocs,
    logDocs,
    backupDocs,
  ] = await Promise.all([
    fetchCollectionDocs<{ settingKey: string; settingValue: string }>('school_settings', 200),
    fetchCollectionDocs<AppDatabaseState['academicYears'][number]>('academic_years', 100),
    fetchCollectionDocs<AppDatabaseState['classes'][number]>('classes', 200),
    fetchCollectionDocs<Record<string, unknown>>('teachers_staff', 300),
    fetchCollectionDocs<AppDatabaseState['subjects'][number]>('subjects', 200),
    fetchCollectionDocs<AppDatabaseState['assignments'][number]>('teacher_subject_assignments', 500),
    fetchCollectionDocs<StudentRecord>('students', 1500),
    fetchCollectionDocs<DailyAttendanceSession>('attendance_sessions', 1000),
    fetchCollectionDocs<SubjectTeacherMeetingRecord>('subject_teacher_meetings', 2000),
    fetchCollectionDocs<SubjectStudentSession>('subject_attendance_sessions', 500),
    fetchCollectionDocs<AppDatabaseState['customTemplates'][number]>('custom_attendance_templates', 100),
    fetchCollectionDocs<CustomSheetRecord>('custom_attendance_sheets', 300),
    fetchCollectionDocs<AppDatabaseState['holidays'][number]>('school_holidays', 300),
    fetchCollectionDocs<ArchiveRecord>('archives', 300),
    fetchCollectionDocs<IncomingLetterRecord>('incoming_letters', 300),
    fetchCollectionDocs<OutgoingLetterRecord>('outgoing_letters', 300),
    fetchCollectionDocs<AppDatabaseState['letterTemplates'][number]>('letter_templates', 100),
    fetchCollectionDocs<AppDatabaseState['letterheads'][number]>('letterheads', 50),
    fetchCollectionDocs<LegerSheetRecord>('leger_sheets', 200),
    fetchCollectionDocs<SignatureConfig>('signature_settings', 20),
    fetchCollectionDocs<PrintTemplateConfig>('print_templates', 100),
    fetchCollectionDocs<ActivityLogRecord>('activity_logs', 300),
    fetchCollectionDocs<BackupMetadataRecord>('backups', 100),
  ]);

  const settingsMap: SchoolSettings = { ...base.settings };
  for (const s of settingsDocs) {
    if (s.settingKey) settingsMap[s.settingKey] = s.settingValue ?? '';
  }

  const mappedTeachers: AppDatabaseState['teachers'] = teacherDocs.map((t) => ({
    id: Number(t.id),
    full_name: String(t.fullName || t.full_name || ''),
    nip: (t.nip as string | null) ?? null,
    nuptk: (t.nuptk as string | null) ?? null,
    nrk: (t.nrk as string | null) ?? null,
    category: (t.category as AppDatabaseState['teachers'][number]['category']) || 'guru_kelas',
    position: (t.position as string | null) ?? null,
    employment_status: (t.employmentStatus as string | null) ?? (t.employment_status as string | null) ?? null,
    subject_ids: Array.isArray(t.subjectIds) ? (t.subjectIds as number[]) : [],
    assigned_class_ids: Array.isArray(t.assignedClassIds) ? (t.assignedClassIds as number[]) : [],
    notes: (t.notes as string | null) ?? null,
    email: (t.email as string | null) ?? null,
    phone: (t.phone as string | null) ?? null,
    user_id: (t.userId as number | null) ?? null,
    is_active: Number(t.isActive ?? 1),
    created_at: String(t.createdAt || ''),
    updatedAt: String(t.updatedAt || getNowJakartaISO()),
  }));

  const sigDaily = sigDocs.find((s) => s.docScope === 'daily_student') || base.signatureSettings.daily_student;
  const sigSubj = sigDocs.find((s) => s.docScope === 'subject_teacher') || base.signatureSettings.subject_teacher;

  memoryState = {
    ...base,
    settings: settingsMap,
    academicYears: ayDocs.length > 0 ? ayDocs : base.academicYears,
    classes: classDocs.length > 0 ? classDocs : base.classes,
    teachers: mappedTeachers.length > 0 ? mappedTeachers : base.teachers,
    subjects: subjectDocs.length > 0 ? subjectDocs : base.subjects,
    assignments: assignDocs,
    students: studentDocs,
    dailyAttendance: dailyAttDocs,
    subjectTeacherMeetings: meetingDocs,
    subjectStudentSessions: subjSessionDocs,
    customTemplates: customTplDocs.length > 0 ? customTplDocs : base.customTemplates,
    customSheets: customSheetDocs,
    holidays: holidayDocs,
    archives: archiveDocs,
    incomingLetters: inDocs,
    outgoingLetters: outDocs,
    letterTemplates: letterTplDocs.length > 0 ? letterTplDocs : base.letterTemplates,
    letterheads: letterheadDocs.length > 0 ? letterheadDocs : base.letterheads,
    legerSheets: legerDocs,
    signatureSettings: {
      daily_student: sigDaily,
      subject_teacher: sigSubj,
    },
    printTemplates: printTplDocs.length > 0 ? printTplDocs : base.printTemplates,
    activityLogs: logDocs.sort((a, b) => b.created_at.localeCompare(a.created_at)),
    backups: backupDocs.sort((a, b) => b.created_at.localeCompare(a.created_at)),
  };
  loadedMode = 'cloud';
  return memoryState;
}

export async function persistDoc(
  colName: string,
  docId: string,
  data: object,
): Promise<void> {
  if (!isCloudFirestoreActive()) {
    if (memoryState) saveLocalState(memoryState);
    return;
  }
  const uid = auth.currentUser!.uid;
  const raw = data as Record<string, unknown>;
  const payload = {
    ...raw,
    updatedAt: String(raw.updatedAt || getNowJakartaISO()),
    updatedByUid: String(raw.updatedByUid || uid),
  };
  try {
    await setDoc(doc(db, colName, docId), payload);
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `${colName}/${docId}`);
  }
}

export async function persistTeacherDoc(t: AppDatabaseState['teachers'][number]): Promise<void> {
  if (!isCloudFirestoreActive()) {
    if (memoryState) saveLocalState(memoryState);
    return;
  }
  const uid = auth.currentUser!.uid;
  const now = getNowJakartaISO();
  const payload = {
    id: t.id,
    fullName: t.full_name,
    nip: t.nip ?? null,
    nuptk: t.nuptk ?? null,
    nrk: t.nrk ?? null,
    category: t.category,
    position: t.position ?? null,
    employmentStatus: t.employment_status ?? null,
    subjectIds: t.subject_ids ?? [],
    assignedClassIds: t.assigned_class_ids ?? [],
    notes: t.notes ?? null,
    email: t.email ?? null,
    phone: t.phone ?? null,
    userId: t.user_id ?? null,
    isActive: t.is_active ?? 1,
    createdAt: t.created_at || now,
    updatedAt: now,
    updatedByUid: uid,
  };
  try {
    await setDoc(doc(db, 'teachers_staff', String(t.id)), payload);
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `teachers_staff/${t.id}`);
  }
}

export async function persistSubjectMeetingDoc(m: SubjectTeacherMeetingRecord): Promise<void> {
  if (!isCloudFirestoreActive()) {
    if (memoryState) saveLocalState(memoryState);
    return;
  }
  try {
    await setDoc(doc(db, 'subject_teacher_meetings', String(m.id)), m);
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `subject_teacher_meetings/${m.id}`);
  }
}

export async function removeDoc(colName: string, docId: string): Promise<void> {
  if (!isCloudFirestoreActive()) {
    if (memoryState) saveLocalState(memoryState);
    return;
  }
  try {
    await deleteDoc(doc(db, colName, docId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `${colName}/${docId}`);
  }
}

export async function appendActivityLog(params: {
  action: string;
  module: string;
  entity_type?: string;
  entity_id?: number | string;
  details?: string;
}): Promise<void> {
  const state = await getDbState();
  const now = getNowJakartaISO();
  const nextId = state.activityLogs.reduce((max, x) => Math.max(max, x.id), 0) + 1;
  const user = currentAuthUser;
  const logEntry: ActivityLogRecord = {
    id: nextId,
    user_id: user?.id ?? 1,
    user_name: user?.fullName || 'Operator Sekolah',
    role_name: user?.roleName || 'Administrator',
    action: params.action,
    module: params.module,
    entity_type: params.entity_type || null,
    entity_id: params.entity_id ?? null,
    details: params.details || null,
    created_at: now,
    updatedAt: now,
  };
  state.activityLogs.unshift(logEntry);
  if (state.activityLogs.length > 300) state.activityLogs.length = 300;
  if (!isCloudFirestoreActive()) {
    saveLocalState(state);
    return;
  }
  try {
    await setDoc(doc(db, 'activity_logs', String(logEntry.id)), logEntry);
  } catch (err) {
    console.warn('Activity log write skipped:', err);
  }
}

export function commitLocalIfNeeded(state: AppDatabaseState): void {
  if (!isCloudFirestoreActive()) {
    saveLocalState(state);
  }
}

export async function restoreFullDatabaseState(
  restored: AppDatabaseState,
): Promise<void> {
  const now = getNowJakartaISO();
  const base = createInitialSeedState();
  const merged: AppDatabaseState = {
    ...base,
    ...restored,
    settings: { ...base.settings, ...(restored.settings || {}) },
    signatureSettings: {
      daily_student: { ...base.signatureSettings.daily_student, ...(restored.signatureSettings?.daily_student || {}), updatedAt: now },
      subject_teacher: { ...base.signatureSettings.subject_teacher, ...(restored.signatureSettings?.subject_teacher || {}), updatedAt: now },
    },
    printTemplates:
      Array.isArray(restored.printTemplates) && restored.printTemplates.length > 0
        ? restored.printTemplates
        : base.printTemplates,
  };

  memoryState = merged;
  if (!isCloudFirestoreActive()) {
    saveLocalState(merged);
    return;
  }

  const uid = auth.currentUser!.uid;
  await writeCollectionBatch(
    'school_settings',
    Object.entries(merged.settings).map(([k, v]) => ({
      docId: k,
      data: { settingKey: k, settingValue: String(v ?? ''), updatedByUid: uid, updatedAt: now },
    })),
  );
  await writeCollectionBatch('academic_years', merged.academicYears.map((x) => ({ docId: String(x.id), data: { ...x, updatedAt: now } })));
  await writeCollectionBatch('classes', merged.classes.map((x) => ({ docId: String(x.id), data: { ...x, updatedAt: now } })));
  await writeCollectionBatch('subjects', merged.subjects.map((x) => ({ docId: String(x.id), data: { ...x, updatedAt: now } })));
  await writeCollectionBatch(
    'teachers_staff',
    merged.teachers.map((t) => ({
      docId: String(t.id),
      data: {
        id: t.id,
        fullName: t.full_name,
        nip: t.nip ?? null,
        nuptk: t.nuptk ?? null,
        nrk: t.nrk ?? null,
        category: t.category,
        position: t.position ?? null,
        employmentStatus: t.employment_status ?? null,
        subjectIds: t.subject_ids ?? [],
        assignedClassIds: t.assigned_class_ids ?? [],
        notes: t.notes ?? null,
        email: t.email ?? null,
        phone: t.phone ?? null,
        userId: t.user_id ?? null,
        isActive: t.is_active ?? 1,
        createdAt: t.created_at || now,
        updatedAt: now,
        updatedByUid: uid,
      },
    })),
  );
  await writeCollectionBatch('students', merged.students.map((x) => ({ docId: String(x.id), data: { ...x, updatedAt: now } })));
  await writeCollectionBatch('attendance_sessions', merged.dailyAttendance.map((x) => ({ docId: String(x.id), data: { ...x, updatedAt: now } })));
  await writeCollectionBatch(
    'subject_teacher_meetings',
    merged.subjectTeacherMeetings.map((m) => ({
      docId: String(m.id),
      data: { ...m, createdByUid: uid, updatedByUid: uid, updatedAt: now },
    })),
  );
  await writeCollectionBatch('school_holidays', merged.holidays.map((x) => ({ docId: String(x.id), data: { ...x, updatedAt: now } })));
  await writeCollectionBatch('signature_settings', [
    { docId: 'daily_student', data: { ...merged.signatureSettings.daily_student, updatedByUid: uid, updatedAt: now } },
    { docId: 'subject_teacher', data: { ...merged.signatureSettings.subject_teacher, updatedByUid: uid, updatedAt: now } },
  ]);
  await writeCollectionBatch(
    'print_templates',
    merged.printTemplates.map((pt) => ({ docId: pt.id, data: { ...pt, updatedByUid: uid, updatedAt: now } })),
  );
}
