'use strict';
// Runs in Archon's preload script. Replaces the page's getDisplayMedia, which
// the scene preview uses, with a stream that shows Linuxwolf's still picture.

const { contextBridge, ipcRenderer, webFrame } = require('electron');

/* Runs in the page. Self-contained: it is passed on as source text. */
function install() {
  const api = window.__linuxwolfPreview;
  const DELAY = 5000;
  let last = null; // the previous picture, shown until there is a new one
  const decode = (r) => (r.rgba
    ? createImageBitmap(new ImageData(new Uint8ClampedArray(r.rgba), r.width, r.height))
    : createImageBitmap(new Blob([r.file])));

  navigator.mediaDevices.getDisplayMedia = async ({ video = {} } = {}) => {
    const canvas = document.createElement('canvas');
    canvas.width = video.width || 1920;
    canvas.height = video.height || 1080;
    const { width: w, height: h } = canvas;
    const ctx = canvas.getContext('2d');
    const stream = canvas.captureStream(5);
    const [track] = stream.getTracks();
    let text = () => '';

    const draw = () => {
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, w, h);
      if (last) {
        // Fitted without cropping, like the recording.
        const k = Math.min(w / last.width, h / last.height);
        ctx.drawImage(last, (w - last.width * k) / 2, (h - last.height * k) / 2, last.width * k, last.height * k);
      }
      const t = text();
      if (t) {
        ctx.font = `${Math.round(h / 24)}px sans-serif`;
        ctx.textAlign = 'center';
        ctx.fillStyle = 'rgba(0,0,0,.75)';
        ctx.fillRect(0, h * 0.42, w, h * 0.13);
        ctx.fillStyle = '#fff';
        ctx.fillText(t, w / 2, h / 2);
      }
    };
    const timer = setInterval(() => {
      if (track.readyState === 'ended') clearInterval(timer);
      else draw();
    }, 250);

    (async () => {
      let r = await api.gameFrame();
      if (!r) {
        const end = Date.now() + DELAY;
        text = () => {
          const s = Math.ceil((end - Date.now()) / 1000);
          return s > 0 ? `Switch to your game: picture in ${s} s` : 'Taking the picture...';
        };
        draw();
        r = await api.screenshot(DELAY);
      }
      last = await decode(r);
      text = () => '';
      draw();
    })().catch((e) => {
      const message = String(e.message || e).replace(/^Error invoking remote method '[^']*': (Error: )?/, '');
      text = () => `No preview: ${message}`;
      draw();
    });
    return stream;
  };
}

contextBridge.exposeInMainWorld('__linuxwolfPreview', {
  gameFrame: () => ipcRenderer.invoke('linuxwolf:preview-game-frame'),
  screenshot: (delayMs) => ipcRenderer.invoke('linuxwolf:preview-screenshot', delayMs),
});
webFrame.executeJavaScript(`(${install})()`).catch((e) => console.error('linuxwolf preview:', e));
