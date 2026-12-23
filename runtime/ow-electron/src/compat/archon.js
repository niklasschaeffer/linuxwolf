'use strict';
// Archon App (Warcraft Logs, FF Logs, ...; https://www.archon.gg/download).
// Checked against 9.7.90.
//
// Archon ships an official Linux AppImage with the same main process code as
// the Windows build. Game detection and video recording are only wired up
// when the app runs on Overwolf's Electron on Windows, because they come from
// the ow-electron packages `utility` and `recorder`. Linuxwolf provides both
// (src/overwolf.js, src/recorder), so these patches connect them. The
// in-game overlay (`overlay`) and game events (`gep`) stay off, and so do
// Overwolf's ads and consent window.

const path = require('path');

module.exports = {
  packageName: 'archon',
  name: 'Archon',
  packages: ['utility', 'recorder'],
  files: {
    'js/main.js': [
      {
        // Listen for the packages although this is not Overwolf's Electron.
        id: 'packages-ready',
        find: /[\w$]+\.isElectronOverwolf&&\(([\w$]+)\.app\.overwolf\.packages\.on\("failed-to-initialize"/g,
        replace: '$1.app.overwolf&&($1.app.overwolf.packages.on("failed-to-initialize"',
        expect: 'one',
      },
      {
        // The recording API's own guard: isArchon && isElectronOverwolf && win32.
        // The overlay and game event guards have no leading isArchon term.
        id: 'recorder-available',
        find: /\{return ([\w$]+)&&[\w$]+\.isElectronOverwolf&&[\w$]+\(\)==="win32"\}/g,
        replace: '{return $1}',
        expect: 'one',
      },
      {
        // archon:// links (coming back from linking Twitch or Patreon in the
        // browser). src/protocol.js registers the scheme on Linux.
        id: 'archon-links',
        find: /\(0,[\w$]+\.platform\)\(\)==="win32"&&\(process\.defaultApp\?/g,
        replace: '(false?',
        expect: 'one',
      },
      {
        id: 'preload',
        find: /preload:([\w$]+\.join\(__dirname,"preloads\/preload\.js"\))/g,
        replace: 'preload:globalThis.__linuxwolf.preload($1)',
        expect: 'some',
      },
      {
        // "Add application" in the audio settings lists open windows through
        // PowerShell. Offer the apps that play sound instead, and the game.
        id: 'visible-windows',
        find: /if\(process\.platform!=="win32"\)return ([\w$]+)\(\[\]\);(?=let [\w$]+=\(0,[\w$]+\.spawn\)\("powershell")/g,
        replace: 'if(process.platform!=="win32")return $1(globalThis.__linuxwolf.recorder?globalThis.__linuxwolf.recorder.visibleWindows():[]);',
        expect: 'one',
      },
      {
        // What the scene preview and "Monitor 1, 2, ..." can choose from.
        id: 'capture-sources',
        find: /\("get-desktop-capture-sources",async\(\)=>[\w$]+==="linux"\?\[\]:/g,
        replace: '("get-desktop-capture-sources",async()=>globalThis.__linuxwolf.recorder?globalThis.__linuxwolf.recorder.captureSources():',
        expect: 'one',
      },
      {
        id: 'preview-source',
        find: /\("set-recording-preview-source",async\(([\w$]+),([\w$]+)\)=>\{/g,
        replace: '$&globalThis.__linuxwolf.recorder&&(globalThis.__linuxwolf.recorder.previewSource=$2);',
        expect: 'one',
      },
    ],
  },
  preloads: {
    'js/preloads/preload.js': [
      {
        // Without this the app shows "Recording is currently only supported
        // on Windows".
        id: 'recording-service',
        find: /(this\.getRecordingService=\(\)=>)this\.getOS\(\)==="win32"\?/g,
        replace: '$1true?',
        expect: 'one',
      },
      {
        // The scene preview, where the chat overlay is placed.
        id: 'scene-preview',
        apply: (source) => ({ source: `${source}\n;require(${JSON.stringify(path.join(__dirname, '../recorder/preview-page.js'))});\n`, count: 1 }),
      },
    ],
  },
};
