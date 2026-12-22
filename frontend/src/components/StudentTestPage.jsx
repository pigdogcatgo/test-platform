import { useCallback, useMemo, useState } from 'react';
import ConfirmationDialog from './ConfirmationDialog';
import DemoBanner from './DemoBanner';
import LatexRenderer from './LatexRenderer';
import ProblemStatement from './ProblemStatement';
import SourcePdfViewer from './SourcePdfViewer';

function formatTime(seconds) {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

function answerFormatHint(problem) {
  switch (problem.answer_format) {
    case 'integer': return 'Enter an integer.';
    case 'reduced_fraction': return 'Enter a fraction in lowest terms, such as 3/4.';
    case 'mixed_number': return 'Enter a mixed number with a space, such as 2 1/4.';
    case 'exact_value': return 'Enter the exact value. You can type sqrt(2), cbrt(5), or pi.';
    case 'fixed_decimal':
      if (problem.answer_decimals === 0) return 'Enter a whole number.';
      return `Enter a decimal with exactly ${problem.answer_decimals} ${problem.answer_decimals === 1 ? 'place' : 'places'}.`;
    case 'scientific': return 'Enter scientific notation, such as 2.5 × 10^3.';
    default: return '';
  }
}

export default function StudentTestPage({
  activeTest,
  demoMode = false,
  timeRemaining,
  testProblems,
  testAnswers,
  setTestAnswers,
  token,
  answerSaveState = 'saved',
  onLogout,
  pdfUrl,
  onSubmit,
  submitting,
  submissionError,
  onOpenReview,
}) {
  const [showSubmitConfirmation, setShowSubmitConfirmation] = useState(false);
  const [activeProblemId, setActiveProblemId] = useState(testProblems[0]?.id ?? null);
  const [viewerPage, setViewerPage] = useState(() => {
    const page = Number(testProblems[0]?.pdfPage ?? testProblems[0]?.source_page ?? testProblems[0]?.sourcePage);
    return Number.isInteger(page) && page > 0 ? page : 1;
  });
  const [mobilePanel, setMobilePanel] = useState('answers');
  const pdfBacked = Boolean(pdfUrl);
  const questionCount = testProblems.length;
  const activeProblem = useMemo(
    () => testProblems.find(problem => String(problem.id) === String(activeProblemId)) || testProblems[0],
    [testProblems, activeProblemId]
  );
  const unansweredQuestions = testProblems
    .map((problem, index) => ({ id: problem.id, number: index + 1, answer: testAnswers[problem.id] || '' }))
    .filter(item => !item.answer.trim());
  const unansweredCount = unansweredQuestions.length;
  const answeredCount = questionCount - unansweredCount;
  const closeReview = useCallback(() => setShowSubmitConfirmation(false), []);

  const selectProblem = (problemId) => {
    setActiveProblemId(problemId);
    const problem = testProblems.find(item => String(item.id) === String(problemId));
    const page = Number(problem?.pdfPage ?? problem?.source_page ?? problem?.sourcePage);
    if (Number.isInteger(page) && page > 0) setViewerPage(page);
  };

  const jumpToProblem = (problemId, focusAnswer = false) => {
    if (pdfBacked) {
      setMobilePanel('answers');
      selectProblem(problemId);
    }
    window.setTimeout(() => {
      const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      const target = document.getElementById(focusAnswer ? `answer-${problemId}` : `question-heading-${problemId}`);
      const scrollTarget = focusAnswer ? target : document.getElementById(`question-${problemId}`);
      scrollTarget?.scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth', block: focusAnswer ? 'center' : 'start' });
      target?.focus({ preventScroll: true });
    }, 0);
  };

  return (
    <main className={`test-workspace${pdfBacked ? ' test-workspace-pdf' : ''}`}>
      <header className="test-header border-b border-gray-200 bg-white">
        <div className="test-column flex items-center gap-4 py-3">
          <div className="flex-1 min-w-0">
            <h1 className="text-base font-semibold text-gray-900 sm:text-xl">{activeTest.name}</h1>
            <p className="mt-0.5 text-xs text-gray-600 sm:text-sm">
              {activeTest.test_type === 'target' ? 'Target · 2 points per correct answer' : 'Sprint · 1 point per correct answer'}
            </p>
          </div>
          <div
            role="timer"
            aria-label="Time left"
            className={`shrink-0 rounded-lg px-3 py-1.5 ${timeRemaining < 60 ? 'bg-red-100 text-red-800' : 'bg-[#e6effb] text-[#20529f]'}`}
          >
            <span className="block text-xs">Time left</span>
            <span className="block text-lg font-semibold leading-tight">{formatTime(timeRemaining)}</span>
          </div>
          <p className="sr-only" role="status">{timeRemaining < 60 ? 'Less than 1 minute remains.' : ''}</p>
        </div>
      </header>

      <div className="test-scroll" role="region" aria-label="Test questions" tabIndex={0}>
        <DemoBanner />
        <div className="test-column py-4 sm:py-6">
          <section className="mb-6 rounded-xl border border-gray-200 bg-white px-4 sm:px-6" aria-label="Test tools">
            <div className="flex items-center gap-4 py-3">
              <p className="shrink-0 text-sm font-semibold text-gray-800" role="status">{answeredCount} of {questionCount} answered</p>
              <progress className="test-progress min-w-0 flex-1" value={answeredCount} max={questionCount || 1} aria-label="Questions answered" />
            </div>

            <details className="border-t border-gray-200">
              <summary className="min-h-11 py-3 text-sm font-semibold text-[#20529f]">Jump to a question</summary>
              <nav className="pb-4" aria-label="Question navigation">
                <ol className="grid grid-cols-5 gap-2 min-[375px]:grid-cols-6 sm:grid-cols-10 lg:grid-cols-15">
                  {testProblems.map((problem, index) => {
                    const answered = Boolean((testAnswers[problem.id] || '').trim());
                    return (
                      <li key={problem.id}>
                        <button
                          type="button"
                          aria-label={`Question ${index + 1}, ${answered ? 'answered' : 'unanswered'}`}
                          title={`Question ${index + 1}: ${answered ? 'answered' : 'unanswered'}`}
                          onClick={() => jumpToProblem(problem.id)}
                          className={`min-h-11 w-full rounded-lg border px-0.5 text-sm font-semibold ${answered ? 'border-[#2a61ba] bg-[#2a61ba] text-white hover:bg-[#20529f]' : 'border-gray-300 bg-white text-gray-700 hover:border-[#2a61ba] hover:bg-blue-50'}`}
                        >
                          {index + 1}{answered && <span className="ml-0.5" aria-hidden="true">✓</span>}
                        </button>
                      </li>
                    );
                  })}
                </ol>
                <p className="mt-3 text-xs text-gray-600">A check mark means the question has an answer.</p>
              </nav>
            </details>

            <details className="border-t border-gray-200 text-sm text-gray-700">
              <summary className="min-h-11 py-3 font-semibold text-[#20529f]">Answer format and saving</summary>
              <div className="space-y-3 pb-4">
                <p>Use plain text for answers. For example, enter <code>42</code>, <code>3/4</code>, <code>√2/2</code>, or <code>(-1,-3)</code>. Use the unit and format shown with each question.</p>
                <p>
                  {demoMode
                    ? 'Answers save as you work. If you leave, choose Resume Test on your dashboard to continue.'
                    : 'Answers save as you work. Leaving this page pauses the timer. Ask your teacher to approve resuming before the assignment closes.'}
                </p>
              </div>
            </details>
          </section>

          {pdfBacked && (
            <div className="mb-4 grid grid-cols-2 gap-2 rounded-xl bg-gray-200 p-1 lg:hidden" role="group" aria-label="Test content">
              <button type="button" aria-pressed={mobilePanel === 'pdf'} onClick={() => setMobilePanel('pdf')} className={`min-h-11 rounded-lg px-3 text-sm font-semibold ${mobilePanel === 'pdf' ? 'bg-white text-[#2a61ba] shadow-sm' : 'text-gray-700'}`}>PDF</button>
              <button type="button" aria-pressed={mobilePanel === 'answers'} onClick={() => setMobilePanel('answers')} className={`min-h-11 rounded-lg px-3 text-sm font-semibold ${mobilePanel === 'answers' ? 'bg-white text-[#2a61ba] shadow-sm' : 'text-gray-700'}`}>Answers</button>
            </div>
          )}

          <div className={pdfBacked ? 'grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1.1fr)_minmax(20rem,0.9fr)]' : ''}>
            {pdfBacked && (
              <div className={`${mobilePanel === 'pdf' ? 'block' : 'hidden'} min-w-0 lg:sticky lg:top-4 lg:block`}>
                <SourcePdfViewer
                  pdfUrl={pdfUrl}
                  pageNumber={viewerPage}
                  onPageChange={setViewerPage}
                  problems={testProblems.map((problem, index) => ({
                    id: problem.id,
                    pageNumber: problem.pdfPage ?? problem.source_page ?? problem.sourcePage,
                    number: index + 1,
                  }))}
                  activeProblemId={activeProblem?.id}
                  onSelectProblem={problemId => jumpToProblem(problemId, true)}
                  className="h-[70dvh]"
                />
              </div>
            )}
            <div className={`${pdfBacked ? `${mobilePanel === 'answers' ? 'block' : 'hidden'} lg:block ` : ''}min-w-0 space-y-6 sm:space-y-8`}>
              {testProblems.map((problem, index) => {
                const unitHint = problem.answer_unit && (problem.answer_unit === '$' ? 'Answer in dollars.' : `Answer unit: ${problem.answer_unit}.`);
                const hint = [unitHint, answerFormatHint(problem)].filter(Boolean).join(' ');
                return (
                  <section key={problem.id} id={`question-${problem.id}`} className={`question-sheet scroll-mt-4 rounded-xl border border-gray-200 bg-white px-4 py-5 sm:p-6 ${pdfBacked && String(activeProblem?.id) === String(problem.id) ? 'ring-2 ring-[#2a61ba]' : ''}`} aria-labelledby={`question-heading-${problem.id}`}>
                    <div className="mb-6">
                      <h2 id={`question-heading-${problem.id}`} tabIndex={-1} className="mb-3 text-sm font-semibold text-[#20529f]">Question {index + 1}</h2>
                      {!pdfBacked && <div className="break-words text-base leading-relaxed text-gray-900"><ProblemStatement problem={problem} token={token} eagerImage={index === 0} /></div>}
                      {pdfBacked && Number(problem.pdfPage ?? problem.source_page ?? problem.sourcePage) > 0 && <p className="text-xs text-gray-500 mt-1">Source PDF page {problem.pdfPage ?? problem.source_page ?? problem.sourcePage}</p>}
                      {pdfBacked && problem.question && (
                        <details className="mt-2 rounded-lg border border-gray-200 bg-gray-50 px-3 py-2">
                          <summary className="cursor-pointer text-sm font-medium text-[#2a61ba]">Read question text</summary>
                          <div className="mt-2 text-sm leading-6 text-gray-800"><LatexRenderer text={problem.question} /></div>
                        </details>
                      )}
                    </div>
                    <label htmlFor={`answer-${problem.id}`} className="mb-2 block text-sm font-semibold text-gray-800">
                      Your answer<span className="sr-only"> for question {index + 1}</span>
                    </label>
                    {hint && <p id={`answer-hint-${problem.id}`} className="mb-2 text-sm text-gray-700">{hint}</p>}
                    <input
                      id={`answer-${problem.id}`}
                      aria-describedby={hint ? `answer-hint-${problem.id}` : undefined}
                      type="text"
                      value={testAnswers[problem.id] || ''}
                      onFocus={() => { if (pdfBacked) selectProblem(problem.id); }}
                      onChange={event => setTestAnswers({ ...testAnswers, [problem.id]: event.target.value })}
                      maxLength={256}
                      className="w-full max-w-sm rounded-lg border border-gray-300 px-3 py-2 text-base focus:border-[#2a61ba]"
                      autoComplete="off"
                      autoCapitalize="off"
                      spellCheck="false"
                    />
                  </section>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      <footer className="test-footer border-t border-gray-200 bg-white">
        <div className="test-column">
          {submissionError && !showSubmitConfirmation && <p className="mb-2 text-sm text-red-800" role="alert">{submissionError} Reopen the review to retry.</p>}
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
            <p className={`text-sm ${answerSaveState === 'error' ? 'text-red-800' : 'text-gray-600'}`} role="status">
              {answerSaveState === 'saving' ? 'Saving answers…' : answerSaveState === 'error' ? 'Connection issue. Keep this page open while we retry saving.' : 'Answers saved to your account.'}
            </p>
            <div className="grid grid-cols-[1fr_1.25fr] gap-2 sm:flex">
              <button type="button" onClick={onLogout} disabled={submitting} className="min-h-11 rounded-lg border border-gray-300 px-2 py-2 text-sm font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-60 sm:px-3">
                Save and sign out
              </button>
              <button type="button" onClick={() => { onOpenReview(); setShowSubmitConfirmation(true); }} disabled={submitting} className="min-h-11 rounded-lg bg-[#2a61ba] px-2 py-2 text-sm font-semibold text-white hover:bg-[#20529f] disabled:opacity-60 sm:px-3">
                Review and submit test
              </button>
            </div>
          </div>
        </div>
      </footer>

      {showSubmitConfirmation && (
        <ConfirmationDialog
          title="Submit this test?"
          description={`You answered ${answeredCount} of ${testProblems.length} questions. ${unansweredCount > 0 ? `${unansweredCount} ${unansweredCount === 1 ? 'question is' : 'questions are'} blank.` : 'Every question has an answer.'} Your answers cannot be changed after submission.`}
          confirmLabel="Submit final answers"
          busyLabel="Submitting…"
          busy={submitting}
          error={submissionError}
          reviewItems={unansweredQuestions}
          initialFocus="cancel"
          onReviewItem={questionId => {
            closeReview();
            jumpToProblem(questionId, true);
          }}
          onConfirm={onSubmit}
          onCancel={closeReview}
        />
      )}
    </main>
  );
}
