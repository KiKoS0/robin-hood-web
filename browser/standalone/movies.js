import {cached} from './assets.js';

export function installMovies(m) {
  const video = document.getElementById('movie');
  const skip = document.getElementById('skipMovie');
  const preference = document.getElementById('skipMovies');
  const params = new URLSearchParams(location.search);
  const movies = params.get('movies');
  const disabled = movies === '0' || (params.get('saves') === 'temporary' && movies !== '1');
  m.robinMoviePlaying = false;

  m.robinPlayMovie = async path => {
    if (disabled || preference.checked) return;
    const match = /(?:^|[\\/])([a-z0-9_]+)\.avi$/i.exec(path);
    if (!match) return;

    const gain = m.dotcAudio?.master.gain;
    const volume = gain?.value;
    const events = new AbortController();
    const {signal} = events;
    let timer, objectUrl;
    m.robinMoviePlaying = true;
    try {
      if (document.pointerLockElement) document.exitPointerLock();
      if (gain) gain.value = 0;
      skip.hidden = false;
      await new Promise((resolve, reject) => {
        // A pending play() or stalled download need not produce an error event.
        function watchdog() {
          clearTimeout(timer);
          if (!document.hidden) timer = setTimeout(() => reject(Error('Movie stalled')), 20000);
        }
        document.addEventListener('visibilitychange', watchdog, {signal});
        video.addEventListener('timeupdate', watchdog, {signal});
        video.addEventListener('playing', () => { video.hidden = false; }, {signal});
        video.addEventListener('ended', resolve, {signal});
        video.addEventListener('error', () => reject(video.error), {signal});
        skip.addEventListener('click', e => {
          e.stopPropagation();
          resolve();
        }, {signal});
        window.addEventListener('keydown', e => {
          if (e.key !== 'Escape') return;
          e.preventDefault();
          e.stopImmediatePropagation();
          if (!e.repeat) resolve();
        }, {capture:true, signal});
        watchdog();
        const url = m.movieUrl(match[1].toLowerCase());
        cached(url).then(hit => hit?.blob()).then(blob => {
          if (signal.aborted) return;
          if (blob) objectUrl = URL.createObjectURL(blob);
          video.src = objectUrl || url;
          return video.play();
        }).catch(reject);
      });
    } catch (error) {
      console.warn('Skipping movie:', path, error);
    } finally {
      events.abort();
      clearTimeout(timer);
      video.pause();
      video.removeAttribute('src');
      video.load();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      video.hidden = skip.hidden = true;
      if (gain) gain.value = volume;
      m.robinMoviePlaying = false;
      document.getElementById('canvas').focus({preventScroll:true});
    }
  };
}
