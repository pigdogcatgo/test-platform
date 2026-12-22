import LatexRenderer from './LatexRenderer';
import ProblemImage from './ProblemImage';

export default function WorkedSolution({ text, origin, note, images = [], token }) {
  if (!text && images.length === 0) return null;

  const explanation = text && (
    <div className="whitespace-pre-wrap break-words [&_.katex-display]:overflow-x-auto [&_.katex-display]:overflow-y-hidden">
      <LatexRenderer text={text} />
    </div>
  );

  return (
    <div className="mt-4 rounded-lg border border-gray-200 bg-white p-4 text-sm leading-6 text-gray-800">
      <div className="mb-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h4 className="font-semibold text-gray-900">Worked solution</h4>
        {origin === 'official' && <p className="text-xs text-gray-600">Official MATHCOUNTS solution</p>}
        {origin === 'ai_written' && <p className="rounded-md bg-blue-50 px-2 text-xs font-semibold text-[#20529f]">AI-written</p>}
      </div>
      {note && <p className="mb-2 text-sm text-gray-700"><LatexRenderer text={note} /></p>}
      {images.map(({ url, alt }, index) => (
        <ProblemImage
          key={url}
          url={url}
          alt={alt}
          token={token}
          statement
          eager={false}
          fullSizeLabel={images.length > 1 ? `Open solution image ${index + 1} at full size` : 'Open solution image at full size'}
        />
      ))}
      {images.length > 0 && explanation ? (
        <details className="mt-3">
          <summary className="cursor-pointer font-semibold text-[#20529f]">Read text version</summary>
          {explanation}
        </details>
      ) : explanation}
    </div>
  );
}
