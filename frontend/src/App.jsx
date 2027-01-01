import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import axios from 'axios';
import { API_URL } from './config';
import ProblemStatement from './components/ProblemStatement';
import { ManagedTeachers, ManagedPasswordReset, PublicAppLinks } from './components/ManagedAccounts';
import StudentTestPage from './components/StudentTestPage';
import { AuthLayout, PasswordField } from './components/AuthLayout';
import AccessibleDialog from './components/AccessibleDialog';
import ConfirmationDialog from './components/ConfirmationDialog';
import AssignmentConfirmation from './components/AssignmentConfirmation';
import WorkedSolution from './components/WorkedSolution';
import DemoBanner from './components/DemoBanner';
import ProblemCatalogFilters from './components/ProblemCatalogFilters';
import { PracticeHeader, FolioIntro } from './components/PracticeLayout';
import './index.css';

const DEMO_MODE = import.meta.env.VITE_DEMO_MODE === 'true';
const DEMO_TEACHER_USERNAME = import.meta.env.VITE_DEMO_TEACHER_USERNAME || 'demo-teacher';
const DEMO_STUDENT_USERNAME = import.meta.env.VITE_DEMO_STUDENT_USERNAME || 'demo-student';
const DEMO_TEACHER_PASSWORD = import.meta.env.VITE_DEMO_TEACHER_PASSWORD || 'teacher-preview-26';
const DEMO_STUDENT_PASSWORD = import.meta.env.VITE_DEMO_STUDENT_PASSWORD || 'student-preview-26';
const EMPTY_CATALOG_FILTERS = { search: '', year: '', level: '', round: '' };
const EMPTY_TEST = { name: '', problemIds: [], dueDate: '', timeLimit: 30, testType: 'sprint', contestFormat: false, selectedStudentIds: null };
const EMPTY_RANDOM_CRITERIA = { count: '8', minElo: '', maxElo: '', year: '', level: '', round: '' };
const ProblemEditor = React.lazy(() => import('./components/ProblemEditor'));
const ProblemDetailPage = React.lazy(() => import('./components/ProblemDetailPage'));
const PrototypeInsights = React.lazy(() => import('./components/PrototypeInsights'));
const teacherTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const formatRemainingTime = (milliseconds) => {
  const seconds = Math.max(0, Math.ceil(Number(milliseconds || 0) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};

function AssignmentDeadline({ test }) {
  const cutoff = Date.parse(test?.deadline_at);
  if (!Number.isFinite(cutoff)) return null;
  const options = { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' };
  let format;
  try {
    format = new Intl.DateTimeFormat(undefined, { ...options, timeZone: test.due_time_zone });
  } catch {
    format = new Intl.DateTimeFormat(undefined, { ...options, timeZone: 'UTC' });
  }
  return <p className="mb-3 text-sm text-gray-600">Due <time dateTime={test.deadline_at}>{format.format(cutoff - 1)}</time></p>;
}

function CatalogLoadStatus({ status, onRetry }) {
  return status === 'error' ? (
    <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
      <span>The problem bank could not load.</span>
      <button type="button" onClick={onRetry} className="font-semibold underline">Try again</button>
    </div>
  ) : <p role="status" className="rounded-lg border border-gray-200 bg-white p-4 text-sm text-gray-600">Loading problem bank…</p>;
}

class DeferredScreen extends React.Component {
  state = { hasError: false };

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="mx-auto mt-6 max-w-xl rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900" role="alert">
          <p>This screen could not load. Reload this page to try again.</p>
          <button type="button" onClick={this.props.onBack} className="mt-2 font-semibold underline">Go back</button>
        </div>
      );
    }
    return <React.Suspense fallback={<p className="p-6 text-center text-sm text-gray-600" role="status">Loading…</p>}>{this.props.children}</React.Suspense>;
  }
}

function getCatalogMetadata(problem, demoMode) {
  const source = typeof problem.source === 'string' ? problem.source : '';
  const sourceText = `${source} ${problem.folder_name || ''}`;
  const inferredYear = Number(sourceText.match(/\b(19\d{2}|20\d{2})\b/)?.[1]) || null;
  const inferredLevel = /\bnationals?\b/i.test(sourceText) ? 'Nationals' : /\bstate\b/i.test(sourceText) ? 'State' : /\bchapter\b/i.test(sourceText) ? 'Chapter' : /\bschool\b/i.test(sourceText) ? 'School' : '';
  const inferredRound = sourceText.match(/\b(Sprint|Target|Team|Countdown|Warm-Up|Warm Up)\s+Round\b/i)?.[1] || '';
  const inferredNumber = sourceText.match(/\bproblem\s*#?\s*(\d+)\b/i)?.[1] || '';
  const year = problem.year ?? (demoMode && inferredYear == null ? 2018 + (Math.abs(Number(problem.id) || 0) % 8) : inferredYear);
  const level = problem.level || inferredLevel;
  const round = problem.round || inferredRound;
  const group = /^Original practice, Problem \d+$/.test(source)
    ? 'Original practice'
    : [year, level].filter(Boolean).join(' ') || 'Source details needed';
  return {
    year: year == null ? '' : String(year),
    level: level || '',
    round: round || '',
    number: problem.problem_number ?? inferredNumber,
    elo: problem.elo == null ? '—' : String(problem.elo),
    group,
  };
}

function getCatalogOptions(problems, demoMode) {
  const metadata = problems.map(problem => getCatalogMetadata(problem, demoMode));
  return {
    years: [...new Set(metadata.map(item => item.year).filter(Boolean))].sort((a, b) => Number(b) - Number(a)),
    levels: [...new Set(metadata.map(item => item.level).filter(Boolean))].sort(),
    rounds: [...new Set(metadata.map(item => item.round).filter(Boolean))].sort(),
  };
}

function filterCatalogProblems(problems, filters, demoMode) {
  const query = filters.search.trim().toLocaleLowerCase();
  return problems.filter(problem => {
    const metadata = getCatalogMetadata(problem, demoMode);
    const searchable = `${problem.question || ''} ${problem.source || ''} ${problem.folder_name || ''} ${metadata.year} ${metadata.level} ${metadata.round} ${metadata.number} ${metadata.elo}`.toLocaleLowerCase();
    if (query && !searchable.includes(query)) return false;
    if (filters.year && metadata.year !== filters.year) return false;
    if (filters.level && metadata.level !== filters.level) return false;
    if (filters.round && metadata.round !== filters.round) return false;
    return true;
  });
}

const App = () => {
  const [token, setToken] = useState(() => localStorage.getItem('token'));
  const [user, setUser] = useState(null);
  const [activeProblemId, setActiveProblemId] = useState(null);
  const [view, setView] = useState(() => localStorage.getItem('token') ? 'loading' : 'login');
  const [sessionError, setSessionError] = useState(null);
  const [dashboardLoadError, setDashboardLoadError] = useState(null);
  const [loginForm, setLoginForm] = useState({ username: '', password: '' });
  const [showPassword, setShowPassword] = useState(false);
  const [authError, setAuthError] = useState('');
  const [authBusy, setAuthBusy] = useState(false);
  const [authOptions, setAuthOptions] = useState(null);
  
  const [problems, setProblems] = useState([]);
  const [teacherCatalogStatus, setTeacherCatalogStatus] = useState('idle');
  const [tests, setTests] = useState([]);
  const [attempts, setAttempts] = useState([]);
  const [students, setStudents] = useState([]);
  
  const [activeTest, setActiveTest] = useState(null);
  const [testProblems, setTestProblems] = useState([]);
  const [testAnswers, setTestAnswers] = useState({});
  const [timeRemaining, setTimeRemaining] = useState(null);
  const [testDeadlineAt, setTestDeadlineAt] = useState(null);
  const [startingTestId, setStartingTestId] = useState(null);
  const [startTestError, setStartTestError] = useState('');
  const [answerSaveState, setAnswerSaveState] = useState('saved');
  const [saveRetrySignal, setSaveRetrySignal] = useState(0);
  const savedAnswersRef = useRef({});
  const savedAnswersTestIdRef = useRef(null);
  const saveQueueRef = useRef(Promise.resolve());
  const testSubmitRef = useRef({ activeTest: null, testAnswers: {}, testProblems: [] });
  
  const [editingProblem, setEditingProblem] = useState(null);
  const [problemToDelete, setProblemToDelete] = useState(null);
  const [expandedFolders, setExpandedFolders] = useState(() => new Set()); // folder names (create-test)
  const [adminExpandedFolders, setAdminExpandedFolders] = useState(() => new Set()); // folder IDs expanded in admin (empty = all collapsed)
  const [newTest, setNewTest] = useState(EMPTY_TEST);
  const [testSelectionMode, setTestSelectionMode] = useState('manual');
  const [randomCriteria, setRandomCriteria] = useState(EMPTY_RANDOM_CRITERIA);
  const [createTestError, setCreateTestError] = useState('');
  const [reviewedAssignment, setReviewedAssignment] = useState(null);
  const [createdAssignment, setCreatedAssignment] = useState(null);
  const [assigningTest, setAssigningTest] = useState(false);
  const assigningTestRef = useRef(false);
  const [newStudent, setNewStudent] = useState({ username: '', password: '' });
  const [studentRegistrationBusy, setStudentRegistrationBusy] = useState(false);
  const [studentRegistrationNotice, setStudentRegistrationNotice] = useState(null);
  const [testToDelete, setTestToDelete] = useState(null);
  const [deleteTestBusy, setDeleteTestBusy] = useState(false);
  const [deleteTestError, setDeleteTestError] = useState('');
  const [selectedTestAnalytics, setSelectedTestAnalytics] = useState(null);
  const [resumingSessionStudentId, setResumingSessionStudentId] = useState(null);
  const [sessionResumeNotice, setSessionResumeNotice] = useState('');
  const [solutionUpdateBusy, setSolutionUpdateBusy] = useState(false);
  const [solutionUpdateError, setSolutionUpdateError] = useState('');
  const manageHeadingRef = useRef(null);
  const [scoreExportError, setScoreExportError] = useState('');
  const [selectedProblemIds, setSelectedProblemIds] = useState([]);
  const [catalogFilters, setCatalogFilters] = useState(EMPTY_CATALOG_FILTERS);
  const [teacherSettings, setTeacherSettings] = useState(null);
  const [teacherSettingsLoading, setTeacherSettingsLoading] = useState(true);
  const [teacherSettingsSaving, setTeacherSettingsSaving] = useState(false);
  const [teacherSettingsError, setTeacherSettingsError] = useState('');
  const [classElo, setClassElo] = useState(null);
  const [classEloStatus, setClassEloStatus] = useState('idle');
  const [classEloError, setClassEloError] = useState('');
  const [selectedStudentId, setSelectedStudentId] = useState(null);
  const [selectedStudent, setSelectedStudent] = useState(null);
  const [studentRemovalOpen, setStudentRemovalOpen] = useState(false);
  const [studentRemovalBusy, setStudentRemovalBusy] = useState(false);
  const [studentRemovalError, setStudentRemovalError] = useState('');
  const [accountReturnView, setAccountReturnView] = useState('teacher-dashboard');
  const [accountForm, setAccountForm] = useState({ username: '', currentPassword: '', newPassword: '', confirmPassword: '' });
  const [accountBusy, setAccountBusy] = useState(false);
  const [accountError, setAccountError] = useState('');
  const [accountNotice, setAccountNotice] = useState('');
  const accountUpdatedTokenRef = useRef(null);
  const [leaderboardSortBy, setLeaderboardSortBy] = useState('cumulative'); // 'cumulative' | 'elo'
  const [attemptDetails, setAttemptDetails] = useState(null);
  const [submittingTest, setSubmittingTest] = useState(false);
  const [submissionError, setSubmissionError] = useState('');
  const [submissionNotice, setSubmissionNotice] = useState(null);
  const [testExpirationNotice, setTestExpirationNotice] = useState('');
  const submissionInProgressRef = useRef(false);

  const catalogOptions = useMemo(() => getCatalogOptions(problems, DEMO_MODE), [problems]);
  const visibleCatalogProblems = useMemo(
    () => filterCatalogProblems(problems, catalogFilters, DEMO_MODE),
    [problems, catalogFilters]
  );
  const hasCatalogFilters = Object.values(catalogFilters).some(Boolean);

  const clearDashboardData = useCallback(() => {
    setProblems([]);
    setTeacherCatalogStatus('idle');
    setTests([]);
    setAttempts([]);
    setStudents([]);
    setSelectedStudentId(null);
    setSelectedStudent(null);
    setCatalogFilters(EMPTY_CATALOG_FILTERS);
    setSelectedTestAnalytics(null);
    setAttemptDetails(null);
  }, []);

  const clearSession = useCallback((message) => {
    accountUpdatedTokenRef.current = null;
    setToken(null);
    setUser(null);
    setLoginForm({ username: '', password: '' });
    setShowPassword(false);
    setAuthBusy(false);
    setAuthError(typeof message === 'string' ? message : '');
    setAccountForm({ username: '', currentPassword: '', newPassword: '', confirmPassword: '' });
    setAccountNotice('');
    setAccountError('');
    setEditingProblem(null);
    setProblemToDelete(null);
    setTestToDelete(null);
    setNewTest(EMPTY_TEST);
    setRandomCriteria(EMPTY_RANDOM_CRITERIA);
    setTestSelectionMode('manual');
    setReviewedAssignment(null);
    setCreatedAssignment(null);
    setAssigningTest(false);
    assigningTestRef.current = false;
    setCreateTestError('');
    setSolutionUpdateBusy(false);
    setSolutionUpdateError('');
    setScoreExportError('');
    setStudentRemovalOpen(false);
    setNewStudent({ username: '', password: '' });
    setStudentRegistrationNotice(null);
    setStudentRegistrationBusy(false);
    setSubmissionError('');
    setSubmissionNotice(null);
    setTeacherSettings(null);
    setTeacherSettingsLoading(true);
    setTeacherSettingsSaving(false);
    setTeacherSettingsError('');
    setClassElo(null);
    setClassEloStatus('idle');
    setClassEloError('');
    clearDashboardData();
    setSessionError(null);
    setDashboardLoadError(null);
    setView('login');
    setTestDeadlineAt(null);
    setTestExpirationNotice('');
    setStartingTestId(null);
    setActiveTest(null);
    setTestProblems([]);
    setTestAnswers({});
    setTimeRemaining(null);
    setTestDeadlineAt(null);
    setAnswerSaveState('saved');
    savedAnswersRef.current = {};
    savedAnswersTestIdRef.current = null;
    testSubmitRef.current = { activeTest: null, testAnswers: {}, testProblems: [] };
    for (const key of Object.keys(sessionStorage)) {
      if (key === 'testInProgress' || key.startsWith('testAnswers_')) {
        sessionStorage.removeItem(key);
      }
    }
  }, [clearDashboardData]);

  const handleLogout = useCallback(async (message) => {
    const currentToken = token;
    const currentSession = testSubmitRef.current;
    if (currentToken && localStorage.getItem('token') === currentToken) {
      const config = { headers: { Authorization: `Bearer ${currentToken}` }, timeout: 2500 };
      if (currentSession.activeTest) {
        await axios.post(`${API_URL}/api/tests/${currentSession.activeTest.id}/pause`, {
          answers: currentSession.testAnswers,
          sessionRevision: currentSession.activeTest.sessionRevision
        }, config).catch(() => {});
      }
      try {
        await axios.post(`${API_URL}/api/logout`, null, config);
      } catch (error) {
        if (error.response?.status !== 401) {
          message = 'Signed out on this device. The server could not confirm that the session closed.';
        }
      }
      if (localStorage.getItem('token') === currentToken) localStorage.removeItem('token');
    }
    clearSession(message);
  }, [clearSession, token]);

  useEffect(() => {
    const syncSignOut = event => {
      if (event.storageArea !== localStorage || (event.key !== 'token' && event.key !== null)) return;
      if (token && event.newValue !== token) clearSession('Your session changed in another tab. Sign in again to continue.');
    };
    window.addEventListener('storage', syncSignOut);
    return () => window.removeEventListener('storage', syncSignOut);
  }, [clearSession, token]);

  useEffect(() => {
    if (view === 'manage-test') manageHeadingRef.current?.focus();
  }, [view]);

  useEffect(() => {
    let cancelled = false;
    axios.get(`${API_URL}/api/auth/options`).then(({ data }) => {
      if (!cancelled) setAuthOptions(data);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, []);

  // Create axios instance with useMemo with useMemo to prevent recreation on every render
  const api = useMemo(() => {
    return axios.create({
      baseURL: API_URL,
      headers: token ? { Authorization: `Bearer ${token}` } : {}
    });
  }, [token]);

  useEffect(() => {
    const syncProblemRoute = () => {
      const match = window.location.pathname.match(/^\/problems\/(\d+)$/);
      setActiveProblemId(match ? Number(match[1]) : null);
    };
    window.addEventListener('popstate', syncProblemRoute);
    return () => window.removeEventListener('popstate', syncProblemRoute);
  }, []);

  const openProblemView = (problemId) => {
    const id = Number(problemId);
    if (!Number.isSafeInteger(id) || id < 1) return;
    window.history.pushState({ problemBankView: true }, '', `/problems/${id}`);
    setActiveProblemId(id);
  };

  const closeProblemView = () => window.history.back();

  const loadTeacherSettings = useCallback(async () => {
    if (user?.role !== 'teacher' || user.must_change_password) return;
    const requestToken = token;
    setTeacherSettingsLoading(true);
    setTeacherSettingsError('');
    try {
      const { data } = await api.get('/api/teacher/settings');
      if (localStorage.getItem('token') !== requestToken) return;
      setTeacherSettings(data);
    } catch (error) {
      if (localStorage.getItem('token') !== requestToken) return;
      if (error.response?.status === 401) {
        handleLogout();
        return;
      }
      setTeacherSettingsError('Could not load the Elo visibility settings.');
    } finally {
      if (localStorage.getItem('token') === requestToken) setTeacherSettingsLoading(false);
    }
  }, [api, handleLogout, token, user?.must_change_password, user?.role]);

  useEffect(() => {
    if (user?.role === 'teacher') loadTeacherSettings();
  }, [loadTeacherSettings, user?.role]);

  const updateTeacherSettings = async (changes) => {
    if (teacherSettingsSaving) return;
    const requestToken = token;
    const previousSettings = teacherSettings;
    setTeacherSettings({ ...teacherSettings, ...changes });
    setTeacherSettingsSaving(true);
    setTeacherSettingsError('');
    try {
      const { data } = await api.put('/api/teacher/settings', changes);
      if (localStorage.getItem('token') !== requestToken) return;
      setTeacherSettings(data);
    } catch (error) {
      if (localStorage.getItem('token') !== requestToken) return;
      if (error.response?.status === 401) {
        handleLogout();
        return;
      }
      setTeacherSettings(previousSettings);
      setTeacherSettingsError('Could not confirm the change. Reload the saved settings to check.');
    } finally {
      if (localStorage.getItem('token') === requestToken) setTeacherSettingsSaving(false);
    }
  };

  const loadClassElo = useCallback(async () => {
    if (user?.role !== 'student' || user.must_change_password) return;
    const requestToken = token;
    setClassElo(null);
    setClassEloStatus('loading');
    setClassEloError('');
    try {
      const { data } = await api.get('/api/class/elo');
      if (localStorage.getItem('token') !== requestToken) return;
      if (data.available === true && Number.isFinite(data.classElo)) {
        setClassElo(data.classElo);
        setClassEloStatus('available');
      } else {
        setClassElo(null);
        setClassEloStatus('unavailable');
      }
    } catch (error) {
      if (localStorage.getItem('token') !== requestToken) return;
      setClassElo(null);
      if (error.response?.status === 401) {
        handleLogout();
        return;
      }
      if (error.response?.status === 403) {
        setClassEloStatus('unavailable');
      } else {
        setClassEloStatus('error');
        setClassEloError('Could not load the anonymous class average.');
      }
    }
  }, [api, handleLogout, token, user?.must_change_password, user?.role]);

  useEffect(() => {
    if (user?.role === 'student') loadClassElo();
  }, [loadClassElo, user?.role]);

  const loadUserData = useCallback(async (opts = {}) => {
    const preserveView = opts.preserveView ?? false;
    const requestToken = token;
    setDashboardLoadError(null);

    let userData;
    try {
      const response = await api.get('/api/me');
      userData = response.data;
    } catch (error) {
      // Ignore a late response from a session that has since been replaced or logged out.
      if (localStorage.getItem('token') !== requestToken) return;
      const status = error.response?.status;
      if (status === 401) {
        handleLogout();
        return;
      }
      console.error('Error validating session:', error);
      setSessionError('We could not verify your session right now. Your sign-in is saved; try again.');
      setView('session-error');
      return;
    }

    if (localStorage.getItem('token') !== requestToken) return;
    setSessionError(null);
    setUser(userData);
    if (userData.must_change_password) {
      setView('account-settings');
      return;
    }
    if (!preserveView) {
      if (userData.role === 'student') {
        setView('student-dashboard');
      } else if (userData.role === 'teacher') {
        setView('teacher-dashboard');
      } else if (userData.role === 'admin') {
        setView('admin-dashboard');
      } else {
        handleLogout();
        return;
      }
    }

    try {
      if (userData.role === 'student') {
        const [testsRes, attemptsRes] = await Promise.all([
          api.get('/api/tests'),
          api.get('/api/attempts')
        ]);
        if (localStorage.getItem('token') !== requestToken) return;
        setTests(testsRes.data);
        setAttempts(attemptsRes.data);
      } else if (userData.role === 'teacher') {
        const [testsRes, studentsRes] = await Promise.all([
          api.get('/api/tests'),
          api.get('/api/students')
        ]);
        if (localStorage.getItem('token') !== requestToken) return;
        setTests(testsRes.data);
        setStudents(studentsRes.data);
      } else if (userData.role === 'admin') {
        const [problemsRes] = await Promise.all([api.get('/api/problems')]);
        if (localStorage.getItem('token') !== requestToken) return;
        setProblems(problemsRes.data);
      }
    } catch (error) {
      if (localStorage.getItem('token') !== requestToken) return;
      if (error.response?.status === 401) {
        handleLogout();
        return;
      }
      console.error('Error loading dashboard data:', error);
      setDashboardLoadError('You are signed in, but some dashboard information could not be loaded. Retry, or contact the site administrator if this continues.');
    }
  }, [api, handleLogout, token]);

  const needsTeacherCatalog = user?.role === 'teacher' && !user.must_change_password && (view === 'create-test' || view === 'teacher-admin');
  useEffect(() => {
    if (!token || !needsTeacherCatalog || teacherCatalogStatus !== 'idle') return;
    const controller = new AbortController();
    api.get('/api/problems', { signal: controller.signal }).then(({ data }) => {
      if (controller.signal.aborted || localStorage.getItem('token') !== token) return;
      setProblems(data);
      setTeacherCatalogStatus('ready');
    }).catch(error => {
      if (controller.signal.aborted || localStorage.getItem('token') !== token) return;
      if (error.response?.status === 401) {
        handleLogout();
        return;
      }
      setTeacherCatalogStatus('error');
    });
    return () => controller.abort();
  }, [api, handleLogout, needsTeacherCatalog, teacherCatalogStatus, token]);

  const returnFromTest = useCallback((testId, notice) => {
    sessionStorage.removeItem('testInProgress');
    sessionStorage.removeItem('testAnswers_' + testId);
    if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
    setActiveTest(null);
    setTestProblems([]);
    setTestAnswers({});
    savedAnswersRef.current = {};
    savedAnswersTestIdRef.current = null;
    testSubmitRef.current = { activeTest: null, testAnswers: {}, testProblems: [] };
    setTimeRemaining(null);
    setTestDeadlineAt(null);
    setSubmissionError('');
    setTestExpirationNotice(notice);
    setView('student-dashboard');
    loadUserData({ preserveView: true }).catch(() => {});
  }, [loadUserData]);

  const handleExpiredTest = useCallback((testId, assignmentClosed) => {
    returnFromTest(testId, assignmentClosed
      ? 'The assignment deadline has passed. Ask your teacher to assign a new test if you need another try.'
      : 'The time limit for this test has passed, so it was closed without recording an attempt. Ask your teacher to assign a new test if you need another try.');
  }, [returnFromTest]);

  const handleReplacedTest = useCallback((test) => {
    if (testSubmitRef.current.activeTest !== test) return;
    returnFromTest(test.id, DEMO_MODE
      ? 'This test was reopened. Choose Resume Test to continue with the saved answers.'
      : 'This test was reopened. Continue in the other tab, or ask your teacher to approve resuming.');
  }, [returnFromTest]);

  const handleSubmitTest = useCallback(async () => {
    if (!activeTest || submissionInProgressRef.current) return;
    submissionInProgressRef.current = true;
    setSubmittingTest(true);
    setSubmissionError('');
    const payload = {};
    for (const p of testProblems) {
      payload[p.id] = (testAnswers[p.id] ?? '').trim();
    }
    try {
      const { data } = await api.post(`/api/tests/${activeTest.id}/submit`, {
        answers: payload,
        sessionRevision: activeTest.sessionRevision
      });
      const testId = activeTest.id;
      if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
      sessionStorage.removeItem('testInProgress');
      sessionStorage.removeItem('testAnswers_' + testId);
      setActiveTest(null);
      setTestProblems([]);
      setTestAnswers({});
      savedAnswersRef.current = {};
      savedAnswersTestIdRef.current = null;
      testSubmitRef.current = { activeTest: null, testAnswers: {}, testProblems: [] };
      setTimeRemaining(null);
      setTestDeadlineAt(null);
      setView('student-dashboard');
      loadUserData().catch(() => {});
      setSubmissionNotice({ score: data.attempt.score, total: data.attempt.total, eloChange: data.eloChange });
    } catch (error) {
      if (error.response?.status === 401) {
        handleLogout('Your session expired before the test was submitted. Sign in again; this attempt was not recorded.');
        return;
      }
      if (error.response?.status === 410) {
        handleExpiredTest(activeTest.id, error.response.data?.code === 'ASSIGNMENT_CLOSED');
        return;
      }
      if (error.response?.data?.code === 'SESSION_REPLACED') {
        handleReplacedTest(activeTest);
        return;
      }
      setSubmissionError(error.response?.data?.error || 'Could not submit your answers. Check your connection and try again.');
    } finally {
      submissionInProgressRef.current = false;
      setSubmittingTest(false);
    }
  }, [activeTest, testAnswers, testProblems, api, loadUserData, handleLogout, handleExpiredTest, handleReplacedTest]);

  // The server provides remaining time; performance.now keeps the countdown immune to wall-clock changes.
  useEffect(() => {
    if (!activeTest || testDeadlineAt === null) return;
    const timer = window.setInterval(() => {
      setTimeRemaining(Math.max(0, Math.ceil((testDeadlineAt - performance.now()) / 1000)));
    }, 250);
    return () => window.clearInterval(timer);
  }, [activeTest, testDeadlineAt]);

  useEffect(() => {
    if (timeRemaining === 0) void handleSubmitTest();
  }, [timeRemaining, handleSubmitTest]);

  // Save changed answers to the server in order so an older request cannot
  // overwrite a newer answer for the same problem.
  useEffect(() => {
    if (view !== 'taking-test' || !activeTest || savedAnswersTestIdRef.current !== activeTest.id) return;
    const answerPatch = {};
    for (const problem of testProblems) {
      const value = String(testAnswers[problem.id] ?? '');
      if (savedAnswersRef.current[problem.id] !== value) answerPatch[problem.id] = value;
    }
    if (!Object.keys(answerPatch).length) {
      setAnswerSaveState(current => current === 'saving' ? 'saved' : current);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setAnswerSaveState('saving');
      const testId = activeTest.id;
      saveQueueRef.current = saveQueueRef.current.catch(() => {}).then(async () => {
        if (cancelled || savedAnswersTestIdRef.current !== testId) return;
        await api.put(`/api/tests/${testId}/progress`, {
          answers: answerPatch,
          sessionRevision: activeTest.sessionRevision
        });
        if (testSubmitRef.current.activeTest !== activeTest) return;
        savedAnswersRef.current = { ...savedAnswersRef.current, ...answerPatch };
        const latest = testSubmitRef.current.activeTest?.id === testId
          ? testSubmitRef.current.testAnswers
          : {};
        const hasUnsavedAnswers = testProblems.some(problem =>
          savedAnswersRef.current[problem.id] !== String(latest[problem.id] ?? '')
        );
        setAnswerSaveState(hasUnsavedAnswers ? 'saving' : 'saved');
        // Re-run the comparison after the in-flight snapshot is committed. This
        // catches a quick edit back to an older value while that save was pending.
        setSaveRetrySignal(value => value + 1);
      }).catch(error => {
        if (error.response?.data?.code === 'SESSION_REPLACED') {
          handleReplacedTest(activeTest);
          return;
        }
        if (!cancelled && testSubmitRef.current.activeTest === activeTest) {
          console.error('Could not save test answers:', error);
          setAnswerSaveState('error');
        }
      });
    }, 350);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [activeTest, api, handleReplacedTest, saveRetrySignal, testAnswers, testProblems, view]);

  useEffect(() => {
    if (answerSaveState !== 'error' || view !== 'taking-test') return undefined;
    const retry = window.setInterval(() => setSaveRetrySignal(value => value + 1), 5000);
    return () => window.clearInterval(retry);
  }, [answerSaveState, view]);

  // A lightweight heartbeat checkpoints remaining time even when a student is
  // thinking and has not changed an answer recently.
  useEffect(() => {
    if (view !== 'taking-test' || !activeTest) return undefined;
    const heartbeat = window.setInterval(() => {
      api.put(`/api/tests/${activeTest.id}/progress`, {
        answers: {},
        sessionRevision: activeTest.sessionRevision
      }).then(({ data }) => {
        if (testSubmitRef.current.activeTest !== activeTest) return;
        const remainingMs = Math.max(0, Number(data.remainingMs) || 0);
        const serverDeadline = performance.now() + remainingMs;
        setTestDeadlineAt(current => Math.min(current ?? serverDeadline, serverDeadline));
      }).catch(error => {
        if (testSubmitRef.current.activeTest !== activeTest) return;
        const { code, error: message } = error.response?.data || {};
        if (code === 'SESSION_REPLACED') {
          handleReplacedTest(activeTest);
        } else if (code === 'RESUME_REQUIRED' || code === 'TEACHER_APPROVAL_REQUIRED') {
          returnFromTest(activeTest.id, message);
        } else if (error.response?.status === 410) {
          setTestDeadlineAt(performance.now());
          setTimeRemaining(0);
        } else if (error.response?.status !== 409) {
          setAnswerSaveState('error');
        }
      });
    }, 10000);
    return () => window.clearInterval(heartbeat);
  }, [activeTest, api, handleReplacedTest, returnFromTest, view]);

  // Keep the latest answers ready for page-exit and sign-out checkpointing.
  useEffect(() => {
    if (view === 'taking-test' && activeTest) {
      testSubmitRef.current = { activeTest, testAnswers, testProblems };
    }
  }, [view, activeTest, testAnswers, testProblems]);

  // Page exits pause the server clock and checkpoint the latest answer state.
  useEffect(() => {
    if (view !== 'taking-test' || !activeTest) return undefined;
    const onPageHide = () => {
      const { activeTest: test, testAnswers: answers } = testSubmitRef.current;
      const currentToken = localStorage.getItem('token');
      if (!test || !currentToken) return;
      fetch(`${API_URL}/api/tests/${test.id}/pause`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${currentToken}` },
        body: JSON.stringify({ answers, sessionRevision: test.sessionRevision }),
        keepalive: true
      }).catch(() => {});
    };
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
    };
  }, [view, activeTest]);

  // Load user data when token changes
  useEffect(() => {
    if (token) {
      loadUserData({ preserveView: token === accountUpdatedTokenRef.current });
    }
  }, [token, loadUserData]);

  // When entering create-test, all folders start collapsed
  useEffect(() => {
    if (view === 'create-test') {
      setExpandedFolders(new Set());
    }
  }, [view]);

  // Load student profile when viewing student-profile
  useEffect(() => {
    if (view === 'student-profile' && selectedStudentId && user?.role === 'teacher') {
      setSelectedStudent(null);
      api.get(`/api/students/${selectedStudentId}`)
        .then(({ data }) => setSelectedStudent(data))
        .catch(() => {
          alert('Error loading student profile');
          setView('teacher-dashboard');
          setSelectedStudentId(null);
        });
    }
  }, [view, selectedStudentId, user?.role, api]);

  const handleLogin = async (e) => {
    e.preventDefault();
    setAuthError('');
    setAuthBusy(true);
    try {
      const { data } = await axios.post(`${API_URL}/api/login`, loginForm);
      clearDashboardData();
      setLoginForm({ username: '', password: '' });
      setShowPassword(false);
      localStorage.setItem('token', data.token);
      setToken(data.token);
      setUser(data.user);
      setSessionError(null);
      setDashboardLoadError(null);
      setView('loading');
    } catch (error) {
      const msg = error.response?.data?.error || (error.response?.status === 401 ? 'Invalid credentials' : (error.message || 'Login failed'));
      setAuthError(msg);
    } finally {
      setAuthBusy(false);
    }
  };

  const startTest = async (test) => {
    if (startingTestId !== null) return;
    setStartTestError('');
    setTestExpirationNotice('');
    const hasAttempt = attempts.find(a => a.test_id === test.id);
    if (hasAttempt) {
      alert('You have already completed this test');
      return;
    }

    setStartingTestId(test.id);
    const requestToken = token;
    let startedSession = null;
    try {
      const { data: session } = await api.post(`/api/tests/${test.id}/start`);
      startedSession = session;
      const countdownEndsAt = performance.now() + Math.max(0, Number(session.remainingMs) || 0);
      if (!requestToken || localStorage.getItem('token') !== requestToken) return;
      const testProbs = session.problems ?? (await api.get(`/api/tests/${test.id}/problems`)).data;
      if (!requestToken || localStorage.getItem('token') !== requestToken) return;
      sessionStorage.removeItem('testInProgress');
      sessionStorage.removeItem('testAnswers_' + test.id);
      
      const currentTest = { ...test, sessionRevision: session.sessionRevision };
      setActiveTest(currentTest);
      setTestProblems(testProbs);
      const savedAnswers = session.answers && typeof session.answers === 'object' ? session.answers : {};
      savedAnswersRef.current = savedAnswers;
      savedAnswersTestIdRef.current = test.id;
      testSubmitRef.current = { activeTest: currentTest, testAnswers: savedAnswers, testProblems: testProbs };
      setAnswerSaveState('saved');
      setTestDeadlineAt(countdownEndsAt);
      setTimeRemaining(Math.max(0, Math.ceil((countdownEndsAt - performance.now()) / 1000)));
      setTestAnswers(savedAnswers);
      setView('taking-test');
      try {
        document.documentElement.requestFullscreen?.().catch(() => {});
      } catch {
        // Fullscreen optional; user may deny
      }
    } catch (error) {
      if (localStorage.getItem('token') !== requestToken) return;
      if (startedSession && requestToken) {
        await api.post(`/api/tests/${test.id}/pause`, {
          answers: startedSession.answers || {},
          sessionRevision: startedSession.sessionRevision
        }).catch(() => {});
      }
      if (error.response?.status === 401) {
        handleLogout('Your session expired. Sign in again to continue.');
        return;
      }
      if (error.response?.status === 410) {
        handleExpiredTest(test.id, error.response.data?.code === 'ASSIGNMENT_CLOSED');
        return;
      }
      if (error.response?.status === 409) {
        setStartTestError(error.response?.data?.error || 'Complete the previous Target stage before starting this one.');
        loadUserData({ preserveView: true }).catch(() => {});
        return;
      }
      setStartTestError(error.response?.data?.error || (error.response ? 'Could not start this test. Please retry; saved work is kept with your account.' : 'Could not reach the server. Check your connection; saved work is kept with your account.'));
    } finally {
      setStartingTestId(null);
    }
  };

  const updateTestAnswers = (nextAnswers) => {
    const answers = typeof nextAnswers === 'function'
      ? nextAnswers(testSubmitRef.current.testAnswers)
      : nextAnswers;
    testSubmitRef.current = { ...testSubmitRef.current, testAnswers: answers };
    setAnswerSaveState('saving');
    setTestAnswers(answers);
  };

  const reviewAssignment = (randomCandidates) => {
    const randomSelection = testSelectionMode === 'random';
    const randomSelectionKey = randomSelection ? JSON.stringify([newTest.testType, randomCriteria]) : null;
    let problemIds = [...newTest.problemIds];
    if (randomSelection) {
      const candidateIds = randomCandidates.map(problem => problem.id);
      const previousIds = reviewedAssignment?.payload.problemIds;
      if (reviewedAssignment?.randomSelectionKey === randomSelectionKey && previousIds.every(id => candidateIds.includes(id))) {
        problemIds = previousIds;
      } else {
        const count = Number(randomCriteria.count);
        for (let index = 0; index < count; index += 1) {
          const next = index + Math.floor(Math.random() * (candidateIds.length - index));
          [candidateIds[index], candidateIds[next]] = [candidateIds[next], candidateIds[index]];
        }
        problemIds = candidateIds.slice(0, count);
      }
    }
    const eligibleStudents = newTest.selectedStudentIds === null
      ? students
      : students.filter(student => newTest.selectedStudentIds.includes(student.id));
    setReviewedAssignment({
      randomSelectionKey,
      studentCount: eligibleStudents.length,
      payload: {
        name: newTest.name.trim(),
        problemIds,
        dueDate: newTest.dueDate,
        dueTimeZone: teacherTimeZone,
        timeLimit: newTest.timeLimit,
        testType: newTest.testType,
        contestFormat: newTest.contestFormat,
        ...(randomSelection && { freezeProblemElos: true }),
        ...(!DEMO_MODE && { studentIds: eligibleStudents.map(student => student.id) }),
      },
    });
    setCreateTestError('');
    setView('review-assignment');
  };

  const createTest = async () => {
    if (!reviewedAssignment || assigningTestRef.current) return;
    assigningTestRef.current = true;
    setAssigningTest(true);
    setCreateTestError('');
    try {
      const { data } = await api.post('/api/tests', reviewedAssignment.payload);
      if (localStorage.getItem('token') !== token) return;
      const assignments = data.tests ?? [data];
      setCreatedAssignment({
        name: assignments[0].name,
        studentCount: assignments[0].assigned_student_count,
        problemIds: assignments.flatMap(test => test.problem_ids),
        target: assignments.length > 1,
        deadline: assignments[0],
      });
      setTests(current => [...assignments, ...current]);
      setNewTest(EMPTY_TEST);
      setTestSelectionMode('manual');
      setRandomCriteria(EMPTY_RANDOM_CRITERIA);
      setReviewedAssignment(null);
      setExpandedFolders(new Set());
      setView('assignment-confirmed');
    } catch (error) {
      if (localStorage.getItem('token') !== token) return;
      setCreateTestError(error.response?.data?.error || 'We could not confirm the assignment. Check your dashboard before trying again.');
    } finally {
      if (localStorage.getItem('token') === token) {
        assigningTestRef.current = false;
        setAssigningTest(false);
      }
    }
  };

  const openAccountSettings = () => {
    setAccountReturnView(view);
    setAccountForm({ username: '', currentPassword: '', newPassword: '', confirmPassword: '' });
    setAccountError('');
    setAccountNotice('');
    setView('account-settings');
  };

  const saveAccountSettings = async (event) => {
    event.preventDefault();
    if (accountForm.newPassword && accountForm.newPassword !== accountForm.confirmPassword) {
      setAccountError('The new passwords do not match.');
      return;
    }
    setAccountBusy(true);
    setAccountError('');
    try {
      const payload = { currentPassword: accountForm.currentPassword };
      if (accountForm.username.trim()) payload.username = accountForm.username.trim();
      if (accountForm.newPassword) payload.newPassword = accountForm.newPassword;
      const { data } = await api.put('/api/me', payload);
      if (localStorage.getItem('token') !== token) return;
      accountUpdatedTokenRef.current = user.must_change_password ? null : data.token;
      localStorage.setItem('token', data.token);
      setToken(data.token);
      setUser(data.user);
      setAccountForm({ username: '', currentPassword: '', newPassword: '', confirmPassword: '' });
      if (!user.must_change_password) setAccountNotice('Account settings saved. Other signed-in sessions have been closed.');
    } catch (error) {
      if (error.response?.status === 401 && error.response?.data?.error !== 'Current password is incorrect.') {
        handleLogout('Your session expired. Sign in again to continue.');
        return;
      }
      setAccountError(error.response?.data?.error || 'Could not save account settings. Please try again.');
    } finally {
      setAccountBusy(false);
    }
  };

  const removeSelectedStudent = async () => {
    if (!selectedStudent?.id) return;
    setStudentRemovalBusy(true);
    setStudentRemovalError('');
    try {
      await api.delete(`/api/students/${selectedStudent.id}`);
      setStudents(current => current.filter(student => student.id !== selectedStudent.id));
      setStudentRemovalOpen(false);
      setSelectedStudentId(null);
      setSelectedStudent(null);
      setView('teacher-dashboard');
    } catch (error) {
      setStudentRemovalError(error.response?.data?.error || 'Could not remove this student. Please try again.');
    } finally {
      setStudentRemovalBusy(false);
    }
  };

  const confirmDeleteProblem = async (id) => {
    setProblemToDelete(null);
    try {
      await api.delete(`/api/problems/${id}`);
      loadUserData({ preserveView: true });
    } catch (error) {
      alert(error.response?.data?.error || 'Error deleting problem');
    }
  };

  const bulkDeleteProblems = async () => {
    if (selectedProblemIds.length === 0) return;
    const visibleIds = new Set(visibleCatalogProblems.map(problem => problem.id));
    const hiddenCount = selectedProblemIds.filter(id => !visibleIds.has(id)).length;
    const hiddenMessage = hiddenCount ? ` ${hiddenCount} selected problem${hiddenCount === 1 ? ' is' : 's are'} hidden by the current search and will also be deleted.` : '';
    if (!confirm(`Delete all ${selectedProblemIds.length} selected problem(s)?${hiddenMessage}`)) return;
    try {
      await api.delete('/api/problems/bulk', { data: { ids: selectedProblemIds } });
      setSelectedProblemIds([]);
      loadUserData({ preserveView: true });
    } catch (error) {
      alert(error.response?.data?.error || 'Error deleting problems');
    }
  };

  const confirmDeleteTest = async () => {
    if (!testToDelete || deleteTestBusy) return;
    setDeleteTestBusy(true);
    setDeleteTestError('');
    try {
      await api.delete(`/api/tests/${testToDelete.id}`);
      setTestToDelete(null);
      setSelectedTestAnalytics(null);
      setSessionResumeNotice('');
      setView('teacher-dashboard');
      await loadUserData({ preserveView: true });
    } catch (error) {
      setDeleteTestError(error.response?.data?.error || 'Could not delete this test. Please try again.');
    } finally {
      setDeleteTestBusy(false);
    }
  };

  const loadTestAnalytics = async (testId) => {
    setScoreExportError('');
    try {
      const [attemptsResponse, sessionsResponse, testsResponse] = await Promise.all([
        api.get(`/api/tests/${testId}/attempts`),
        api.get(`/api/tests/${testId}/sessions`),
        api.get('/api/tests'),
      ]);
      if (localStorage.getItem('token') !== token) return false;
      setTests(testsResponse.data);
      setSelectedTestAnalytics({ testId, attempts: attemptsResponse.data, sessions: sessionsResponse.data });
      setSessionResumeNotice('');
      return true;
    } catch (error) {
      if (localStorage.getItem('token') === token) {
        alert(error.response?.data?.error || 'Could not load this test. Please try again.');
      }
      return false;
    }
  };

  const updateStudentReview = async (test, field) => {
    setSolutionUpdateBusy(true);
    setSolutionUpdateError('');
    try {
      const { data } = await api.put(`/api/tests/${test.id}`, { [field]: !test[field] });
      if (localStorage.getItem('token') !== token) return;
      setTests(current => current.map(item => item.id === test.id ? { ...item, ...data } : item));
    } catch (error) {
      if (localStorage.getItem('token') !== token) return;
      setSolutionUpdateError(error.response?.data?.error || 'Could not update what students can see. Please try again.');
    } finally {
      if (localStorage.getItem('token') === token) setSolutionUpdateBusy(false);
    }
  };

  const downloadPracticeFile = async (path, filename, failureMessage) => {
    setScoreExportError('');
    try {
      const { data } = await api.get(path, { responseType: 'blob' });
      if (localStorage.getItem('token') !== token) return;
      const url = URL.createObjectURL(data);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      if (localStorage.getItem('token') === token) setScoreExportError(failureMessage);
    }
  };

  const registerStudent = async (event) => {
    event.preventDefault();
    if (studentRegistrationBusy) return;
    const username = newStudent.username.trim();
    const password = newStudent.password;
    if (!username || !password) {
      setStudentRegistrationNotice({ error: true, message: 'Enter a username and password.' });
      return;
    }
    if (Array.from(password).length < 12 || new TextEncoder().encode(password).length > 72) {
      setStudentRegistrationNotice({ error: true, message: 'Use at least 12 characters and at most 72 UTF-8 bytes for the password.' });
      return;
    }
    setStudentRegistrationBusy(true);
    setStudentRegistrationNotice(null);
    try {
      const { data } = await api.post('/api/students', { username, password });
      if (localStorage.getItem('token') !== token) return;
      setNewStudent({ username: '', password: '' });
      setStudents(current => [...current, { ...data, cumulative_score: 0 }]);
      setStudentRegistrationNotice({ error: false, message: `${data.username} was added to your roster.` });
    } catch (error) {
      if (localStorage.getItem('token') === token) {
        setStudentRegistrationNotice({ error: true, message: error.response?.data?.error || 'Could not add this student.' });
      }
    } finally {
      if (localStorage.getItem('token') === token) setStudentRegistrationBusy(false);
    }
  };

if (view === 'session-error') {
  return (
    <>
      <DemoBanner />
      <div className="min-h-screen bg-[#f1f6fd] flex items-center justify-center p-6">
        <div className="w-full max-w-md rounded-xl bg-white p-6 text-center shadow">
          <h1 className="mb-2 text-xl font-semibold text-gray-800">Session check unavailable</h1>
          <p className="mb-5 text-sm text-gray-600">{sessionError}</p>
          <div className="flex justify-center gap-3">
            <button type="button" onClick={() => loadUserData()} className="rounded-lg bg-[#2a61ba] px-4 py-2 text-sm font-medium text-white">Retry</button>
            <button type="button" onClick={handleLogout} className="rounded-lg border px-4 py-2 text-sm text-gray-700">Log out</button>
          </div>
        </div>
      </div>
    </>
  );
}

if (view === 'login') {
  return (
    <>
      <DemoBanner />
      <AuthLayout>
        {DEMO_MODE && <div className="mb-4 rounded-lg border border-sky-200 bg-sky-50 px-3 py-3 text-sm leading-5 text-sky-950" role="note">
          <p>Use a fictional shared demo account. Signup is disabled; this preview is separate from production.</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button type="button" onClick={() => setLoginForm({ username: DEMO_TEACHER_USERNAME, password: DEMO_TEACHER_PASSWORD })} className="min-h-10 rounded-lg border border-sky-300 bg-white px-3 font-semibold text-sky-900 hover:bg-sky-100">Fill teacher login</button>
            <button type="button" onClick={() => setLoginForm({ username: DEMO_STUDENT_USERNAME, password: DEMO_STUDENT_PASSWORD })} className="min-h-10 rounded-lg border border-sky-300 bg-white px-3 font-semibold text-sky-900 hover:bg-sky-100">Fill student login</button>
          </div>
          <p className="mt-2 text-xs">Teacher password: <code className="rounded bg-white px-1">{DEMO_TEACHER_PASSWORD}</code> · Student password: <code className="rounded bg-white px-1">{DEMO_STUDENT_PASSWORD}</code></p>
        </div>}
        {authError && <div className="auth-alert" role="alert">{authError}</div>}
        <form onSubmit={handleLogin} className="auth-form">
          <div className="auth-field">
            <label htmlFor="login-username">Username</label>
            <input id="login-username" name="username" type="text" autoComplete="username" value={loginForm.username} onChange={e => setLoginForm({ ...loginForm, username: e.target.value })} required />
          </div>
          <PasswordField id="login-password" value={loginForm.password} onChange={e => setLoginForm({ ...loginForm, password: e.target.value })} autoComplete="current-password" visible={showPassword} onToggle={() => setShowPassword(value => !value)} />
          <button type="submit" className="auth-primary-button" disabled={authBusy}>{authBusy ? 'Signing in…' : 'Sign in'}</button>
        </form>
        {!DEMO_MODE && <p className="auth-switch">Need help signing in? Ask your teacher or platform administrator.</p>}
        <PublicAppLinks options={authOptions} />
      </AuthLayout>
    </>
  );
}

if (view === 'taking-test' && activeTest) {
  return (
      <StudentTestPage
        activeTest={activeTest}
        demoMode={DEMO_MODE}
        timeRemaining={timeRemaining}
        testProblems={testProblems}
        testAnswers={testAnswers}
        setTestAnswers={updateTestAnswers}
        token={token}
        answerSaveState={answerSaveState}
        onLogout={() => handleLogout(DEMO_MODE
          ? 'Sign back in and choose Resume Test to continue.'
          : 'Your saved test is paused. Ask your teacher to approve resuming it before continuing.')}
        onSubmit={handleSubmitTest}
        submitting={submittingTest}
        submissionError={submissionError}
        onOpenReview={() => setSubmissionError('')}
      />
  );
}

if (view === 'student-dashboard' && user) {
  const showPersonalElo = Number.isFinite(user.elo);
  const availableTests = tests.filter(
    (t) => !attempts.find((a) => a.test_id === t.id)
  );

  return (
    <>
      <DemoBanner />
      <PracticeHeader audience="Student workspace" demoMode={DEMO_MODE} onLogout={handleLogout} onSettings={openAccountSettings} />
      <main className="student-dashboard mx-auto grid w-full max-w-6xl gap-6 px-4 py-6 sm:gap-8 sm:px-6 sm:py-8">
        <FolioIntro title={`Ready when you are, ${user.username}.`} description="Find your next practice below. Take it one problem at a time." count={availableTests.filter(test => !test.assignment_closed).length} countLabel="tests to explore" />

        {dashboardLoadError && (
          <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
            <span>{dashboardLoadError}</span>
            <button type="button" onClick={() => loadUserData({ preserveView: true })} className="font-semibold underline">Retry loading</button>
          </div>
        )}

        {submissionNotice && (
          <div role="status" className="rounded-xl border border-green-200 bg-green-50 p-4 text-sm font-medium text-green-900">
            Test submitted. Score {submissionNotice.score}/{submissionNotice.total}.
            {showPersonalElo && Number.isFinite(submissionNotice.eloChange) && (
              <> Elo change {submissionNotice.eloChange >= 0 ? '+' : ''}{submissionNotice.eloChange}.</>
            )}
          </div>
        )}
        {testExpirationNotice && (
          <div role="status" className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm font-medium text-amber-950">{testExpirationNotice}</div>
        )}
        {startTestError && (
          <div role="alert" className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm font-medium text-amber-950">{startTestError}</div>
        )}

        {/* Content */}
        <div className="grid gap-6 sm:gap-8 md:grid-cols-2">

          {/* Available Tests */}
          <section className="min-w-0" aria-labelledby="assigned-tests-heading">
            <h2 id="assigned-tests-heading" className="text-lg font-semibold mb-4 text-gray-800">
              Assigned Tests
            </h2>

            {availableTests.length === 0 ? (
              <div className="bg-white rounded-xl shadow p-6 text-gray-500 text-center">
                {DEMO_MODE ? 'No fresh tests available. The shared student account can take each assignment once; ask the demo teacher to create a new assignment for another run.' : 'You’re all caught up. New tests from your teacher will appear here.'}
              </div>
            ) : (
              <div className="grid gap-4">
                {availableTests.map((test) => {
                  const needsApproval = test.has_session && !test.resume_available;
                  let actionLabel = test.has_session ? 'Resume Test' : 'Start Test';
                  if (startingTestId === test.id) actionLabel = 'Preparing test…';
                  else if (test.assignment_closed) actionLabel = 'Assignment closed';
                  else if (test.sequence_locked) actionLabel = 'Locked';
                  else if (test.session_expired) actionLabel = 'Time expired';
                  else if (needsApproval) actionLabel = 'Teacher approval required';

                  return <div key={test.id} className="bg-white rounded-xl shadow p-4">
                    <h3 className="font-semibold text-gray-800 mb-1">
                      {test.name}
                    </h3>
                    {test.target_stage && <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-[#2a61ba]">Target · Stage {test.target_stage} of 4</p>}
                    <p className="text-sm text-gray-500 mb-3">
                      {test.test_type === 'target' ? 'Target' : 'Sprint'} · {(test.problem_ids || []).length} questions ·{' '}
                      {test.time_limit} min
                    </p>
                    <AssignmentDeadline test={test} />
                    {!test.assignment_closed && (
                      <>
                        {test.sequence_locked && <p className="mb-3 rounded-lg bg-gray-100 px-3 py-2 text-xs leading-5 text-gray-700">Complete the previous Target stage to unlock this test.</p>}
                        {test.has_session && !test.session_expired && (
                          <p className="mb-3 rounded-lg bg-blue-50 px-3 py-2 text-xs leading-5 text-blue-900">
                            {DEMO_MODE ? 'Your answers are saved. Choose Resume Test to continue.' : test.resume_approved
                              ? `Your teacher approved resuming. Choose Resume Test to continue with up to ${formatRemainingTime(test.session_remaining_ms)} left.`
                              : 'Your answers are saved. Ask your teacher to approve resuming this test, then refresh this page.'}
                          </p>
                        )}
                        <p className="mb-3 text-xs leading-5 text-gray-600">{DEMO_MODE ? 'Demo scoring: ' : 'Scoring: '}{test.test_type === 'target' ? '2 points per correct answer.' : '1 point per correct answer.'} ELO updates separately for each problem.</p>
                        {!DEMO_MODE && <p className="mb-3 rounded-lg bg-amber-50 px-3 py-2 text-xs leading-5 text-amber-900">Answers save as you work. Closing the test pauses it. Your teacher must approve before you can resume.</p>}
                      </>
                    )}
                    <button
                      type="button"
                      onClick={() => startTest(test)}
                      disabled={startingTestId !== null || test.assignment_closed || test.session_expired || test.sequence_locked || needsApproval}
                      aria-busy={startingTestId === test.id}
                      className="w-full bg-[#2a61ba] hover:bg-[#20529f] disabled:cursor-not-allowed disabled:opacity-70 text-white py-2 rounded-lg text-sm font-medium"
                    >
                      {actionLabel}
                    </button>
                  </div>;
                })}
              </div>
            )}
          </section>

          {/* Test History */}
          <section className="min-w-0" aria-labelledby="test-history-heading">
            <h2 id="test-history-heading" className="text-lg font-semibold mb-4 text-gray-800">
              Test History
            </h2>
            {!DEMO_MODE && attempts.length > 0 && (
              <button type="button" className="mb-3 text-sm font-semibold text-[#2a61ba] underline" onClick={() => downloadPracticeFile('/api/me/practice-history.json', 'practice-history.json', 'Could not download your practice history. Try again.')}>Download my practice history (JSON)</button>
            )}
            {scoreExportError && <p role="alert" className="mb-3 text-sm text-red-800">{scoreExportError}</p>}
            <p className="text-sm text-gray-500 mb-3">
              Choose View Details to review your results. Posted solutions appear after everyone submits or the assignment closes.
            </p>

            {attempts.length === 0 ? (
              <div className="bg-white rounded-xl shadow p-6 text-gray-500 text-center">
                No completed tests
              </div>
            ) : (
              <div className="grid gap-4">
                {attempts.map((attempt) => {
                  const test = tests.find(
                    (t) => t.id === attempt.test_id
                  );
                  const delta = showPersonalElo && Number.isFinite(attempt.elo_before) && Number.isFinite(attempt.elo_after)
                    ? attempt.elo_after - attempt.elo_before
                    : null;

                  return (
                    <div
                      key={attempt.id}
                      className="bg-white rounded-xl shadow p-4"
                    >
                      <h3 className="font-semibold text-gray-800 mb-1">
                        {test?.name || 'Unknown Test'}
                      </h3>
                      {test?.target_stage && <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-[#2a61ba]">Target · Stage {test.target_stage} of 4</p>}
                      <p className="text-sm text-gray-500">
                        Score: {attempt.score}/{attempt.total} (
                        {Math.round(
                          (attempt.score / attempt.total) * 100
                        )}
                        %)
                      </p>
                      {delta !== null && (
                        <p className={`text-sm font-medium ${delta >= 0 ? 'text-green-700' : 'text-red-700'}`}>
                          Elo {delta >= 0 ? '+' : ''}{delta}
                        </p>
                      )}
                      <button
                        onClick={async () => {
                          try {
                            const { data } = await api.get(`/api/attempts/${attempt.id}/details`);
                            setAttemptDetails(data);
                          } catch {
                            alert('Error loading attempt details');
                          }
                        }}
                        className="mt-2 text-sm text-[#2a61ba] font-medium hover:underline"
                      >
                        View Details
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>

        {/* Progress summary */}
        <section className="progress-summary rounded-xl border border-gray-200 bg-white p-6" aria-labelledby="student-progress-heading">
          <h2 id="student-progress-heading" className="text-2xl font-semibold text-gray-800 mb-1">
            Your progress
          </h2>
          <p className="text-sm text-gray-500 mb-4">
            A snapshot of what you’re learning
          </p>

          <div className="flex flex-wrap gap-4 justify-start">
            {showPersonalElo && (
              <div className="inline-flex flex-col items-center bg-[#e6effb] px-6 py-4 rounded-xl">
                <span className="text-xs text-gray-600 mb-1">Your Elo rating</span>
                <span className="text-4xl font-bold text-[#2a61ba]">{user.elo}</span>
              </div>
            )}
            {typeof user.cumulative_score === 'number' && (
              <div className="inline-flex flex-col items-center bg-white border border-gray-200 px-6 py-4 rounded-xl" title="Sprint problems correct + 2× target problems correct">
                <span className="text-xs text-gray-600 mb-1">Cumulative Score</span>
                <span className="text-4xl font-bold text-[#2a61ba]">
                  {user.cumulative_score}
                </span>
              </div>
            )}
          </div>
          {(showPersonalElo || classEloStatus === 'available') && (
            <p className="mt-3 max-w-xl text-xs leading-5 text-gray-600">
              Elo estimates skill based on problem difficulty and which problems you solve correctly.
            </p>
          )}
          {classEloStatus !== 'idle' && (
            <div className="mt-4 max-w-sm rounded-lg border border-gray-200 bg-gray-50 px-4 py-3 text-left" aria-live="polite">
              <h3 className="text-sm font-semibold text-gray-800">Anonymous class ELO average</h3>
              {classEloStatus === 'loading' && <p className="mt-1 text-sm text-gray-600">Loading class average…</p>}
              {classEloStatus === 'available' && <p className="mt-1 text-2xl font-bold text-[#2a61ba]">{classElo}</p>}
              {classEloStatus === 'unavailable' && (
                <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-sm">
                  <p className="text-gray-600">Not available. Your teacher may have hidden it, or the class needs more learners for a private aggregate.</p>
                  <button type="button" onClick={loadClassElo} className="font-semibold text-[#2a61ba] underline">Check again</button>
                </div>
              )}
              {classEloStatus === 'error' && (
                <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-sm">
                  <p className="text-red-800" role="alert">{classEloError}</p>
                  <button type="button" onClick={loadClassElo} className="font-semibold text-[#2a61ba] underline">Retry</button>
                </div>
              )}
            </div>
          )}
        </section>


        {attemptDetails && (
          <AccessibleDialog ariaLabel="Test results" onClose={() => setAttemptDetails(null)} panelClassName="max-w-2xl p-6">
              <div className="flex justify-between items-center mb-4">
                <h3 className="text-lg font-semibold text-gray-800">Test Results</h3>
                <button type="button" aria-label="Close test results" onClick={() => setAttemptDetails(null)} className="text-gray-500 hover:text-gray-700 text-2xl leading-none">&times;</button>
              </div>
              <p className="text-sm text-gray-600 mb-4">
                Score: {attemptDetails.attempt.score}/{attemptDetails.attempt.total}
                {showPersonalElo && attemptDetails.attempt.elo_after != null && (
                  <span className="ml-2">Elo {attemptDetails.attempt.elo_before} → {attemptDetails.attempt.elo_after}</span>
                )}
              </p>
              {attemptDetails.showAnswers && attemptDetails.problems?.length > 0 ? (
                <div className="space-y-4">
                  {attemptDetails.problems.map((item, idx) => (
                    <div key={item.problem_id} className={`border rounded-lg p-4 ${item.correct ? 'border-green-200 bg-green-50/50' : 'border-red-200 bg-red-50/50'}`}>
                      <p className="text-xs text-gray-500 mb-1">Question {idx + 1}</p>
                      <div className="text-sm text-gray-800 mb-2"><ProblemStatement problem={item} token={token} /></div>
                      <p className="text-sm mt-2">
                        <span className="font-medium">Your answer:</span> {String(item.student_answer || '(blank)')}
                        {item.correct ? (
                          <span className="text-green-600 ml-2">✓ Correct</span>
                        ) : (
                          <>
                            <span className="text-red-600 ml-2">✗ Incorrect</span>
                            <span className="block mt-1 text-[#2a61ba]"><span className="font-medium">Correct answer:</span> {String(item.correct_answer ?? '')}</span>
                          </>
                        )}
                      </p>
                      <WorkedSolution text={item.solution} origin={item.solution_origin} note={item.solution_note} images={item.solution_images} token={token} />
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-sm text-gray-500">
                  {attemptDetails.showAnswers ? 'No problem details available.' : 'Posted solutions will appear here after everyone submits or the assignment closes.'}
                </p>
              )}
          </AccessibleDialog>
        )}
      </main>
    </>
  );
}


if (view === 'teacher-dashboard' && user) {
  return (
    <main className="min-h-screen bg-[#f1f6fd]">
      <DemoBanner />
      <PracticeHeader audience="Teacher workspace" demoMode={DEMO_MODE} onLogout={handleLogout} onSettings={openAccountSettings} />

      <div className="max-w-7xl mx-auto px-6 py-8">
        {dashboardLoadError && (
          <div role="alert" className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
            <span>{dashboardLoadError}</span>
            <button type="button" onClick={() => loadUserData({ preserveView: true })} className="font-semibold underline">Retry loading</button>
          </div>
        )}
        <FolioIntro title="A little practice. A lot of possibility." description="Build a thoughtful test, bring your team together, and see what clicks." count={tests.length} countLabel="tests in your collection">
          <button type="button" onClick={() => setView('create-test')} className="folio-primary">Create test</button>
          {!DEMO_MODE && <button type="button" onClick={() => setView('register-students')} className="folio-secondary">Manage students</button>}
          {!DEMO_MODE && <button type="button" onClick={() => setView('teacher-admin')} className="folio-secondary">Problem bank</button>}
          {DEMO_MODE && <button type="button" onClick={() => setView('prototype-insights')} className="folio-secondary">Class insights · aggregate only</button>}
        </FolioIntro>

        <div className="grid lg:grid-cols-2 gap-6">
          {/* Tests */}
          <div>
            <h2 className="text-lg font-semibold mb-4 text-gray-800">
              Your Tests
            </h2>

            {tests.length === 0 ? (
              <div className="bg-white rounded-xl shadow p-6 text-center text-gray-500">
                Your first practice starts here.
                <button type="button" onClick={() => setView('create-test')} className="mt-3 block mx-auto font-semibold text-[#2a61ba] underline">Create your first test</button>
              </div>
            ) : (
              <div className="space-y-3">
                {tests.map(test => (
                  <div key={test.id} className="bg-white rounded-xl shadow p-4">
                    <h3 className="font-medium text-gray-800 mb-1">
                      {test.name}
                    </h3>
                    {test.target_stage && <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-[#2a61ba]">Target · Stage {test.target_stage} of 4</p>}
                    <p className="text-sm text-gray-500 mb-3">
                      {(test.problem_ids || []).length} questions • {test.time_limit} min
                    </p>
                    {!DEMO_MODE && Number.isFinite(test.assigned_student_count) && (
                      <p className="mb-2 text-sm text-gray-600">Assigned to {test.assigned_student_count} {test.assigned_student_count === 1 ? 'student' : 'students'}</p>
                    )}
                    <AssignmentDeadline test={test} />
                    {!DEMO_MODE && <p className="mb-1 text-sm font-medium text-gray-700">{test.solutions_posted ? 'Solutions posted' : test.answers_released ? 'Correct answers posted' : 'Solutions not posted'}</p>}

                    {DEMO_MODE ? (
                      <div>
                        <span className="text-sm font-medium text-gray-700">
                          Class insights are available in the aggregate view.
                        </span>
                        <p className="mt-1 text-xs text-gray-600">These trends include the whole demo class; they are not specific to this test or student.</p>
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
                        <button
                          type="button"
                          onClick={async () => {
                            setSolutionUpdateError('');
                            if (await loadTestAnalytics(test.id)) setView('manage-test');
                          }}
                          className="min-h-10 text-sm text-[#2a61ba] font-medium hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#007bb8]"
                        >
                          Manage Test
                        </button>
                        <button
                          type="button"
                          onClick={() => { setDeleteTestError(''); setTestToDelete(test); }}
                          className="min-h-10 text-sm font-semibold text-red-700 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-600"
                        >
                          {test.target_sequence_id ? 'Delete Target assignment' : 'Delete test'}
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Student leaderboard */}
          {!DEMO_MODE && <div>
            <h2 className="text-lg font-semibold mb-4 text-gray-800">
              Student Leaderboard
            </h2>
            <div className="flex flex-wrap items-center gap-4 mb-3">
              <p className="text-sm text-gray-500">
                Click a name to view their profile. Only students you register can see your tests.
              </p>
              <div className="flex items-center gap-2 bg-white border border-gray-200 rounded-lg px-3 py-2">
                <label htmlFor={`rank-by-${view}`} className="text-sm text-gray-600">Rank by:</label>
                <select
                  id={`rank-by-${view}`}
                  value={leaderboardSortBy}
                  onChange={(e) => setLeaderboardSortBy(e.target.value)}
                  className="text-sm border border-gray-200 rounded px-2 py-1 bg-white"
                >
                  <option value="cumulative">Cumulative score</option>
                  <option value="elo">ELO</option>
                </select>
              </div>
            </div>
            <div className="bg-white rounded-xl shadow divide-y">
              {students.length === 0 ? (
                <div className="p-6 text-center text-gray-500 text-sm">
                  No students yet. <button type="button" onClick={() => setView('register-students')} className="text-[#2a61ba] font-medium hover:underline">Register students</button> to get started.
                </div>
              ) : (
                [...students]
                  .sort((a, b) => {
                    if (leaderboardSortBy === 'elo') {
                      return (b.elo ?? 0) - (a.elo ?? 0);
                    }
                    return (b.cumulative_score ?? 0) - (a.cumulative_score ?? 0);
                  })
                  .map((s, i) => (
                    <div key={s.id} className="p-4">
                      <div className="flex flex-wrap justify-between items-center gap-3 min-w-0">
                        <button
                          type="button"
                          onClick={() => { setSelectedStudentId(s.id); setView('student-profile'); }}
                          className="min-w-0 [overflow-wrap:anywhere] font-medium text-left hover:text-[#2a61ba] hover:underline"
                        >
                          {i + 1}. {s.username}
                        </button>
                        <div className="flex flex-wrap gap-4">
                          {typeof s.cumulative_score === 'number' && (
                            <span className="text-gray-600" title="Sprint problems correct + 2× target problems correct">
                              Cumulative: <span className="font-semibold text-[#2a61ba]">{s.cumulative_score}</span>
                            </span>
                          )}
                          <span className="text-[#2a61ba] font-semibold" title="Skill rating based on problem difficulty and correctness">
                            ELO: {s.elo}
                          </span>
                        </div>
                      </div>
                    </div>
                  ))
              )}
            </div>
          </div>}
        </div>
        <section className="mt-8 rounded-xl border border-gray-200 bg-white p-4 shadow-sm" aria-labelledby="elo-visibility-title">
          <h2 id="elo-visibility-title" className="text-sm font-semibold text-gray-900">Student Elo visibility</h2>
          <fieldset disabled={teacherSettingsLoading || Boolean(teacherSettingsError)} className="mt-2 space-y-2" aria-labelledby="elo-visibility-title">
            <div>
              <label className="flex min-h-8 items-center gap-3 text-sm text-gray-700">
                <input
                  type="checkbox"
                  checked={teacherSettings?.studentPersonalEloVisible === true}
                  aria-disabled={teacherSettingsSaving}
                  onChange={event => updateTeacherSettings({ studentPersonalEloVisible: event.target.checked })}
                  aria-describedby="personal-elo-visibility-help"
                />
                <span>Let students see their own Elo rating</span>
              </label>
              <p id="personal-elo-visibility-help" className="ml-7 text-xs leading-5 text-gray-600">
                Students can see their rating and how it changes after each test.
              </p>
            </div>
            <div>
              <label className="flex min-h-8 items-center gap-3 text-sm text-gray-700">
                <input
                  type="checkbox"
                  checked={teacherSettings?.studentClassEloVisible === true}
                  aria-disabled={teacherSettingsSaving}
                  onChange={event => updateTeacherSettings({ studentClassEloVisible: event.target.checked })}
                  aria-describedby="class-elo-visibility-help"
                />
                <span>Show the anonymous class Elo average to students</span>
              </label>
              <p id="class-elo-visibility-help" className="ml-7 text-xs leading-5 text-gray-600">
                The class needs at least five active students to show the average.
              </p>
            </div>
          </fieldset>
          {teacherSettingsLoading && <p className="ml-7 mt-2 text-sm text-gray-600" role="status">Loading saved settings…</p>}
          {teacherSettingsSaving && <p className="ml-7 mt-2 text-sm text-gray-600" role="status">Saving setting…</p>}
          {teacherSettingsError && (
            <div className="ml-7 mt-2 flex flex-wrap items-center gap-3">
              <p className="text-sm text-red-800" role="alert">{teacherSettingsError}</p>
              <button type="button" onClick={loadTeacherSettings} disabled={teacherSettingsLoading} className="text-sm font-semibold text-[#2a61ba] underline disabled:opacity-50">Retry</button>
            </div>
          )}
        </section>

        {testToDelete && (() => {
          const relatedTargetCount = testToDelete.target_sequence_id
            ? tests.filter(item => item.target_sequence_id === testToDelete.target_sequence_id).length
            : 0;
          const deletesTarget = relatedTargetCount > 0;
          const subject = deletesTarget ? 'this entire Target assignment' : `“${testToDelete.name}”`;
          const associatedCount = deletesTarget ? `${relatedTargetCount} Target stages` : 'this test';
          return (
            <ConfirmationDialog
              title={`Delete ${deletesTarget ? 'Target assignment' : 'test'}?`}
              description={`This permanently deletes ${subject} (${associatedCount}), all student attempts and answers, saved sessions, and its analytics. Student and problem Elo ratings and their history will remain unchanged.`}
              confirmLabel={`Delete ${deletesTarget ? 'Target assignment' : 'test'}`}
              busyLabel="Deleting…"
              busy={deleteTestBusy}
              error={deleteTestError}
              cancelLabel={deletesTarget ? 'Keep this assignment' : 'Keep this test'}
              initialFocus="cancel"
              destructive
              onConfirm={confirmDeleteTest}
              onCancel={() => { if (!deleteTestBusy) { setTestToDelete(null); setDeleteTestError(''); } }}
            />
          );
        })()}

      </div>
    </main>
  );
}

if (DEMO_MODE && view === 'test-analytics' && user?.role === 'teacher') {
  return (
    <>
      <DemoBanner />
      <main className="min-h-screen bg-[#f1f6fd] px-4 py-8 sm:px-6">
        <section className="mx-auto max-w-xl rounded-xl border border-gray-200 bg-white p-6 shadow-sm" aria-labelledby="demo-analytics-title">
          <h1 id="demo-analytics-title" className="text-xl font-semibold text-gray-900">Per-test analytics are unavailable in this shared demo</h1>
          <p className="mt-3 text-sm leading-6 text-gray-700">The preview provides aggregate class insights only. Student-level results and editable test settings are disabled here.</p>
          <div className="mt-5 flex flex-wrap gap-3">
            <button type="button" onClick={() => setView('prototype-insights')} className="min-h-11 rounded-lg bg-[#2a61ba] px-4 py-2 text-sm font-semibold text-white hover:bg-[#20529f] focus-visible:outline">
              View aggregate class insights
            </button>
            <button type="button" onClick={() => setView('teacher-dashboard')} className="min-h-11 rounded-lg border border-gray-300 px-4 py-2 text-sm font-semibold text-gray-700 hover:bg-gray-50 focus-visible:outline">
              Back to dashboard
            </button>
          </div>
        </section>
      </main>
    </>
  );
}

if (view === 'manage-test' && user?.role === 'teacher' && selectedTestAnalytics) {
  const test = tests.find(t => t.id === selectedTestAnalytics.testId);
  const attempts = selectedTestAnalytics.attempts || [];
  const sessions = selectedTestAnalytics.sessions || [];
  const problemIds = test?.problem_ids || [];
  const solutionCount = test?.solution_count ?? 0;
  const answerOnly = solutionCount === 0 && !test?.solutions_posted;
  const postingField = answerOnly ? 'answers_released' : 'solutions_posted';
  const posted = test?.[postingField] === true;
  const visible = answerOnly ? test?.answers_visible : test?.solutions_visible;
  const reviewContent = answerOnly ? 'correct answers' : 'solutions';

  // Student accuracies (already have score/total per attempt)
  const studentAccuracies = attempts.map(a => ({
    id: a.id,
    username: a.username,
    score: a.score,
    total: a.total,
    accuracy: a.total > 0 ? Math.round((a.score / a.total) * 100) : 0
  }));

  // Most missed problems: count wrong answers per problem
  const missCount = {};
  for (const pid of problemIds) missCount[pid] = 0;
  for (const a of attempts) {
    const results = typeof a.results === 'string' ? JSON.parse(a.results) : (a.results || {});
    for (const pid of problemIds) {
      if (results[pid] === false) missCount[pid]++;
    }
  }


  return (
    <div className="min-h-screen bg-[#f1f6fd] flex justify-center">
      <div className="w-full max-w-4xl p-6">
        <DemoBanner />
        <div className="bg-white rounded-xl shadow p-6 mb-6 flex flex-wrap gap-3 justify-between items-center">
          <button
            type="button"
            onClick={() => setView('teacher-dashboard')}
            className="text-sm text-[#2a61ba] hover:underline"
          >
            ← Back to Dashboard
          </button>
          <div>
            <h1 ref={manageHeadingRef} tabIndex={-1} className="text-lg font-semibold text-gray-800">Manage Test</h1>
            {test && <p className="mt-1 text-sm text-gray-700">{test.name}{test.target_stage && ` · Target stage ${test.target_stage} of 4`}</p>}
          </div>
          <span />
        </div>

        <div className="space-y-6">
          <section className="rounded-xl bg-white p-6 shadow" aria-labelledby="test-solutions-heading">
            <h2 id="test-solutions-heading" className="text-base font-semibold text-gray-800">{answerOnly ? 'Correct answers' : 'Student solutions'}</h2>
            <p role="status" className="mt-2 text-sm font-semibold text-gray-900">
              {posted ? (visible ? 'Posted · Visible to students who submitted' : 'Posted · Scheduled') : 'Not posted'}
            </p>
            <p className="mt-2 text-sm text-gray-600">
              {answerOnly
                ? 'Worked solutions are unavailable for this test. Students can see posted correct answers after everyone submits or the assignment closes.'
                : `Worked solutions are available for ${solutionCount} of ${problemIds.length} problems in this test. Students can see posted solutions and correct answers in their results after everyone submits or the assignment closes.`}
            </p>
            {solutionUpdateError && <p role="alert" className="mt-3 text-sm text-red-800">{solutionUpdateError}</p>}
            <button
              type="button"
              onClick={() => updateStudentReview(test, postingField)}
              disabled={!test || solutionUpdateBusy}
              className={`mt-4 disabled:cursor-not-allowed disabled:opacity-60 ${posted ? 'folio-secondary' : 'folio-primary'}`}
            >
              {solutionUpdateBusy ? (posted ? 'Unposting…' : 'Posting…') : `${posted ? 'Unpost' : 'Post'} ${reviewContent}`}
            </button>
            {!answerOnly && test?.answers_released && (
              <div className="mt-5 border-t border-gray-200 pt-4">
                <p className="text-sm font-semibold text-gray-900" role="status">
                  {test.answers_visible ? 'Correct answers posted · Visible to students who submitted' : 'Correct answers posted · Scheduled'}
                </p>
                <p className="mt-2 text-sm text-gray-600">
                  Correct answers were posted separately for this test.
                  {test.solutions_posted && ' They will remain visible while solutions are posted.'}
                </p>
                <button
                  type="button"
                  onClick={() => updateStudentReview(test, 'answers_released')}
                  disabled={solutionUpdateBusy}
                  className="folio-secondary mt-3 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {solutionUpdateBusy ? 'Updating…' : 'Unpost correct answers'}
                </button>
              </div>
            )}
          </section>

          <div className="bg-white rounded-xl shadow p-6">
            <h2 className="text-base font-semibold text-gray-800 mb-2">In-progress and paused tests</h2>
            <p className="mb-4 text-sm text-gray-600">Students need your approval to reopen a test. Approve a paused or disconnected session below. The timer stays paused until the student refreshes their dashboard and chooses Resume Test.</p>
            {sessionResumeNotice && <p className="mb-4 rounded-lg border border-green-200 bg-green-50 p-3 text-sm text-green-900" role="status">{sessionResumeNotice}</p>}
            {sessions.length === 0 ? (
              <p className="text-sm text-gray-500">No unfinished student sessions for this test.</p>
            ) : (
              <div className="space-y-3">
                {sessions.map(session => (
                  <div key={session.student_id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-gray-200 p-3">
                    <div>
                      <p className="font-medium text-gray-800">{session.username}</p>
                      <p className="text-sm text-gray-600">{session.session_state === 'closed' ? 'Assignment closed' : session.session_state === 'active' ? 'Active now' : session.session_state === 'paused' ? 'Paused' : 'Connection lost'} · {formatRemainingTime(session.remaining_ms)} remaining</p>
                    </div>
                    <button
                      type="button"
                      disabled={!session.can_resume || resumingSessionStudentId !== null}
                      onClick={async () => {
                        setResumingSessionStudentId(session.student_id);
                        setSessionResumeNotice('');
                        try {
                          const { data } = await api.post(`/api/tests/${test.id}/sessions/${session.student_id}/resume`);
                          await loadTestAnalytics(test.id);
                          setSessionResumeNotice(`${session.username} may resume with ${formatRemainingTime(data.remainingMs)} remaining. Ask them to refresh their dashboard and choose Resume Test. The timer is paused until then.`);
                        } catch (error) {
                          setSessionResumeNotice(error.response?.data?.error || 'Could not resume this test. Reopen Manage Test and try again.');
                        } finally {
                          setResumingSessionStudentId(null);
                        }
                      }}
                      className="rounded-lg bg-[#2a61ba] px-4 py-2 text-sm font-semibold text-white hover:bg-[#20529f] disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {resumingSessionStudentId === session.student_id ? 'Approving…' : session.remaining_ms <= 0 ? 'No time left' : session.resume_approved ? 'Approved' : session.can_resume ? 'Approve resume' : 'In progress'}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="bg-white rounded-xl shadow p-6">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-base font-semibold text-gray-800">Student Accuracies</h2>
              {test && <button type="button" className="min-h-10 rounded-lg border px-3 text-sm font-semibold text-[#2a61ba]" onClick={() => downloadPracticeFile(`/api/tests/${test.id}/scores.csv`, `practice-scores-${test.id}.csv`, 'Could not download practice scores. Try again.')}>Download practice scores (CSV)</button>}
            </div>
            {scoreExportError && <p className="mb-3 text-sm text-red-800" role="alert">{scoreExportError}</p>}
            {studentAccuracies.length === 0 ? (
              <p className="text-gray-500 text-sm">No attempts yet</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-gray-600 border-b">
                      <th className="pb-2 pr-4">Student</th>
                      <th className="pb-2 pr-4">Score</th>
                      <th className="pb-2 pr-4">Accuracy</th>
                      <th className="pb-2">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {studentAccuracies.map((s, i) => (
                      <tr key={i} className="border-b last:border-0">
                        <td className="py-2 pr-4 font-medium">{s.username}</td>
                        <td className="py-2 pr-4">{s.score}/{s.total}</td>
                        <td className="py-2 pr-4">{s.accuracy}%</td>
                        <td className="py-2">
                          <button
                            onClick={async () => {
                              try {
                                const { data } = await api.get(`/api/attempts/${s.id}/details`);
                                setAttemptDetails(data);
                              } catch {
                                alert('Error loading submission');
                              }
                            }}
                            className="text-sm text-[#2a61ba] font-medium hover:underline"
                          >
                            View submission
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {attemptDetails && (
            <AccessibleDialog ariaLabel="Student test submission" onClose={() => setAttemptDetails(null)} panelClassName="max-w-2xl p-6">
                <div className="flex justify-between items-center mb-4">
                  <h3 className="text-lg font-semibold text-gray-800">
                    Submission — {studentAccuracies.find(s => s.id === attemptDetails.attempt?.id)?.username || 'Student'}
                  </h3>
                  <button type="button" aria-label="Close student test submission" onClick={() => setAttemptDetails(null)} className="text-gray-500 hover:text-gray-700 text-2xl leading-none">&times;</button>
                </div>
                <p className="text-sm text-gray-600 mb-4">
                  Score: {attemptDetails.attempt?.score}/{attemptDetails.attempt?.total}
                  {attemptDetails.attempt?.elo_after != null && (
                    <span className="ml-2">ELO: {attemptDetails.attempt.elo_before} → {attemptDetails.attempt.elo_after}</span>
                  )}
                </p>
                {attemptDetails.showAnswers && attemptDetails.problems?.length > 0 ? (
                  <div className="space-y-4">
                    {attemptDetails.problems.map((item, idx) => (
                      <div key={item.problem_id} className={`border rounded-lg p-4 ${item.correct ? 'border-green-200 bg-green-50/50' : 'border-red-200 bg-red-50/50'}`}>
                        <p className="text-xs text-gray-500 mb-1">Question {idx + 1}</p>
                        <div className="text-sm text-gray-800 mb-2"><ProblemStatement problem={item} token={token} /></div>
                        <p className="text-sm mt-2">
                          <span className="font-medium">Answer:</span> {String(item.student_answer || '(blank)')}
                          {item.correct ? (
                            <span className="text-green-600 ml-2">✓ Correct</span>
                          ) : (
                            <>
                              <span className="text-red-600 ml-2">✗ Incorrect</span>
                              <span className="block mt-1 text-[#2a61ba]"><span className="font-medium">Correct:</span> {String(item.correct_answer ?? '')}</span>
                            </>
                          )}
                        </p>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-sm text-gray-500">
                    {attemptDetails.showAnswers ? 'No problem details available.' : 'Per-question details appear when everyone submits or the assignment closes.'}
                  </p>
                )}
            </AccessibleDialog>
          )}


        </div>
      </div>
    </div>
  );
}

if (view === 'prototype-insights' && DEMO_MODE && user?.role === 'teacher') {
  return (
    <>
      <DemoBanner />
      <DeferredScreen onBack={() => setView('teacher-dashboard')}>
        <PrototypeInsights api={api} onBack={() => setView('teacher-dashboard')} />
      </DeferredScreen>
    </>
  );
}

if (view === 'register-students' && user) {
  return (
    <div className="min-h-screen bg-[#f1f6fd] flex justify-center">
      <div className="w-full max-w-2xl p-6">
        <DemoBanner />
        <div className="bg-white rounded-xl shadow p-6 mb-6 flex flex-wrap gap-3 justify-between items-center">
          <button
            onClick={() => setView('teacher-dashboard')}
            className="text-sm text-[#2a61ba] hover:underline"
          >
            ← Back to Dashboard
          </button>
          <h1 className="text-lg font-semibold text-gray-800">
            Register Students
          </h1>
          <span />
        </div>

        <div className="bg-white rounded-xl shadow p-6 mb-6">
          <h2 className="text-base font-semibold text-gray-800 mb-4">Add a student</h2>
          <form onSubmit={registerStudent} className="space-y-3">
            <div className="flex flex-wrap gap-3 items-end">
              <div className="flex-1 min-w-36">
                <label htmlFor="new-student-username" className="mb-1 block text-sm font-medium text-gray-700">Username</label>
                <input
                  id="new-student-username"
                  type="text"
                  placeholder="Username"
                  autoComplete="off"
                  maxLength={50}
                  required
                  value={newStudent.username}
                  onChange={(event) => setNewStudent({ ...newStudent, username: event.target.value })}
                  className="w-full border rounded-lg px-4 py-2"
                />
              </div>
              <div className="flex-1 min-w-36">
                <label htmlFor="new-student-password" className="mb-1 block text-sm font-medium text-gray-700">Password</label>
                <input
                  id="new-student-password"
                  type="password"
                  placeholder="Password"
                  autoComplete="new-password"
                  minLength={12}
                  aria-describedby="new-student-password-help"
                  required
                  value={newStudent.password}
                  onChange={(event) => setNewStudent({ ...newStudent, password: event.target.value })}
                  className="w-full border rounded-lg px-4 py-2"
                />
              </div>
              <button type="submit" disabled={studentRegistrationBusy} className="bg-[#2a61ba] hover:bg-[#20529f] text-white px-5 py-2 rounded-lg font-medium disabled:opacity-60">
                {studentRegistrationBusy ? 'Adding student…' : 'Add student'}
              </button>
            </div>
            <p id="new-student-password-help" className="text-xs leading-5 text-gray-600">Use at least 12 characters. Passwords are limited to 72 UTF-8 bytes.</p>
            {studentRegistrationNotice && <p role={studentRegistrationNotice.error ? 'alert' : 'status'} className={studentRegistrationNotice.error ? 'text-sm text-red-800' : 'text-sm text-green-800'}>{studentRegistrationNotice.message}</p>}
          </form>
        </div>

        <div className="bg-white rounded-xl shadow">
          <h2 className="text-base font-semibold text-gray-800 p-4 pb-2">My students</h2>
          <div className="flex flex-wrap items-center gap-4 px-4 pb-4">
            <p className="text-sm text-gray-500">
              Only these students can see and take your tests.
            </p>
            <div className="flex items-center gap-2 border border-gray-200 rounded-lg px-3 py-2">
              <label htmlFor={`rank-by-${view}`} className="text-sm text-gray-600">Rank by:</label>
              <select
                id={`rank-by-${view}`}
                value={leaderboardSortBy}
                onChange={(e) => setLeaderboardSortBy(e.target.value)}
                className="text-sm border border-gray-200 rounded px-2 py-1 bg-white"
              >
                <option value="cumulative">Cumulative score</option>
                <option value="elo">ELO</option>
              </select>
            </div>
          </div>
          <div className="divide-y">
            {students.length === 0 ? (
              <div className="p-6 text-center text-gray-500 text-sm">
                No students yet. Add one above.
              </div>
            ) : (
              [...students]
                .sort((a, b) => {
                  if (leaderboardSortBy === 'elo') {
                    return (b.elo ?? 0) - (a.elo ?? 0);
                  }
                  return (b.cumulative_score ?? 0) - (a.cumulative_score ?? 0);
                })
                .map((s, i) => (
                  <div key={s.id} className="p-4">
                    <div className="flex flex-wrap justify-between items-center gap-3 min-w-0">
                      <button
                        type="button"
                        onClick={() => { setSelectedStudentId(s.id); setView('student-profile'); }}
                        className="min-w-0 [overflow-wrap:anywhere] font-medium text-left hover:text-[#2a61ba] hover:underline"
                      >
                        {i + 1}. {s.username}
                      </button>
                      <div className="flex flex-wrap gap-4">
                        {typeof s.cumulative_score === 'number' && (
                          <span className="text-gray-600" title="Sprint problems correct + 2× target problems correct">
                            Cumulative: <span className="font-semibold text-[#2a61ba]">{s.cumulative_score}</span>
                          </span>
                        )}
                        <span className="text-[#2a61ba] font-semibold" title="Skill rating based on problem difficulty and correctness">
                          ELO: {s.elo}
                        </span>
                      </div>
                    </div>
                  </div>
                ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

if (view === 'student-profile' && user) {
  if (!selectedStudent) {
    return (
      <div className="min-h-screen bg-[#f1f6fd]">
        <DemoBanner />
        <div className="flex min-h-[60vh] items-center justify-center">
          <p className="text-gray-500">Loading student profile...</p>
        </div>
      </div>
    );
  }
  return (
    <div className="min-h-screen bg-[#f1f6fd] flex justify-center">
      <div className="w-full max-w-4xl p-6">
        <DemoBanner />
        <div className="bg-white rounded-xl shadow p-6 mb-6 flex flex-wrap gap-3 justify-between items-center">
          <button
            onClick={() => { setView('teacher-dashboard'); setSelectedStudentId(null); setSelectedStudent(null); }}
            className="text-sm text-[#2a61ba] hover:underline"
          >
            ← Back to Dashboard
          </button>
          <h1 className="text-lg font-semibold text-gray-800">
            Student Profile: {selectedStudent.username}
          </h1>
          <span />
        </div>

        <div className="bg-white rounded-xl shadow p-6 mb-6">
          <h2 className="text-base font-semibold text-gray-800 mb-4">Ratings</h2>
          <div className="flex flex-wrap gap-4">
            <div className="inline-flex flex-col items-center bg-[#e6effb] px-6 py-4 rounded-xl" title="Skill rating based on problem difficulty and correctness; increases when solving harder problems correctly, decreases when missing easier ones">
              <span className="text-xs text-gray-600 mb-1">Overall ELO</span>
              <span className="text-2xl font-bold text-[#2a61ba]">{selectedStudent.elo}</span>
            </div>
            <div className="inline-flex flex-col items-center bg-white border border-gray-200 px-6 py-4 rounded-xl" title="Sprint problems correct + 2× target problems correct">
              <span className="text-xs text-gray-600 mb-1">Practice points</span>
              <span className="text-2xl font-bold text-[#2a61ba]">{selectedStudent.cumulative_score ?? 0}</span>
            </div>
          </div>
        </div>

        <div className="bg-white rounded-xl shadow p-6">
          <h2 className="text-base font-semibold text-gray-800 mb-4">Recent Problem History</h2>
          {!selectedStudent.problem_history?.length ? (
            <p className="text-gray-500 text-sm">No problems attempted yet.</p>
          ) : (
            <div className="space-y-4 max-h-[500px] overflow-y-auto">
              {selectedStudent.problem_history.map((item, idx) => (
                <div key={`${item.problem_id}-${item.completed_at}-${idx}`} className="border border-gray-200 rounded-lg p-4">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex-1 min-w-0">
                      <p className="text-xs text-gray-500 mb-1">{item.test_name} • {new Date(item.completed_at).toLocaleDateString()}</p>
                      <div className="text-sm text-gray-800"><ProblemStatement problem={item} token={token} /></div>
                      {!item.correct && item.student_answer != null && (
                        <p className="text-sm mt-2 text-red-600">
                          Your answer: <span className="font-medium">{String(item.student_answer)}</span>
                        </p>
                      )}
                    </div>
                    <span className={`flex-shrink-0 px-2 py-1 rounded text-xs font-medium ${item.correct ? 'bg-green-100 text-green-800' : 'bg-red-100 text-red-800'}`}>
                      {item.correct ? 'Correct' : 'Incorrect'}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {!DEMO_MODE && <ManagedPasswordReset key={selectedStudent.id} api={api} account={selectedStudent} />}

        {!DEMO_MODE && <section className="mt-6 rounded-xl border border-red-200 bg-white p-6" aria-labelledby="remove-student-heading">
          <h2 id="remove-student-heading" className="text-base font-semibold text-gray-900">Remove student</h2>
          <p className="mt-2 text-sm leading-6 text-gray-600">Remove {selectedStudent.username} from your active roster. Their completed work and ratings will stay in the records.</p>
          <button type="button" onClick={() => { setStudentRemovalError(''); setStudentRemovalOpen(true); }} className="mt-4 rounded-lg border border-red-300 px-4 py-2 text-sm font-semibold text-red-700 hover:bg-red-50">Remove this student</button>
        </section>}
      </div>
      {studentRemovalOpen && <ConfirmationDialog title={`Remove ${selectedStudent.username}?`} description="They will no longer be able to sign in or appear in your active roster. Their completed tests and rating history will be preserved." confirmLabel="Remove student" busyLabel="Removing…" busy={studentRemovalBusy} error={studentRemovalError} onConfirm={removeSelectedStudent} onCancel={() => !studentRemovalBusy && setStudentRemovalOpen(false)} />}
    </div>
  );
}

if (view === 'account-settings' && user) {
  const mustChangePassword = user.must_change_password === true;
  return (
    <main className="min-h-screen bg-[#f1f6fd] px-4 py-8 sm:px-6">
      <div className="mx-auto max-w-2xl">
        <DemoBanner />
        <section className="rounded-2xl bg-white p-6 shadow sm:p-8">
          {mustChangePassword ? <button type="button" onClick={handleLogout} className="mb-5 text-sm font-medium text-[#2a61ba] hover:underline">Sign out</button>
            : <button type="button" onClick={() => { setView(accountReturnView); setAccountNotice(''); }} className="mb-5 text-sm font-medium text-[#2a61ba] hover:underline">← Back</button>}
          <p className="text-sm font-semibold uppercase tracking-wide text-[#2a61ba]">Account</p>
          <h1 className="mt-1 text-2xl font-bold text-gray-900">{mustChangePassword ? 'Choose a new password' : 'Account settings'}</h1>
          <p className="mt-2 text-sm leading-6 text-gray-600">Signed in as <strong>{user.username}</strong>. {mustChangePassword ? 'Replace your temporary password to continue.' : 'Verify your current password to change your username or password.'}</p>
          {accountNotice && <p role="status" className="mt-5 rounded-lg border border-green-200 bg-green-50 p-3 text-sm text-green-900">{accountNotice}</p>}
          <form onSubmit={saveAccountSettings} className="mt-6 space-y-5">
            {!mustChangePassword && <div>
              <label htmlFor="account-username" className="mb-1.5 block text-sm font-medium text-gray-700">New username <span className="font-normal text-gray-500">(optional)</span></label>
              <input id="account-username" autoComplete="username" minLength={3} maxLength={50} value={accountForm.username} onChange={event => setAccountForm({ ...accountForm, username: event.target.value })} className="w-full rounded-lg border border-gray-300 px-3 py-2.5" placeholder={user.username} />
            </div>}
            <div>
              <label htmlFor="account-current-password" className="mb-1.5 block text-sm font-medium text-gray-700">{mustChangePassword ? 'Temporary password' : 'Current password'}</label>
              <input id="account-current-password" type="password" autoComplete="current-password" required value={accountForm.currentPassword} onChange={event => setAccountForm({ ...accountForm, currentPassword: event.target.value })} className="w-full rounded-lg border border-gray-300 px-3 py-2.5" />
            </div>
            <div className="grid gap-5 sm:grid-cols-2">
              <div>
                <label htmlFor="account-new-password" className="mb-1.5 block text-sm font-medium text-gray-700">New password {!mustChangePassword && <span className="font-normal text-gray-500">(optional)</span>}</label>
                <input id="account-new-password" type="password" autoComplete="new-password" required={mustChangePassword} minLength={12} value={accountForm.newPassword} onChange={event => setAccountForm({ ...accountForm, newPassword: event.target.value })} className="w-full rounded-lg border border-gray-300 px-3 py-2.5" />
                <p className="mt-1 text-xs text-gray-500">Use at least 12 characters.</p>
              </div>
              <div>
                <label htmlFor="account-confirm-password" className="mb-1.5 block text-sm font-medium text-gray-700">Confirm new password</label>
                <input id="account-confirm-password" type="password" autoComplete="new-password" value={accountForm.confirmPassword} onChange={event => setAccountForm({ ...accountForm, confirmPassword: event.target.value })} className="w-full rounded-lg border border-gray-300 px-3 py-2.5" />
              </div>
            </div>
            {accountError && <p role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">{accountError}</p>}
            <button type="submit" disabled={accountBusy || !accountForm.currentPassword || (!accountForm.username.trim() && !accountForm.newPassword)} className="w-full rounded-lg bg-[#2a61ba] px-4 py-3 font-semibold text-white hover:bg-[#20529f] disabled:cursor-not-allowed disabled:opacity-50">{accountBusy ? 'Saving…' : mustChangePassword ? 'Set password' : 'Save account settings'}</button>
          </form>
          <PublicAppLinks options={authOptions} />
        </section>
      </div>
    </main>
  );
}

if (view === 'review-assignment' && user?.role === 'teacher' && reviewedAssignment) {
  const { payload, studentCount } = reviewedAssignment;
  return <AssignmentConfirmation
    key="review"
    name={payload.name}
    studentCount={studentCount}
    problemIds={payload.problemIds}
    problems={problems}
    target={payload.testType === 'target'}
    dueDate={payload.dueDate}
    timeZone={payload.dueTimeZone}
    timeLimit={payload.timeLimit}
    showRoster={!DEMO_MODE}
    busy={assigningTest}
    error={createTestError}
    onBack={() => setView('create-test')}
    onConfirm={createTest}
  />;
}

if (view === 'assignment-confirmed' && user?.role === 'teacher' && createdAssignment) {
  return <AssignmentConfirmation
    key="confirmed"
    {...createdAssignment}
    problems={problems}
    showRoster={!DEMO_MODE}
    confirmed
    onConfirm={() => {
      setCreatedAssignment(null);
      setView('teacher-dashboard');
    }}
  />;
}

if (view === 'create-test' && user) {
  const needsImageDescription = problem => Boolean(problem.image_url && !problem.image_alt?.trim());
  const requiredCount = newTest.testType === 'target' ? 8 : newTest.contestFormat ? 30 : null;
  const selectedCount = testSelectionMode === 'random' ? Number(randomCriteria.count) : newTest.problemIds.length;
  const changeTestType = (type) => {
    setNewTest(current => ({ ...current, testType: type, ...(current.contestFormat && { timeLimit: type === 'target' ? 6 : 40 }) }));
    if (type === 'target') setRandomCriteria(current => ({ ...current, count: '8' }));
    else setRandomCriteria(current => ({ ...current, count: newTest.contestFormat ? '30' : current.count === '8' ? '10' : current.count }));
  };
  const randomCandidates = testSelectionMode === 'random' ? problems.filter(problem => {
    const metadata = getCatalogMetadata(problem, DEMO_MODE);
    const elo = Number(problem.elo);
    return !needsImageDescription(problem)
      && (!randomCriteria.year || metadata.year === String(randomCriteria.year))
      && (!randomCriteria.level || metadata.level === randomCriteria.level)
      && (!randomCriteria.round || metadata.round === randomCriteria.round)
      && (randomCriteria.minElo === '' || elo >= Number(randomCriteria.minElo))
      && (randomCriteria.maxElo === '' || elo <= Number(randomCriteria.maxElo));
  }) : [];
  const randomEligibleCount = randomCandidates.length;
  const randomEloRangeValid = [randomCriteria.minElo, randomCriteria.maxElo].every(value => value === '' || (/^\d+$/.test(value) && Number(value) >= 0 && Number(value) <= 3000))
    && (randomCriteria.minElo === '' || randomCriteria.maxElo === '' || Number(randomCriteria.minElo) <= Number(randomCriteria.maxElo));
  const randomSelectionValid = /^\d+$/.test(randomCriteria.count)
    && Number(randomCriteria.count) >= 1
    && Number(randomCriteria.count) <= 200
    && (newTest.testType !== 'target' || Number(randomCriteria.count) === 8)
    && randomEloRangeValid
    && randomEligibleCount >= Number(randomCriteria.count);
  const visibleProblemIds = new Set(visibleCatalogProblems.map(problem => problem.id));
  const selectedIds = new Set(newTest.problemIds);
  const hiddenSelectedProblemCount = newTest.problemIds.filter(id => !visibleProblemIds.has(id)).length;
  const selectionLimit = requiredCount ?? 200;
  const catalogReady = teacherCatalogStatus === 'ready';
  const canReview = catalogReady && selectedCount > 0
    && (requiredCount === null || selectedCount === requiredCount)
    && (DEMO_MODE || (students.length > 0 && newTest.selectedStudentIds?.length !== 0))
    && (testSelectionMode !== 'random' || randomSelectionValid)
    && newTest.name.trim() && newTest.dueDate
    && Number.isInteger(Number(newTest.timeLimit)) && Number(newTest.timeLimit) >= 1 && Number(newTest.timeLimit) <= 240;
  return (
    <div className="min-h-screen bg-[#f1f6fd] flex justify-center">
      <div className="w-full max-w-4xl p-6">
        <DemoBanner />
        <div className="bg-white rounded-xl shadow p-6 mb-6 flex flex-wrap gap-3 justify-between items-center">
          <button
            onClick={() => setView('teacher-dashboard')}
            className="text-sm text-[#2a61ba] hover:underline"
          >
            ← Back to dashboard
          </button>
          <h1 className="text-lg font-semibold text-gray-800">
            Create New Test
          </h1>
          <span />
        </div>

        <form onSubmit={event => {
          event.preventDefault();
          if (canReview) reviewAssignment(randomCandidates);
        }} className="bg-white rounded-xl shadow p-5 sm:p-8 space-y-6">
          <div>
            <label htmlFor="new-test-name" className="mb-2 block text-sm font-medium text-gray-700">Test name</label>
            <input
              id="new-test-name"
              maxLength={200}
              required
              className="w-full border rounded-lg px-4 py-3"
              placeholder="For example, October practice"
              value={newTest.name}
              onChange={(e) => { setNewTest({ ...newTest, name: e.target.value }); setCreateTestError(''); }}
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label htmlFor="new-test-due-date" className="mb-2 block text-sm font-medium text-gray-700">Due date</label>
              <input
                id="new-test-due-date"
                type="date"
                required
                className="w-full border rounded-lg px-4 py-3"
                value={newTest.dueDate}
                aria-describedby="new-test-due-date-help"
                onChange={(e) => { setNewTest({ ...newTest, dueDate: e.target.value }); setCreateTestError(''); }}
              />
              <p id="new-test-due-date-help" className="mt-1.5 text-xs text-gray-600">The assignment closes at the end of this day in {teacherTimeZone.replaceAll('_', ' ')}.</p>
            </div>
            <div>
              <label htmlFor="new-test-time-limit" className="mb-2 block text-sm font-medium text-gray-700">Time limit (minutes)</label>
            <input
              id="new-test-time-limit"
              type="number"
              min={1}
              max={240}
              step={1}
              required
              readOnly={newTest.contestFormat}
              className="w-full border rounded-lg px-4 py-3"
              value={newTest.timeLimit}
              onChange={(e) => setNewTest({ ...newTest, timeLimit: e.target.value === '' ? '' : Number(e.target.value) })}
            />
            </div>
          </div>

          <fieldset>
            <legend className="mb-2 text-sm font-medium text-gray-700">Test type</legend>
            <div className="flex flex-col gap-3 sm:flex-row sm:gap-6">
              <label className="flex flex-1 items-start gap-3 rounded-lg border border-gray-200 p-4 cursor-pointer">
                <input
                  type="radio"
                  name="testType"
                  checked={newTest.testType === 'sprint'}
                  onChange={() => changeTestType('sprint')}
                  className="mt-1"
                />
                <div>
                  <span className="font-medium text-gray-800">Sprint</span>
                  <p className="text-sm text-gray-500 mt-0.5">Choose any number of problems. Each correct answer is worth 1 point.</p>
                </div>
              </label>
              <label className="flex flex-1 items-start gap-3 rounded-lg border border-gray-200 p-4 cursor-pointer">
                <input
                  type="radio"
                  name="testType"
                  checked={newTest.testType === 'target'}
                  onChange={() => changeTestType('target')}
                  className="mt-1"
                />
                <div>
                  <span className="font-medium text-gray-800">Target</span>
                  <p className="text-sm text-gray-600 mt-0.5">Four pairs of problems. Students unlock each pair after submitting the previous pair. Each correct answer earns 2 practice points.</p>
                </div>
              </label>
            </div>
          </fieldset>

          <label className="flex items-start gap-3 rounded-lg border border-gray-200 p-4 text-sm text-gray-800">
            <input
              type="checkbox"
              checked={newTest.contestFormat}
              className="mt-1"
              onChange={event => {
                const contestFormat = event.target.checked;
                setNewTest(current => ({ ...current, contestFormat, ...(contestFormat && { timeLimit: current.testType === 'target' ? 6 : 40 }) }));
                if (contestFormat) setRandomCriteria(current => ({ ...current, count: newTest.testType === 'target' ? '8' : '30' }));
              }}
            />
            <span>
              <span className="block font-medium">Use competition timing and question counts</span>
              <span className="mt-1 block text-gray-600">Sprint uses 30 questions in 40 minutes. Target uses four pairs with 6 minutes per pair.</span>
            </span>
          </label>

          {!DEMO_MODE && (
            <fieldset className="rounded-lg border border-gray-200 p-4" aria-describedby="assignment-roster-help">
              <legend className="px-1 text-sm font-medium text-gray-700">Assign to</legend>
              <p id="assignment-roster-help" className="mb-2 text-sm text-gray-600">Only the students selected at creation can take this assignment.</p>
              {students.length === 0 ? (
                <button type="button" className="text-sm font-semibold text-[#2a61ba] underline" onClick={() => setView('register-students')}>Add students before assigning this test</button>
              ) : (
                <>
                  <label className="flex min-h-8 items-center gap-2 text-sm">
                    <input type="radio" name="assignmentRoster" checked={newTest.selectedStudentIds === null} onChange={() => setNewTest(current => ({ ...current, selectedStudentIds: null }))} />
                    All active students ({students.length})
                  </label>
                  <label className="flex min-h-8 items-center gap-2 text-sm">
                    <input type="radio" name="assignmentRoster" checked={newTest.selectedStudentIds !== null} onChange={() => setNewTest(current => ({ ...current, selectedStudentIds: [] }))} />
                    Select students
                  </label>
                  {newTest.selectedStudentIds && (
                    <div className="mt-2 max-h-48 overflow-y-auto rounded border border-gray-200 p-2">
                      {[...students].sort((a, b) =>
                        a.username.localeCompare(b.username, 'en', { sensitivity: 'base', numeric: true })
                      ).map(student => (
                        <label key={student.id} className="flex min-h-8 items-center gap-2 break-all text-sm">
                          <input
                            type="checkbox"
                            checked={newTest.selectedStudentIds.includes(student.id)}
                            onChange={event => setNewTest(current => ({
                              ...current,
                              selectedStudentIds: event.target.checked
                                ? [...current.selectedStudentIds, student.id]
                                : current.selectedStudentIds.filter(id => id !== student.id)
                            }))}
                          />
                          {student.username}
                        </label>
                      ))}
                    </div>
                  )}
                </>
              )}
            </fieldset>
          )}

          <fieldset>
            <legend className="mb-2 text-sm font-medium text-gray-700">Problem selection</legend>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className={`flex cursor-pointer items-start gap-3 rounded-lg border p-4 ${testSelectionMode === 'manual' ? 'border-[#2a61ba] bg-blue-50' : 'border-gray-200'}`}>
                <input type="radio" name="problemSelectionMode" checked={testSelectionMode === 'manual'} onChange={() => setTestSelectionMode('manual')} className="mt-1" />
                <span><span className="block font-medium text-gray-800">Choose problems</span><span className="mt-1 block text-sm text-gray-500">Select each problem from the catalog.</span></span>
              </label>
              <label className={`flex cursor-pointer items-start gap-3 rounded-lg border p-4 ${testSelectionMode === 'random' ? 'border-[#2a61ba] bg-blue-50' : 'border-gray-200'}`}>
                <input type="radio" name="problemSelectionMode" checked={testSelectionMode === 'random'} onChange={() => setTestSelectionMode('random')} className="mt-1" />
                <span><span className="block font-medium text-gray-800">Choose randomly</span><span className="mt-1 block text-sm text-gray-500">Let the system select from matching catalog problems.</span></span>
              </label>
            </div>
          </fieldset>

          {!catalogReady && <CatalogLoadStatus status={teacherCatalogStatus} onRetry={() => setTeacherCatalogStatus('idle')} />}

          {catalogReady && testSelectionMode === 'random' && <section className="rounded-xl border border-gray-200 bg-gray-50 p-4 sm:p-5" aria-labelledby="random-criteria-heading">
            <h2 id="random-criteria-heading" className="font-semibold text-gray-900">Random problem filters</h2>
            <p className="mt-1 text-sm text-gray-600">Use the filters to narrow the draw. You’ll review the selected problems before assigning the test.</p>
            <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              <div>
                <label htmlFor="random-count" className="mb-1 block text-sm font-medium text-gray-700">Number of problems</label>
                <input id="random-count" type="number" min={requiredCount ?? 1} max={requiredCount ?? 200} step="1" value={randomCriteria.count} readOnly={requiredCount !== null} onChange={event => setRandomCriteria({ ...randomCriteria, count: event.target.value })} className="w-full rounded-lg border border-gray-300 bg-white px-3 py-2.5 read-only:bg-gray-100" />
                {newTest.testType === 'target' && <p className="mt-1 text-xs text-gray-500">One Target assignment creates four ordered stages of 2 problems each.</p>}
              </div>
              <div>
                <label htmlFor="random-min-elo" className="mb-1 block text-sm font-medium text-gray-700">Minimum Elo</label>
                <input id="random-min-elo" type="number" min="0" max="3000" step="1" value={randomCriteria.minElo} onChange={event => setRandomCriteria({ ...randomCriteria, minElo: event.target.value })} className="w-full rounded-lg border border-gray-300 bg-white px-3 py-2.5" placeholder="Any" />
              </div>
              <div>
                <label htmlFor="random-max-elo" className="mb-1 block text-sm font-medium text-gray-700">Maximum Elo</label>
                <input id="random-max-elo" type="number" min="0" max="3000" step="1" value={randomCriteria.maxElo} onChange={event => setRandomCriteria({ ...randomCriteria, maxElo: event.target.value })} className="w-full rounded-lg border border-gray-300 bg-white px-3 py-2.5" placeholder="Any" />
              </div>
              <div>
                <label htmlFor="random-year" className="mb-1 block text-sm font-medium text-gray-700">Year</label>
                <select id="random-year" value={randomCriteria.year} onChange={event => setRandomCriteria({ ...randomCriteria, year: event.target.value })} className="w-full rounded-lg border border-gray-300 bg-white px-3 py-2.5"><option value="">Any year</option>{catalogOptions.years.map(year => <option key={year} value={year}>{year}</option>)}</select>
              </div>
              <div>
                <label htmlFor="random-level" className="mb-1 block text-sm font-medium text-gray-700">Level</label>
                <select id="random-level" value={randomCriteria.level} onChange={event => setRandomCriteria({ ...randomCriteria, level: event.target.value })} className="w-full rounded-lg border border-gray-300 bg-white px-3 py-2.5"><option value="">Any level</option>{catalogOptions.levels.map(level => <option key={level} value={level}>{level}</option>)}</select>
              </div>
              <div>
                <label htmlFor="random-round" className="mb-1 block text-sm font-medium text-gray-700">Round</label>
                <select id="random-round" value={randomCriteria.round} onChange={event => setRandomCriteria({ ...randomCriteria, round: event.target.value })} className="w-full rounded-lg border border-gray-300 bg-white px-3 py-2.5"><option value="">Any round</option>{catalogOptions.rounds.map(round => <option key={round} value={round}>{round}</option>)}</select>
              </div>
            </div>
            <p className="mt-4 text-sm text-gray-700" role="status" aria-live="polite">{randomEligibleCount} accessible problems match these filters. {randomEligibleCount < Number(randomCriteria.count) && 'Widen the filters to include enough problems.'}</p>
          </section>}

          {catalogReady && testSelectionMode === 'manual' && <ProblemCatalogFilters demoMode={DEMO_MODE} filters={catalogFilters} options={catalogOptions} onChange={setCatalogFilters} />}

          {catalogReady && testSelectionMode === 'manual' && <>
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-base font-semibold text-gray-800">Choose problems</h2>
            <p className="text-sm text-gray-600" role="status">{newTest.problemIds.length}{requiredCount !== null ? ` of ${requiredCount}` : ''} selected</p>
          </div>
          <p className="-mt-4 text-xs text-gray-600">
            Open a group to see its problems. Your selections stay checked when you change filters.
            {hiddenSelectedProblemCount > 0 && ` ${hiddenSelectedProblemCount} of your selected problems ${hiddenSelectedProblemCount === 1 ? 'is' : 'are'} hidden by the current filters.`}
          </p>
          </>}
          {catalogReady && testSelectionMode === 'manual' && visibleCatalogProblems.length > 0 && <div className="max-h-96 overflow-y-auto border rounded-lg p-4 space-y-1" role="region" aria-label="Problem selection">
            {(() => {
              const byFolder = {};
              for (const p of visibleCatalogProblems) {
                const fname = getCatalogMetadata(p, DEMO_MODE).group;
                if (!byFolder[fname]) byFolder[fname] = [];
                byFolder[fname].push(p);
              }
              const folderNames = Object.keys(byFolder).sort();
              return folderNames.map((fname, folderIndex) => {
                const isExpanded = expandedFolders.has(fname);
                const folderPanelId = `folder-problems-${folderIndex}`;
                const toggle = () => setExpandedFolders(prev => {
                  const next = new Set(prev);
                  if (next.has(fname)) next.delete(fname);
                  else next.add(fname);
                  return next;
                });
                const folderProbs = byFolder[fname];
                const eligibleIds = folderProbs.filter(problem => !needsImageDescription(problem)).map(problem => problem.id);
                const unselectedIds = eligibleIds.filter(id => !selectedIds.has(id));
                const selectedInGroup = eligibleIds.length - unselectedIds.length;
                const groupIsSelected = eligibleIds.length > 0 && unselectedIds.length === 0;
                return (
                  <div key={fname} className="border border-gray-200 rounded-lg overflow-hidden">
                    <button
                      type="button"
                      onClick={toggle}
                      aria-expanded={isExpanded}
                      aria-controls={folderPanelId}
                      className="flex w-full items-center justify-between gap-4 bg-gray-50 px-4 py-2.5 text-left text-sm font-semibold text-gray-700 hover:bg-gray-100"
                    >
                      <span>{fname}</span>
                      <span className="flex shrink-0 items-center gap-2">
                        <span className="font-normal text-gray-600">{selectedInGroup} / {folderProbs.length} selected</span>
                        <span className="text-gray-400" aria-hidden="true">{isExpanded ? '▼' : '▶'}</span>
                      </span>
                    </button>
                    <div id={folderPanelId} hidden={!isExpanded} className="border-t border-gray-200 p-3 space-y-2">
                      {isExpanded && <>
                        {eligibleIds.length > 1 && <button
                          type="button"
                          disabled={!groupIsSelected && newTest.problemIds.length + unselectedIds.length > selectionLimit}
                          onClick={() => setNewTest(current => ({
                            ...current,
                            problemIds: groupIsSelected
                              ? current.problemIds.filter(id => !eligibleIds.includes(id))
                              : [...new Set([...current.problemIds, ...eligibleIds])],
                          }))}
                          className="min-h-9 rounded px-2 text-sm font-semibold text-[#2a61ba] hover:bg-blue-50 disabled:opacity-50"
                        >
                          {groupIsSelected ? 'Deselect' : 'Select'} all {eligibleIds.length} eligible problems shown
                        </button>}
                        {folderProbs.map(p => {
                          const metadata = getCatalogMetadata(p, DEMO_MODE);
                          const needsDescription = needsImageDescription(p);
                          const selected = selectedIds.has(p.id);
                          return <label key={p.id} className="flex gap-3 text-sm items-center cursor-pointer hover:bg-gray-50 -mx-1 px-2 py-1.5 rounded">
                            <input
                              type="checkbox"
                              checked={selected}
                              disabled={!selected && (needsDescription || newTest.problemIds.length >= selectionLimit)}
                              onChange={event => {
                                const checked = event.target.checked;
                                setNewTest(current => ({
                                  ...current,
                                  problemIds: checked
                                    ? [...current.problemIds, p.id]
                                    : current.problemIds.filter(id => id !== p.id)
                                }));
                              }}
                              className="flex-shrink-0"
                            />
                            <span className="flex-1 min-w-0 text-gray-700">
                              <span className="font-medium">{p.source || `Problem #${p.id}`}</span>
                              <span className="ml-2 text-gray-600">Year {metadata.year || '—'} · Level {metadata.level || '—'} · Round {metadata.round || '—'}</span>
                              <span className="text-[#2a61ba] font-medium ml-2">Elo {metadata.elo}</span>
                              {needsDescription && <span className="ml-2 text-amber-900">Image description required</span>}
                            </span>
                          </label>
                        })}
                      </>}
                    </div>
                  </div>
                );
              });
            })()}
          </div>}

          {catalogReady && testSelectionMode === 'manual' && visibleCatalogProblems.length === 0 && (
            <p className="rounded-lg border border-gray-200 bg-gray-50 p-4 text-sm text-gray-600" role="status">No problems match these filters.</p>
          )}

          {requiredCount !== null && selectedCount !== requiredCount && <p className="text-sm text-gray-700">Choose exactly {requiredCount} questions for this format.</p>}
          {createTestError && <p className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800" role="alert">{createTestError}</p>}
          <button
            type="submit"
            disabled={!canReview}
            className="w-full bg-[#2a61ba] hover:bg-[#20529f] disabled:cursor-not-allowed disabled:opacity-50 text-white py-3 rounded-lg font-medium"
          >
            Review assignment
          </button>
        </form>
      </div>
    </div>
  );
}

if (activeProblemId && user && !user.must_change_password && (user.role === 'teacher' || user.role === 'admin')) {
  return <DeferredScreen key={activeProblemId} onBack={closeProblemView}>
    <ProblemDetailPage problemId={activeProblemId} api={api} token={token} onBack={closeProblemView} />
  </DeferredScreen>;
}

if (view === 'manage-teachers' && user?.role === 'admin') {
  return <ManagedTeachers api={api} onBack={() => setView('admin-dashboard')} />;
}

if ((view === 'admin-dashboard' || view === 'teacher-admin') && user) {
  const isTeacherAdmin = user.role === 'teacher';
  const catalogReady = !isTeacherAdmin || teacherCatalogStatus === 'ready';
  const visibleProblemIds = new Set(visibleCatalogProblems.map(problem => problem.id));
  const hiddenSelectedCount = selectedProblemIds.filter(id => !visibleProblemIds.has(id)).length;
  return (
    <div className="min-h-screen bg-[#f1f6fd] flex justify-center">
      <div className="w-full max-w-6xl p-6">
        <DemoBanner />
        <div className="bg-white rounded-xl shadow p-4 mb-6 flex justify-between">
          <h1 className="font-semibold text-gray-800">
            {isTeacherAdmin ? 'Team Problem Bank' : 'Admin Portal'}
          </h1>
          <div className="flex flex-wrap gap-4">
            {user.role === 'admin' && <button type="button" onClick={() => setView('manage-teachers')} className="text-sm text-[#2a61ba] hover:underline">Manage teachers</button>}
            {isTeacherAdmin && (
              <button
                onClick={() => setView('teacher-dashboard')}
                className="text-sm text-[#2a61ba] hover:underline"
              >
                ← Back to Dashboard
              </button>
            )}
            <button type="button" onClick={openAccountSettings} className="text-sm text-[#2a61ba] hover:underline">Account settings</button>
            <button
              onClick={handleLogout}
              className="text-sm text-[#2a61ba] hover:underline"
            >
              Logout
            </button>
          </div>
        </div>

        {dashboardLoadError && (
          <div role="alert" className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
            <span>{dashboardLoadError}</span>
            <button type="button" onClick={() => loadUserData({ preserveView: true })} className="font-semibold underline">Retry loading</button>
          </div>
        )}

        {!isTeacherAdmin && (
          <button
            onClick={() => setEditingProblem({})}
            className="mb-6 bg-[#2a61ba] text-white px-6 py-3 rounded-lg"
          >
            Add Problem
          </button>
        )}

        {editingProblem && (
          <DeferredScreen onBack={() => setEditingProblem(null)}>
            <ProblemEditor
              problem={editingProblem}
              api={api}
              token={token}
              onClose={() => setEditingProblem(null)}
              onSaved={() => {
                setEditingProblem(null);
                loadUserData({ preserveView: true });
              }}
            />
          </DeferredScreen>
        )}

        {problemToDelete != null && (
          <AccessibleDialog ariaLabel="Delete problem confirmation" onClose={() => setProblemToDelete(null)} panelClassName="max-w-sm p-6">
              <p className="text-gray-800 font-medium mb-4">Delete this problem?</p>
              <div className="flex gap-3 justify-end">
                <button
                  type="button"
                  onClick={() => setProblemToDelete(null)}
                  className="px-4 py-2 rounded-lg border border-gray-300 text-gray-700 hover:bg-gray-50"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => confirmDeleteProblem(problemToDelete)}
                  className="px-4 py-2 rounded-lg bg-red-600 text-white hover:bg-red-700"
                >
                  Yes, delete
                </button>
              </div>
          </AccessibleDialog>
        )}

        {!catalogReady && <CatalogLoadStatus status={teacherCatalogStatus} onRetry={() => setTeacherCatalogStatus('idle')} />}

        {catalogReady && <>
        <ProblemCatalogFilters demoMode={DEMO_MODE} filters={catalogFilters} options={catalogOptions} onChange={setCatalogFilters} />
        {selectedProblemIds.length > 0 && (
          <div className="mt-4 bg-[#2a61ba]/10 border border-[#2a61ba]/30 rounded-xl p-4 mb-4 flex flex-wrap items-center gap-3">
            <span className="font-medium text-gray-800">{selectedProblemIds.length} selected</span>
            {hiddenSelectedCount > 0 && <span role="status" className="text-sm text-gray-700">{hiddenSelectedCount} selected problem{hiddenSelectedCount === 1 ? ' is' : 's are'} hidden by this search; bulk actions still include {hiddenSelectedCount} hidden item{hiddenSelectedCount === 1 ? '' : 's'}.</span>}
            <button
              type="button"
              onClick={bulkDeleteProblems}
              className="px-3 py-1.5 bg-red-600 text-white rounded-lg text-sm hover:bg-red-700"
            >
              Delete all selected
            </button>
            <button
              type="button"
              onClick={() => setSelectedProblemIds([])}
              className="text-gray-600 hover:underline text-sm"
            >
              Clear selection
            </button>
          </div>
        )}

        <section className="mt-8" aria-labelledby="catalog-groups-heading">
          <div className="mb-4">
            <h2 id="catalog-groups-heading" className="text-lg font-semibold text-gray-900">Browse problem bank</h2>
          </div>
          <div className="space-y-4">
          {(() => {
            const byGroup = new Map();
            for (const problem of visibleCatalogProblems) {
              const metadata = getCatalogMetadata(problem, DEMO_MODE);
              if (!byGroup.has(metadata.group)) byGroup.set(metadata.group, []);
              byGroup.get(metadata.group).push(problem);
            }
            const groups = [...byGroup.entries()].sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }));
            if (groups.length === 0 && hasCatalogFilters) {
              return <div role="status" className="rounded-xl border border-gray-200 bg-white p-8 text-center text-gray-600">No problems match these catalog filters.</div>;
            }
            if (groups.length === 0 && problems.length === 0) {
              return <div className="bg-white rounded-xl shadow p-8 text-center text-gray-500">No problems are available in the bank yet.</div>;
            }
            return groups.map(([name, groupProblems], groupIndex) => {
              const groupKey = `${name}-${groupIndex}`;
              const panelId = `problem-group-panel-${groupIndex}`;
              const expanded = hasCatalogFilters || adminExpandedFolders.has(groupKey);
              const toggle = () => setAdminExpandedFolders(previous => {
                const next = new Set(previous);
                if (next.has(groupKey)) next.delete(groupKey);
                else next.add(groupKey);
                return next;
              });
              return (
                <section key={groupKey} className="bg-white rounded-xl shadow overflow-hidden">
                  <div className="flex items-center px-4 py-3 bg-gray-50 border-b border-gray-200">
                    <button type="button" onClick={toggle} aria-expanded={expanded} aria-controls={panelId} className="flex w-full items-center gap-2 text-left font-semibold text-gray-800 hover:text-[#2a61ba]">
                      <span className="text-gray-400" aria-hidden="true">{expanded ? '▼' : '▶'}</span>
                      <span>{name}</span>
                      {!isTeacherAdmin && <span className="text-sm font-normal text-gray-500">({groupProblems.length} problems)</span>}
                    </button>
                  </div>
                  <div id={panelId} hidden={!expanded} className="overflow-x-auto">
                    {expanded && <table className="w-full text-sm">
                      <thead className="bg-gray-50 text-left"><tr>
                        {!isTeacherAdmin && <th className="px-4 py-3 w-10"><span className="sr-only">Select</span></th>}
                        {!isTeacherAdmin && <th className="px-4 py-3">Question</th>}
                        {!isTeacherAdmin && <th className="px-4 py-3">Answer</th>}
                        {!isTeacherAdmin && <th className="px-4 py-3">Source</th>}
                        <th className="px-4 py-3">Year</th>
                        <th className="px-4 py-3">Level</th>
                        <th className="px-4 py-3">Round</th>
                        <th className="px-4 py-3">Number</th>
                        <th className="px-4 py-3">Elo</th>
                        {!isTeacherAdmin && <th className="px-4 py-3">Actions</th>}
                      </tr></thead>
                      <tbody>{groupProblems.map(problem => {
                        const metadata = getCatalogMetadata(problem, DEMO_MODE);
                        return <tr key={problem.id} className="border-t">
                          {!isTeacherAdmin && <td className="px-4 py-3"><input type="checkbox" checked={selectedProblemIds.includes(problem.id)} onChange={event => setSelectedProblemIds(previous => event.target.checked ? [...new Set([...previous, problem.id])] : previous.filter(id => id !== problem.id))} aria-label={`Select problem ${problem.id}`} className="rounded" /></td>}
                          {!isTeacherAdmin && <td className="px-4 py-3 max-w-md"><ProblemStatement problem={problem} token={token} /></td>}
                          {!isTeacherAdmin && <td className="px-4 py-3">{problem.answer}</td>}
                          {!isTeacherAdmin && <td className="px-4 py-3">{problem.source ?? '—'}</td>}
                          <td className="px-4 py-3">{metadata.year || '—'}</td>
                          <td className="px-4 py-3">{metadata.level || '—'}</td>
                          <td className="px-4 py-3">{metadata.round || '—'}</td>
                          <td className="px-4 py-3">{metadata.number || '—'}{isTeacherAdmin && <a href={`/problems/${problem.id}`} onClick={event => { event.preventDefault(); openProblemView(problem.id); }} className="ml-3 text-[#2a61ba] hover:underline font-medium">See problem</a>}</td>
                          <td className="px-4 py-3">{metadata.elo}</td>
                          {!isTeacherAdmin && <td className="px-4 py-3 space-x-2 whitespace-nowrap">
                            <a href={`/problems/${problem.id}`} onClick={event => { event.preventDefault(); openProblemView(problem.id); }} className="text-[#2a61ba] hover:underline font-medium">See problem</a>
                            <button type="button" onClick={() => setEditingProblem(problem)} className="text-[#2a61ba] hover:underline font-medium">Edit</button>
                            <button type="button" onClick={() => setProblemToDelete(problem.id)} className="text-red-600 hover:underline font-medium">Delete</button>
                          </td>}
                        </tr>;
                      })}</tbody>
                    </table>}
                  </div>
                </section>
              );
            });
          })()}
          </div>
        </section>
        </>}
      </div>
    </div>
  );
}


return (
  <div className="min-h-screen bg-[#f1f6fd] flex items-center justify-center text-gray-500">
    Loading…
  </div>
);

};

export default App;
