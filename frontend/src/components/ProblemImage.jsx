import { useEffect, useRef, useState } from 'react';
import { API_URL } from '../config';

function authenticatedImagePath(url) {
  if (url.startsWith('/uploads/')) return '/api' + url;
  return /^\/api\/attempts\/\d+\/solutions\/\d+\/\d+$/.test(url) ? url : null;
}

function ImageState({ url, alt, token, statement, eager, fullSizeLabel }) {
  const [source, setSource] = useState(null);
  const [failed, setFailed] = useState(false);
  const imagePath = authenticatedImagePath(url);

  useEffect(() => {
    if (!imagePath || !token) return;
    const controller = new AbortController();
    let objectUrl;
    fetch(API_URL + imagePath, { headers: { Authorization: 'Bearer ' + token }, signal: controller.signal })
      .then(response => {
        if (!response.ok) throw new Error('Image unavailable');
        return response.blob();
      })
      .then(blob => {
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setSource(objectUrl);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [imagePath, token]);

  if (failed || (imagePath && !token)) {
    return <p className="mt-3 rounded-lg border border-gray-200 bg-gray-50 p-4 text-sm text-gray-600">
      Image unavailable. {alt || ''}
    </p>;
  }
  if (imagePath && !source) {
    return <p role="status" className="mt-3 rounded-lg border border-gray-200 bg-gray-50 p-4 text-sm text-gray-600">Loading image…</p>;
  }
  const directSource = /^https?:\/\//i.test(url) ? url : API_URL + (url.startsWith('/') ? url : '/' + url);

  const image = (
    <img
      src={source || directSource}
      alt={alt || 'Problem diagram'}
      loading={eager || imagePath ? 'eager' : 'lazy'}
      decoding="async"
      referrerPolicy="no-referrer"
      className={statement ? 'mt-3 w-full max-w-[750px] rounded-lg border bg-white object-contain' : 'mt-3 max-h-64 max-w-full rounded-lg border bg-gray-50 object-contain'}
      onError={() => setFailed(true)}
    />
  );
  return statement ? (
    <a href={source || directSource} target="_blank" rel="noopener noreferrer" aria-label={fullSizeLabel} className="block w-fit rounded-lg focus-visible:outline focus-visible:outline-offset-2">
      {image}
    </a>
  ) : image;
}

function DeferredUpload(props) {
  const placeholder = useRef(null);
  const [visible, setVisible] = useState(() => typeof IntersectionObserver !== 'function');

  useEffect(() => {
    if (visible) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) setVisible(true);
    }, { rootMargin: '320px 0px', scrollMargin: '320px 0px' });
    observer.observe(placeholder.current);
    return () => observer.disconnect();
  }, [visible]);

  return visible ? <ImageState {...props} /> : <div ref={placeholder} className="h-24" aria-hidden="true" />;
}

export default function ProblemImage({
  url, alt, token, statement = false, eager = true, fullSizeLabel = 'Open original problem image at full size',
}) {
  if (!url) return null;
  const Image = !eager && authenticatedImagePath(url) && token ? DeferredUpload : ImageState;
  return <Image key={url + '|' + (token ?? '')} url={url} alt={alt} token={token} statement={statement} eager={eager} fullSizeLabel={fullSizeLabel} />;
}
