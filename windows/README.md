# Frame for Windows

The Windows port of Frame: drag a rectangle, get a PNG or an MP4, and share it from a stack of capture cards at the edge of the screen. It follows the Mac app's flow and looks, and it's built with Electron.

## Requirements

- Windows 10 (2004 or later) or Windows 11, 64-bit.
- **ffmpeg** on `PATH` for recordings (`winget install Gyan.FFmpeg`), or set `FRAME_FFMPEG` to its full path.
- An NVIDIA GPU is optional. With one display, ffmpeg and an NVIDIA GPU, Frame records through Desktop Duplication (`ddagrab`) and NVENC at 60 fps. Otherwise it records through Chromium's screen capture, which also works but runs slower on a busy machine.

## Use

| Shortcut | Does |
| --- | --- |
| **Ctrl+Shift+4** | Drag a rectangle, release to take a PNG screenshot |
| **Ctrl+Shift+R** | Drag a rectangle, pick audio, click **Record**. Press **Ctrl+Shift+R** again or click stop to finish the MP4 |
| **Space** (while dragging) | Move the whole selection without resizing it |
| **Esc** | Cancel a selection or recording setup |

Captures stack up from the bottom-left corner, or the bottom-right if you choose that in **Settings**. The newest card sits nearest the corner, and cards stay until you dismiss them. Each card has **Copy**, **Save**, **Pipe** and **Share**. Drag the thumbnail into any app, or click it to open. Click a recording to open the preview window, where you can trim it (I/O set the in and out points, Enter applies). With a card selected, **Ctrl+C / Ctrl+S / Ctrl+P / Ctrl+T / Ctrl+W** copy, save, pipe, trim and dismiss.

- **Save** writes straight to `Pictures\Frame` (no dialog). Change the folder in **Settings**.
- **Recording audio:** None, Microphone, System audio, or Both.
- Frame's own windows never show up in captures.
- Frame lives in the taskbar and the notification area. Closing its window keeps the shortcuts running. Quit from the tray menu.
- **Ctrl+Shift+R** is global while Frame runs, so it replaces a browser's hard-reload shortcut, as ⌘⇧R does on the Mac.

## Privacy

Everything stays on your PC. Nothing is uploaded unless you set a media pipeline endpoint in **Settings → Media pipeline**. Then finished recordings can be sent there automatically, and a card's **Pipe** button sends that capture. With no endpoint set, Frame never contacts a server. Originals are kept in `%APPDATA%\Frame\Captures`, and **Save** copies them to your chosen folder.

## Build, install and pin

```powershell
npm install
npm start               # run from source
npm test                # unit tests
npm run package         # builds bin\FrameShare.exe, then out\Frame-win32-x64
npm run install-app     # copies it to %LOCALAPPDATA%\Programs\Frame, adds a Start menu entry and launches it
npm run pin             # pins Frame to the taskbar
```

`install.ps1` takes `-PipelineEndpoint <url>` to set the pipeline endpoint on that machine (only if none is set yet) and `-NoLaunch` to skip launching Frame.

Windows has no API for pinning apps. So `npm run pin` waits until the keyboard and mouse have been idle for a few seconds. Then it right-clicks Frame's taskbar button, picks **Pin to taskbar** through UI Automation, and puts the pointer and focus back. You can also right-click the button yourself and choose **Pin to taskbar**.

The Share button opens the Windows share sheet through `bin\FrameShare.exe`, a small C# helper. `npm run native` compiles it with the C# compiler that ships with Windows (.NET Framework 4). If it's missing, Share shows the file in Explorer instead.

## Self-test

`FRAME_SELFTEST=<folder> npm start` runs an end-to-end check with its own settings folder. It puts a test pattern on screen, then takes a screenshot, records, copies, saves, trims and checks the pixels. It writes `results.json` and snapshots to the folder. By default it doesn't take focus. Optional variables:

- `FRAME_SELFTEST_INTERACTIVE=1` adds the selection overlay.
- `FRAME_SELFTEST_SHARE=1` adds the share sheet.
- `FRAME_SELFTEST_AUDIO` sets the recording audio (`none`, `microphone`, `system`, `both`).
- `FRAME_SELFTEST_ENDPOINT` sets a pipeline endpoint for the upload step.
- `FRAME_RECORDER=chromium` forces the Chromium recorder.
