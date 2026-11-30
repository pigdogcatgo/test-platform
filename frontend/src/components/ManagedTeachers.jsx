import { useCallback, useEffect, useState } from 'react';
import ConfirmationDialog from './ConfirmationDialog';

export default function ManagedTeachers({ api, onBack }) {
  const [teachers, setTeachers] = useState(null);
  const [username, setUsername] = useState('');
  const [credentials, setCredentials] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [resetAccount, setResetAccount] = useState(null);
  const [resetError, setResetError] = useState('');

  const loadTeachers = useCallback(async (signal) => {
    setLoadError('');
    try {
      const { data } = await api.get('/api/admin/teachers', { signal });
      setTeachers(data);
    } catch (requestError) {
      if (!signal?.aborted) {
        setLoadError(requestError.response?.data?.error || 'Could not load teacher accounts.');
      }
    }
  }, [api]);

  useEffect(() => {
    const controller = new AbortController();
    loadTeachers(controller.signal);
    return () => controller.abort();
  }, [loadTeachers]);

  async function createTeacher(event) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    setCredentials(null);
    try {
      const { data } = await api.post('/api/admin/teachers', { username });
      setCredentials(data);
      setUsername('');
      loadTeachers();
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not create the teacher account.');
    } finally {
      setBusy(false);
    }
  }

  const cancelReset = useCallback(() => {
    setResetAccount(null);
    setResetError('');
  }, []);

  async function resetPassword() {
    if (busy || !resetAccount) return;
    setBusy(true);
    setResetError('');
    setCredentials(null);
    try {
      const { data } = await api.post('/api/admin/teachers/' + resetAccount.id + '/reset-password');
      setCredentials(data);
      setResetAccount(null);
      loadTeachers();
    } catch (requestError) {
      setResetError(requestError.response?.data?.error || 'Could not reset the teacher password.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="min-h-screen bg-[#f1f6fd] px-4 py-8 sm:px-6">
      <div className="mx-auto max-w-2xl space-y-6">
        <button type="button" onClick={onBack} className="text-sm font-semibold text-[#2a61ba] underline">← Back to Admin Portal</button>
        <section className="rounded-xl bg-white p-6 shadow" aria-labelledby="manage-teachers-heading">
          <h1 id="manage-teachers-heading" className="text-xl font-semibold text-gray-900">Manage teachers</h1>
          <p className="mt-2 text-sm text-gray-600">Verify the teacher’s identity and eligibility before creating an account.</p>
          <form onSubmit={createTeacher} className="mt-4 space-y-3">
            <div className="flex flex-wrap items-end gap-3">
              <div className="min-w-48 flex-1">
                <label htmlFor="managed-teacher-username" className="mb-1 block text-sm font-semibold text-gray-700">Teacher username</label>
                <input id="managed-teacher-username" value={username} onChange={event => setUsername(event.target.value)} minLength={3} maxLength={50} required className="min-h-11 w-full rounded-lg border border-gray-300 px-3 py-2" />
              </div>
              <button type="submit" disabled={busy} className="min-h-11 rounded-lg bg-[#2a61ba] px-4 py-2 font-semibold text-white hover:bg-[#20529f] disabled:opacity-60">{busy && !resetAccount ? 'Creating account…' : 'Create teacher account'}</button>
            </div>
            {error && <p role="alert" className="text-sm text-red-800">{error}</p>}
          </form>
          {credentials && (
            <div className="mt-4 rounded-lg border border-green-200 bg-green-50 p-4 text-sm text-green-950">
              <p role="status" className="font-semibold">Temporary password ready for {credentials.username}.</p>
              <p className="mt-1 break-all"><code className="select-all">{credentials.temporaryPassword}</code></p>
              <p className="mt-2">Share it privately before {new Date(credentials.expiresAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}. The teacher must change it at sign-in.</p>
              <button type="button" onClick={() => setCredentials(null)} className="mt-2 font-semibold underline">Hide temporary password</button>
            </div>
          )}
        </section>
        <section className="rounded-xl bg-white p-6 shadow" aria-labelledby="teacher-accounts-heading">
          <h2 id="teacher-accounts-heading" className="font-semibold text-gray-900">Teacher accounts</h2>
          {loadError ? (
            <div className="mt-2 text-sm">
              <p role="alert" className="text-red-800">{loadError}</p>
              <button type="button" onClick={() => loadTeachers()} className="mt-2 font-semibold text-[#2a61ba] underline">Retry</button>
            </div>
          ) : !teachers ? (
            <p role="status" className="mt-2 text-sm text-gray-600">Loading teacher accounts…</p>
          ) : teachers.length === 0 ? (
            <p className="mt-2 text-sm text-gray-600">No teacher accounts yet.</p>
          ) : (
            <ul className="mt-2 divide-y divide-gray-200">
              {teachers.map(teacher => (
                <li key={teacher.id} className="flex flex-wrap items-center justify-between gap-x-4 py-2 text-sm">
                  <div className="min-w-0 break-words">
                    <p className="font-medium text-gray-900">{teacher.username}</p>
                    {teacher.is_active && teacher.must_change_password && <p className="text-gray-600">Password change required at sign-in</p>}
                    {!teacher.is_active && <p className="text-gray-600">Inactive</p>}
                  </div>
                  {teacher.is_active && <button type="button" disabled={busy} onClick={() => setResetAccount(teacher)} className="min-h-11 font-semibold text-[#2a61ba] underline disabled:opacity-60">Reset password<span className="sr-only"> for {teacher.username}</span></button>}
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
      {resetAccount && (
        <ConfirmationDialog
          title={'Reset password for ' + resetAccount.username + '?'}
          description="Their current password and signed-in sessions will expire. Share the new temporary password privately."
          confirmLabel="Generate temporary password"
          cancelLabel="Cancel"
          initialFocus="cancel"
          busy={busy}
          busyLabel="Generating…"
          error={resetError}
          onConfirm={resetPassword}
          onCancel={cancelReset}
        />
      )}
    </main>
  );
}
