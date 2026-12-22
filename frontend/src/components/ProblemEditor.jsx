import { useEffect, useState } from 'react';
import AccessibleDialog from './AccessibleDialog';
import ProblemImage from './ProblemImage';

const answerFormats = [
  ['equivalent', 'Equivalent value or text'],
  ['exact_value', 'Exact numeric value'],
  ['integer', 'Whole number'],
  ['reduced_fraction', 'Reduced fraction'],
  ['mixed_number', 'Mixed number'],
  ['fixed_decimal', 'Decimal with a specified precision'],
  ['scientific', 'Scientific notation'],
  ['exact_text', 'Exact text'],
  ['one_of', 'One of several answers'],
];
const imageTypes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
const fieldClass = 'w-full rounded-lg border border-gray-300 px-3 py-2.5';
const labelClass = 'mb-1 block text-sm font-medium text-gray-800';

export default function ProblemEditor({ problem, api, token, onClose, onSaved }) {
  const [draft, setDraft] = useState(problem);
  const [selectedImage, setSelectedImage] = useState(null);
  const [imageFailed, setImageFailed] = useState(false);
  const [uploadedUrl, setUploadedUrl] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [rightsConfirmed, setRightsConfirmed] = useState(false);
  const imagePreview = selectedImage?.preview;
  const update = (key, value) => setDraft(current => ({ ...current, [key]: value }));
  const hasImage = Boolean(selectedImage || draft.image_url);
  const fromSource = Boolean(draft.source?.trim() || draft.year || draft.level?.trim() || draft.round?.trim()
    || problem.source || problem.year || problem.level || problem.round);
  const contentChanged = !problem.id || hasImage !== Boolean(problem.image_url) || Boolean(selectedImage)
    || draft.question?.trim() !== problem.question || draft.answer?.trim() !== problem.answer
    || (draft.source?.trim() || '') !== (problem.source ?? '')
    || String(draft.year ?? '') !== String(problem.year ?? '')
    || (draft.level?.trim() || '') !== (problem.level ?? '')
    || (draft.round?.trim() || '') !== (problem.round ?? '');
  const rightsRequired = (fromSource && contentChanged) || Boolean(selectedImage);
  const answerFormat = draft.answer_format || 'equivalent';

  useEffect(() => {
    if (!imagePreview) return;
    return () => URL.revokeObjectURL(imagePreview);
  }, [imagePreview]);

  function selectImage(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    setError('');
    setUploadedUrl(null);
    setImageFailed(false);
    if (!imageTypes.includes(file.type) || file.size > 5 * 1024 * 1024) {
      setSelectedImage(null);
      setError('Choose a JPEG, PNG, GIF, or WebP image that is 5 MB or smaller.');
      event.target.value = '';
      return;
    }
    setSelectedImage({ file, preview: URL.createObjectURL(file) });
    update('image_alt', '');
  }

  function removeImage() {
    setSelectedImage(null);
    setUploadedUrl(null);
    setImageFailed(false);
    setDraft(current => ({ ...current, image_url: '', image_alt: '' }));
  }

  async function save(event) {
    event.preventDefault();
    if (saving || imageFailed) return;
    setError('');
    if (!draft.question?.trim() || !draft.answer?.trim()) {
      setError('Enter the problem question and its correct answer.');
      return;
    }
    if (selectedImage && !draft.image_alt?.trim()) {
      setError('Describe the image so students can solve the problem without seeing it.');
      return;
    }
    if (rightsRequired && !rightsConfirmed) {
      setError('Confirm the rights to share this problem and its image.');
      return;
    }
    setSaving(true);
    try {
      let imageUrl = uploadedUrl || draft.image_url || null;
      if (selectedImage && !uploadedUrl) {
        const formData = new FormData();
        formData.append('image', selectedImage.file);
        const { data } = await api.post('/api/upload', formData);
        imageUrl = data.url;
        setUploadedUrl(data.url);
      }
      const payload = {
        question: draft.question.trim(),
        answer: draft.answer.trim(),
        answer_format: answerFormat,
        answer_decimals: answerFormat === 'fixed_decimal' ? Number(draft.answer_decimals) : null,
        image_url: imageUrl,
        image_alt: hasImage ? draft.image_alt?.trim() || null : null,
        source: draft.source?.trim() || null,
        folder_id: draft.folder_id ?? null,
        year: draft.year || null,
        level: draft.level?.trim() || null,
        round: draft.round?.trim() || null,
        problem_number: draft.problem_number || null,
        rights_confirmed: rightsConfirmed,
        rights_basis: draft.rights_basis || null,
        rights_reference: draft.rights_reference?.trim() || null,
      };
      if (problem.id) await api.put('/api/problems/' + problem.id, payload);
      else await api.post('/api/problems', payload);
      onSaved();
    } catch (requestError) {
      const data = requestError.response?.data;
      if (data?.code === 'IMAGE_UPLOAD_REQUIRED') setUploadedUrl(null);
      setError(data?.error || 'Could not save the problem. Check your connection and try again.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <AccessibleDialog ariaLabel={problem.id ? 'Edit problem' : 'Add problem'} onClose={onClose} closeOnEscape={!saving} closeOnBackdrop={!saving} panelClassName="max-w-2xl p-5 sm:p-6">
      <h2 className="mb-4 text-xl font-semibold text-gray-900">{problem.id ? 'Edit problem' : 'Add problem'}</h2>
      {problem.id && <p className="mb-4 text-sm text-gray-600">Edits apply to tests created after you save.</p>}
      <form onSubmit={save} className="space-y-5">
        <fieldset disabled={saving} className="space-y-5">
          <div>
            <label htmlFor="problem-question" className={labelClass}>Question</label>
            <textarea id="problem-question" value={draft.question ?? ''} onChange={event => update('question', event.target.value)} className={fieldClass} rows={3} aria-describedby="problem-question-help" required />
            <p id="problem-question-help" className="mt-1 text-sm text-gray-600">Use LaTeX for math notation. Surround inline math with single dollar signs and display math with double dollar signs.</p>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="problem-answer" className={labelClass}>Correct answer</label>
              <input id="problem-answer" type="text" value={draft.answer ?? ''} onChange={event => update('answer', event.target.value)} className={fieldClass} aria-describedby="problem-answer-help" required />
            </div>
            <div>
              <label htmlFor="problem-answer-format" className={labelClass}>Required answer format</label>
              <select id="problem-answer-format" value={answerFormat} onChange={event => update('answer_format', event.target.value)} className={fieldClass} aria-describedby="problem-answer-help">
                {answerFormats.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </div>
            {answerFormat === 'fixed_decimal' && (
              <div>
                <label htmlFor="problem-decimals" className={labelClass}>Decimal places</label>
                <input id="problem-decimals" type="number" min={0} max={12} step={1} value={draft.answer_decimals ?? ''} onChange={event => update('answer_decimals', event.target.value)} className={fieldClass} required />
              </div>
            )}
            <p id="problem-answer-help" className="text-sm text-gray-600 sm:col-span-2">The correct answer must use the selected format. Choose an equivalent value for general practice.</p>
          </div>
          <div>
            {hasImage ? (
              <div>
                {selectedImage
                  ? <img src={imagePreview} alt={draft.image_alt?.trim() || 'Selected image preview'} className="max-h-44 max-w-full rounded-lg border bg-gray-50 object-contain" onError={() => setImageFailed(true)} />
                  : <ProblemImage url={draft.image_url} alt={draft.image_alt} token={token} />}
                {imageFailed && <p role="alert" className="mt-2 text-sm text-red-800">This image cannot be opened. Remove it and choose another file.</p>}
                <button type="button" onClick={removeImage} className="my-2 min-h-10 rounded-lg px-2 text-sm font-medium text-red-700">Remove image</button>
                <label htmlFor="problem-image-description" className={labelClass}>Image description</label>
                <textarea id="problem-image-description" value={draft.image_alt ?? ''} onChange={event => update('image_alt', event.target.value)} className={fieldClass} rows={2} maxLength={1000} aria-describedby="problem-image-description-help" required />
                <p id="problem-image-description-help" className="mt-1 text-sm text-gray-600">Include the labels, measurements, and relationships a student needs to solve the problem.</p>
              </div>
            ) : (
              <div>
                <label htmlFor="problem-image" className={labelClass}>Problem image (optional)</label>
                <input id="problem-image" type="file" accept={imageTypes.join(',')} onChange={selectImage} className="block w-full text-sm text-gray-700" aria-describedby="problem-image-help" />
                <p id="problem-image-help" className="mt-1 text-sm text-gray-600">JPEG, PNG, GIF, or WebP. Up to 5 MB.</p>
              </div>
            )}
          </div>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <label className={labelClass}>Year
              <input type="number" min="1900" max="2100" value={draft.year ?? ''} onChange={event => update('year', event.target.value)} className={'mt-1 ' + fieldClass} />
            </label>
            <label className={labelClass}>Level
              <input type="text" maxLength="50" value={draft.level ?? ''} onChange={event => update('level', event.target.value)} className={'mt-1 ' + fieldClass} />
            </label>
            <label className={labelClass}>Round
              <input type="text" maxLength="50" value={draft.round ?? ''} onChange={event => update('round', event.target.value)} className={'mt-1 ' + fieldClass} />
            </label>
            <label className={labelClass}>Problem number
              <input type="number" min="1" max="999" step="1" value={draft.problem_number ?? ''} onChange={event => update('problem_number', event.target.value)} className={'mt-1 ' + fieldClass} />
            </label>
          </div>
          <div>
            <label htmlFor="problem-source" className={labelClass}>Source attribution</label>
            <input id="problem-source" type="text" value={draft.source ?? ''} onChange={event => update('source', event.target.value)} className={fieldClass} aria-describedby="problem-source-help" />
            <p id="problem-source-help" className="mt-1 text-sm text-gray-600">Enter the source for material created by someone else.</p>
          </div>
          {(fromSource || hasImage) && (
            <fieldset className="space-y-3 rounded-lg border border-gray-200 p-4">
              <legend className="px-1 text-sm font-semibold text-gray-900">Content rights</legend>
              {problem.rights_reviewed_at && !rightsRequired && <p className="text-sm text-gray-600">A rights review is recorded for this content.</p>}
              <div>
                <label htmlFor="problem-rights-basis" className={labelClass}>Rights basis</label>
                <select id="problem-rights-basis" className={'mt-1 ' + fieldClass} value={draft.rights_basis || ''} onChange={event => update('rights_basis', event.target.value)} required={rightsRequired || rightsConfirmed}>
                  <option value="">Choose a rights basis</option>
                  {!fromSource && <option value="original">Original content I can share</option>}
                  <option value="open_license">Open license</option>
                  <option value="written_permission">Written permission</option>
                </select>
              </div>
              {['open_license', 'written_permission'].includes(draft.rights_basis) && (
                <label className={labelClass}>License URL or permission record reference
                  <input type="text" className={'mt-1 ' + fieldClass} maxLength={500} value={draft.rights_reference ?? ''} onChange={event => update('rights_reference', event.target.value)} required={rightsRequired || rightsConfirmed} />
                </label>
              )}
              <label className="flex min-h-10 items-center gap-2 text-sm text-gray-800">
                <input type="checkbox" checked={rightsConfirmed} onChange={event => setRightsConfirmed(event.target.checked)} required={rightsRequired} />
                I reviewed and confirmed permission to share the question and image with students.
              </label>
            </fieldset>
          )}
        </fieldset>
        {error && <p role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">{error}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" onClick={onClose} disabled={saving} className="min-h-11 rounded-lg border border-gray-300 px-4 text-sm font-medium text-gray-700">Cancel</button>
          <button type="submit" disabled={saving || imageFailed} className="min-h-11 rounded-lg bg-[#2a61ba] px-4 text-sm font-semibold text-white disabled:opacity-50">{saving ? 'Saving…' : 'Save problem'}</button>
        </div>
      </form>
    </AccessibleDialog>
  );
}
