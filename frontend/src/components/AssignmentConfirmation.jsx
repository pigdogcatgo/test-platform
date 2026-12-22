import { useEffect, useRef } from 'react';
import DemoBanner from './DemoBanner';
import LatexRenderer from './LatexRenderer';

export default function AssignmentConfirmation({
  name, problemIds, problems, target, studentCount, showRoster, dueDate, timeZone,
  timeLimit, deadline, confirmed = false, busy = false, error, onBack, onConfirm,
}) {
  const headingRef = useRef(null);
  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  const stageSize = 2;
  const catalog = new Map(problems.map(problem => [problem.id, problem]));
  const sourceCounts = new Map();
  for (const id of problemIds) {
    const source = catalog.get(id)?.source;
    if (source) sourceCounts.set(source, (sourceCounts.get(source) ?? 0) + 1);
  }
  const dueDateLabel = dueDate && new Intl.DateTimeFormat(undefined, {
    dateStyle: 'long',
    timeZone: 'UTC',
  }).format(new Date(`${dueDate}T00:00:00Z`));
  const deadlineLabel = deadline?.deadline_at && new Intl.DateTimeFormat(undefined, {
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
    timeZone: deadline.due_time_zone || 'UTC',
  }).format(new Date(new Date(deadline.deadline_at).getTime() - 1));
  const stages = target
    ? Array.from({ length: Math.ceil(problemIds.length / stageSize) }, (_, stage) =>
      problemIds.slice(stage * stageSize, (stage + 1) * stageSize))
    : [problemIds];

  return (
    <main className="min-h-screen bg-[#f1f6fd]">
      <div className="mx-auto w-full max-w-3xl px-4 py-6 sm:px-6 sm:py-8">
        <DemoBanner />
        <section className="rounded-xl bg-white p-5 shadow sm:p-8" aria-labelledby="assignment-confirmation-heading">
          <h1 id="assignment-confirmation-heading" ref={headingRef} tabIndex={-1} className="text-2xl font-semibold text-gray-900">
            {confirmed ? 'Test assigned' : 'Review assignment'}
          </h1>
          <p className="mt-2 text-lg text-gray-800">{name}</p>
          <p className="mt-2 text-sm text-gray-600">
            {problemIds.length} {problemIds.length === 1 ? 'problem' : 'problems'}
            {target && ` in ${stages.length} Target stages`}
            {showRoster && ` · ${studentCount} ${studentCount === 1 ? 'student' : 'students'}`}
            {!confirmed && ` · ${timeLimit} ${timeLimit === 1 ? 'minute' : 'minutes'}${target ? ' per stage' : ''}`}
          </p>
          {dueDateLabel && <p className="mt-1 text-sm text-gray-600">Due {dueDateLabel} at the end of the day in {timeZone.replaceAll('_', ' ')}.</p>}
          {deadlineLabel && <p className="mt-1 text-sm text-gray-600">Due {deadlineLabel}.</p>}
          <div className="mt-6 border-t border-gray-200 pt-5">
            <h2 className="font-semibold text-gray-900">{confirmed ? 'Assigned problems' : 'Problems in test order'}</h2>
            {stages.map((stageIds, stage) => (
              <div key={stage} className="mt-3">
                {target && <h3 className="mb-2 text-sm font-semibold text-gray-800">Stage {stage + 1}</h3>}
                <ol className="list-decimal space-y-2 pl-6 text-sm text-gray-800">
                  {stageIds.map(id => {
                    const problem = catalog.get(id);
                    const source = problem?.source;
                    return <li key={id} className="pl-1">
                      {source || `Problem #${id}`}
                      {problem?.question && (!source || sourceCounts.get(source) > 1) && (
                        <p className="mt-1 text-gray-600"><LatexRenderer text={problem.question} /></p>
                      )}
                    </li>;
                  })}
                </ol>
              </div>
            ))}
          </div>
          {error && <p className="mt-5 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800" role="alert">{error}</p>}
          <div className="mt-6 flex flex-col-reverse justify-end gap-3 border-t border-gray-200 pt-5 sm:flex-row">
            {!confirmed && <button type="button" onClick={onBack} disabled={busy} className="folio-secondary disabled:opacity-60">Edit assignment</button>}
            <button type="button" onClick={onConfirm} disabled={busy} className="folio-primary disabled:opacity-60">
              {confirmed ? 'Return to dashboard' : busy ? 'Assigning…' : `Assign ${problemIds.length} ${problemIds.length === 1 ? 'problem' : 'problems'}`}
            </button>
          </div>
        </section>
      </div>
    </main>
  );
}
