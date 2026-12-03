function mountWhenVisible() {
  if (!innerWidth || !innerHeight || document.hidden) return;
  observer.disconnect();
  document.removeEventListener('visibilitychange', mountWhenVisible);
  for (const file of ['styles', 'settings-panel', 'search-panel', 'toc-panel']) {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/webview/' + file + '.css';
    document.head.append(link);
  }
  const script = document.createElement('script');
  script.nonce = (document.getElementById('panel-bootstrap') as HTMLScriptElement).nonce;
  script.src = '/webview/bundle.js';
  document.head.append(script);
}
const observer = new ResizeObserver(mountWhenVisible);
observer.observe(document.documentElement);
document.addEventListener('visibilitychange', mountWhenVisible);
mountWhenVisible();
