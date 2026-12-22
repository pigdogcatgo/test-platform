import { useEffect, useState } from 'react';

const primaryButton = 'rounded-lg bg-[#2a61ba] px-4 py-2 font-semibold text-white hover:bg-[#20529f] disabled:opacity-60';

export function PublicAppLinks({ options }) {
  if (!options?.privacyPolicyUrl && !options?.supportUrl) return null;
  return (
    <nav aria-label="Privacy and help" className="mt-4 flex flex-wrap gap-4 text-sm">
      {options.privacyPolicyUrl && <a href={options.privacyPolicyUrl} className="font-medium text-[#2a61ba] underline">Privacy notice</a>}
      {options.supportUrl && <a href={options.supportUrl} className="font-medium text-[#2a61ba] underline">Contact support</a>}
    </nav>
  );
}

function TemporaryPassword({ credentials, onDismiss }) {
  const expiry = new Date(credentials.expiresAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  return (
    <div className="mt-3 rounded-lg border border-green-200 bg-green-50 p-4 text-sm text-green-950">
      <p role="status" className="font-semibold">Temporary password ready for {credentials.username}.</p>
      <p className="mt-1 break-all"><code className="select-all">{credentials.temporaryPassword}</code></p>
      <p className="mt-2">Share it privately with the account owner before {expiry}. They will choose a new password after signing in.</p>
      <button type="button" onClick={onDismiss} className="mt-2 font-semibold underline">Hide temporary password</button>
    </div>
  );
}

export function ManagedPasswordReset({ api, account, teacherAccount = false, onChange }) {
  const [pendingAction, setPendingAction] = useState(null);
  const [busy, setBusy] = useState(false);
  const [credentials, setCredentials] = useState(null);
  const [error, setError] = useState('');
  const actionText = {
    'reset-password': ['Generate a temporary password for', 'Generate temporary password'],
    deactivate: ['Deactivate', 'Deactivate account'],
    reactivate: ['Reactivate', 'Reactivate and issue password']
  };

  async function submitAction() {
    if (busy || !pendingAction) return;
    setBusy(true);
    setError('');
    setCredentials(null);
    try {
      const route = teacherAccount ? `/api/admin/teachers/${account.id}` : `/api/students/${account.id}`;
      const { data } = await api.post(`${route}/${pendingAction}`);
      if (data?.temporaryPassword) setCredentials(data);
      setPendingAction(null);
      onChange?.();
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not update this account.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className={teacherAccount ? 'mt-2' : 'mt-6 rounded-xl border border-gray-200 bg-white p-6'}>
      {!teacherAccount && <h2 className="mb-2 text-base font-semibold text-gray-900">Account access</h2>}
      {pendingAction ? (
        <div className="space-y-3">
          <p className="text-sm text-gray-700">{actionText[pendingAction][0]} {account.username}{pendingAction === 'reactivate' ? ' and issue a temporary password?' : ' and end their current sessions?'}</p>
          <div className="flex flex-wrap items-center gap-4">
            <button type="button" onClick={submitAction} disabled={busy} className={primaryButton}>{busy ? 'Saving…' : actionText[pendingAction][1]}</button>
            <button type="button" onClick={() => { setPendingAction(null); setError(''); }} disabled={busy} className="text-sm font-medium text-gray-700 underline">Cancel</button>
          </div>
        </div>
      ) : teacherAccount && !account.is_active ? (
        <button type="button" onClick={() => setPendingAction('reactivate')} className="text-sm font-semibold text-[#2a61ba] underline">Reactivate<span className="sr-only"> {account.username}</span></button>
      ) : <div className="flex flex-wrap gap-4">
        <button type="button" onClick={() => setPendingAction('reset-password')} className="text-sm font-semibold text-[#2a61ba] underline">Reset password<span className="sr-only"> for {account.username}</span></button>
        {teacherAccount && <button type="button" onClick={() => setPendingAction('deactivate')} className="text-sm font-semibold text-red-800 underline">Deactivate<span className="sr-only"> {account.username}</span></button>}
      </div>}
      {error && <p role="alert" className="mt-2 text-sm text-red-800">{error}</p>}
      {credentials && <TemporaryPassword credentials={credentials} onDismiss={() => setCredentials(null)} />}
    </section>
  );
}

export function ManagedTeachers({ api, onBack }) {
  const [teachers, setTeachers] = useState(null);
  const [username, setUsername] = useState('');
  const [credentials, setCredentials] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [reloadCount, setReloadCount] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    api.get('/api/admin/teachers', { signal: controller.signal }).then(({ data }) => {
      setTeachers(data);
      setLoadError('');
    }).catch(requestError => {
      if (!controller.signal.aborted) setLoadError(requestError.response?.data?.error || 'Could not load teacher accounts.');
    });
    return () => controller.abort();
  }, [api, reloadCount]);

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
      setReloadCount(current => current + 1);
    } catch (requestError) {
      setError(requestError.response?.data?.error || 'Could not create the teacher account.');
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
                <label htmlFor="managed-teacher-username" className="mb-1 block text-sm font-medium text-gray-700">Teacher username</label>
                <input id="managed-teacher-username" value={username} onChange={event => setUsername(event.target.value)} minLength={3} maxLength={50} required className="w-full rounded-lg border border-gray-300 px-3 py-2" />
              </div>
              <button type="submit" disabled={busy} className={primaryButton}>{busy ? 'Creating account…' : 'Create teacher account'}</button>
            </div>
            {error && <p role="alert" className="text-sm text-red-800">{error}</p>}
          </form>
          {credentials && <TemporaryPassword credentials={credentials} onDismiss={() => setCredentials(null)} />}
        </section>
        <section className="rounded-xl bg-white p-6 shadow" aria-labelledby="teacher-accounts-heading">
          <h2 id="teacher-accounts-heading" className="font-semibold text-gray-900">Teacher accounts</h2>
          {loadError ? (
            <div className="mt-2 space-y-2 text-sm">
              <p role="alert" className="text-red-800">{loadError}</p>
              <button type="button" className="font-semibold text-[#2a61ba] underline" onClick={() => setReloadCount(current => current + 1)}>Try again</button>
            </div>
          ) : !teachers ? <p role="status" className="mt-2 text-sm text-gray-600">Loading teacher accounts…</p>
            : teachers.length === 0 ? <p className="mt-2 text-sm text-gray-600">No teacher accounts yet.</p>
              : (
                <ul className="mt-2 divide-y divide-gray-200">
                  {teachers.map(teacher => (
                    <li key={teacher.id} className="py-3">
                      <p className="break-words font-medium text-gray-900">{teacher.username}</p>
                      {!teacher.is_active && <p className="text-sm text-gray-600">Inactive</p>}
                      <ManagedPasswordReset api={api} account={teacher} teacherAccount onChange={() => setReloadCount(current => current + 1)} />
                    </li>
                  ))}
                </ul>
              )}
        </section>
      </div>
    </main>
  );
}
