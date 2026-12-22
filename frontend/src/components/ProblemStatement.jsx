import { memo, useState } from 'react';
import LatexRenderer from './LatexRenderer';
import ProblemImage from './ProblemImage';

function ProblemStatement({ problem, token, eagerImage = false }) {
  const statement = Boolean(problem.image_url && problem.image_is_statement);
  const [textOpen, setTextOpen] = useState(() => window.matchMedia('(max-width: 639px)').matches);
  return (
    <>
      {statement ? (
        <details className="my-2 text-sm text-gray-700" open={textOpen} onToggle={event => setTextOpen(event.currentTarget.open)}>
          <summary className="w-fit cursor-pointer rounded-sm font-medium text-[#2a61ba] focus-visible:outline focus-visible:outline-offset-2">Text version</summary>
          <div className="mt-2 whitespace-pre-wrap">{problem.question}</div>
          {problem.image_alt && problem.image_alt !== problem.question && <p className="mt-2">{problem.image_alt}</p>}
        </details>
      ) : (
        <div className="whitespace-pre-wrap"><LatexRenderer text={problem.question} /></div>
      )}
      <ProblemImage
        url={problem.image_url}
        alt={statement ? 'Original problem statement. A text version is available above.' : problem.image_alt}
        token={token}
        statement={statement}
        eager={eagerImage}
      />
    </>
  );
}

export default memo(ProblemStatement);
