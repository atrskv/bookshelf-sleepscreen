/* CrossPoint browser plugin entry point. Drawing runs in the connected browser. */
CrossPoint.registerPlugin(async (container, api) => {
  'use strict';

  const MAX_EPUB_BYTES = 24 * 1024 * 1024;
  const MAX_IMAGE_PIXELS = 24_000_000;
  const MAX_SETTINGS_BYTES = 128 * 1024;
  const MAX_HISTORY_ENTRIES = 500;
  const PREVIEW_DEBOUNCE_MS = 180;

  function loadScript(url) {
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      const timer = setTimeout(() => {
        script.remove();
        reject(Error('Loading took too long: ' + url));
      }, 15_000);
      script.src = url + (url.includes('?') ? '&' : '?') + 'bss=1.0.0-refresh-progress';
      script.onload = () => {
        clearTimeout(timer);
        resolve();
      };
      script.onerror = () => {
        clearTimeout(timer);
        reject(Error('Could not load ' + url));
      };
      document.head.appendChild(script);
    });
  }
  try {
    if (
      globalThis.Bookshelf?.version !== '1.0.0' ||
      globalThis.Bookshelf?.coverRevision !== 'native-covers-first-longer-text'
    ) {
      await loadScript(api.pluginFile('shelf.js'));
    }
    if (
      globalThis.BookshelfLibrary?.version !== '1.0.0' ||
      globalThis.BookshelfLibrary?.cacheRevision !== 'browser-metadata-v2'
    ) {
      await loadScript(api.pluginFile('library.js'));
    }
  } catch (error) {
    container.textContent = error.message;
    return;
  }
  const Bookshelf = globalThis.Bookshelf;
  const BookshelfLibrary = globalThis.BookshelfLibrary;
  const device = new BookshelfLibrary.Device();
  const bookCache = new BookshelfLibrary.BookCache();
  let cachedMetadata = new Map();
  const settingsPath = Bookshelf.joinPath(api.dir, 'config.json');
  container.innerHTML = createSettingsMarkup();
  const query = (selector) => container.querySelector(selector);
  const getField = (name) => query(`[data-k="${name}"]`);
  const status = query('.bss-status');
  const canvas = query('canvas');
  const progressPanel = query('.bss-progress');
  const progressBar = query('.bss-progress progress');
  const progressLabel = query('.bss-progress-label');
  const progressDetail = query('.bss-progress-detail');
  const cancelButton = query('[data-action="cancel"]');
  let refreshController = null;
  let books = [];
  let history = [];
  let hasBooks = false;
  let isBusy = false;
  let warnings = [];
  const settingsWarnings = [];
  let savedImageSignature = '';
  let loadedLibraryRoot = '';
  let lastSavedSettings = '';
  let previewTimerId;
  let backgroundImage = null;
  let savedBackgroundName = '';
  let pendingBackground = null;
  let pendingBackgroundName = '';

  function showProgress(label, value = null, detail = '') {
    progressPanel.hidden = false;
    progressLabel.textContent = label;
    progressDetail.textContent = detail;
    if (value === null) progressBar.removeAttribute('value');
    else progressBar.value = Math.max(0, Math.min(100, value));
  }

  function megabytes(bytes) {
    return (bytes / 1024 / 1024).toFixed(1) + ' MB';
  }

  function getOptions() {
    return {
      ...Bookshelf.config({
        root: getField('root').value,
        customBackground: getField('customBackground').checked,
        backgroundBrightness: getField('backgroundBrightness').value,
        backgroundContrast: getField('backgroundContrast').value,
      }),
      backgroundImage,
    };
  }

  function updateBackgroundControls() {
    const enabled = getField('customBackground').checked;
    query('.bss-adjustments').hidden = !enabled;
    for (const key of ['backgroundUpload', 'backgroundBrightness', 'backgroundContrast']) {
      getField(key).disabled = isBusy || !enabled;
    }
  }

  function setBusy(busy) {
    isBusy = busy;
    if (busy) {
      progressPanel.hidden = true;
      status.textContent = '';
    }
    container.querySelectorAll('button,input').forEach((control) => (control.disabled = busy));
    if (!busy) {
      query('[data-action="apply"]').disabled = !hasBooks;
    }
    updateBackgroundControls();
  }

  function createSleepImage() {
    return new Blob(
      [
        Bookshelf.encodeBmp(
          canvas.width,
          canvas.height,
          canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data,
        ),
      ],
      { type: 'image/bmp' },
    );
  }

  function getImageSignature() {
    const plan = Bookshelf.layout(books, getOptions());
    return JSON.stringify([
      Bookshelf.version,
      Bookshelf.coverRevision,
      plan.root,
      plan.customBackground,
      plan.backgroundBrightness,
      plan.backgroundContrast,
      pendingBackgroundName || savedBackgroundName,
      plan.items.map(({ book, slot }) => [
        slot,
        book.path,
        book.size,
        book.title,
        book.author,
        book.coverDataUrl ? Bookshelf.hash(book.coverDataUrl) : null,
      ]),
    ]);
  }

  function validateBackground() {
    if (getField('customBackground').checked && !backgroundImage) {
      throw Error('Choose a background image first.');
    }
  }

  async function saveSettings() {
    validateBackground();
    await savePendingBackground();
    const { text, bytes } = serializeSettings();
    if (text === lastSavedSettings) return;
    await writeSettings(bytes);
    const savedSettings = await device.readJson(settingsPath);
    if (JSON.stringify(savedSettings) !== text) {
      throw Error('Could not verify the saved settings.');
    }
    lastSavedSettings = text;
  }

  async function savePendingBackground() {
    if (!pendingBackground) return;
    await device.upload(api.dir, pendingBackgroundName, pendingBackground);
    const response = await device.checked(
      '/download?path=' + encodeURIComponent(Bookshelf.joinPath(api.dir, pendingBackgroundName)),
      { cache: 'no-store' },
    );
    const saved = new Uint8Array(await response.arrayBuffer());
    const expected = new Uint8Array(await pendingBackground.arrayBuffer());
    if (saved.length !== expected.length || !saved.every((v, i) => v === expected[i])) {
      throw Error('Could not verify the saved background.');
    }
    savedBackgroundName = pendingBackgroundName;
    pendingBackgroundName = '';
    pendingBackground = null;
  }

  function serializeSettings() {
    const options = getOptions();
    const settings = {
      version: 4,
      root: options.root,
      customBackground: options.customBackground,
      backgroundBrightness: options.backgroundBrightness,
      backgroundContrast: options.backgroundContrast,
      backgroundFile: savedBackgroundName,
      history: history.slice(0, MAX_HISTORY_ENTRIES),
      lastImageSignature: savedImageSignature,
    };
    let text = JSON.stringify(settings);
    let bytes = new TextEncoder().encode(text);
    while (bytes.length > MAX_SETTINGS_BYTES && settings.history.length) {
      settings.history.pop();
      text = JSON.stringify(settings);
      bytes = new TextEncoder().encode(text);
    }
    if (bytes.length > MAX_SETTINGS_BYTES) {
      throw Error('Settings are too large to save.');
    }
    return { text, bytes };
  }

  async function writeSettings(bytes) {
    if (typeof api.writeFile === 'function') {
      let binary = '';
      for (let i = 0; i < bytes.length; i += 4096) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 4096));
      }
      await api.writeFile(settingsPath, btoa(binary));
    } else {
      await device.upload(api.dir, 'config.json', new Blob([bytes], { type: 'application/json' }));
    }
  }

  async function decodeImage(blob, signal) {
    const url = URL.createObjectURL(blob);
    try {
      const image = new Image();
      image.src = url;
      await BookshelfLibrary.waitFor(
        image.decode(),
        15_000,
        'The image could not be opened.',
        signal,
      );
      if (image.width * image.height > MAX_IMAGE_PIXELS) {
        throw Error('Image dimensions are too large.');
      }
      return image;
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  async function renderPreview(nextBooks = books, signal) {
    const options = getOptions();
    const plan = Bookshelf.layout(nextBooks, options);
    await restoreBookMetadata(plan, signal);
    const pending = plan.items.filter(({ book, kind }) => needsBookMetadata(book, kind));
    const zipReader = await loadZipReader(plan, signal);
    const totalBytes = pending.reduce((total, { book }) => total + book.size, 0);
    const knownTotal = pending.every(({ book }) => book.size > 0);
    let completedBytes = 0;
    const started = Date.now();
    for (const [index, item] of pending.entries()) {
      const onProgress = (received, total) => {
        if (!signal) return;
        const downloaded = completedBytes + received;
        const elapsed = (Date.now() - started) / 1000;
        const remaining =
          knownTotal && downloaded > 0 && elapsed >= 2
            ? ` · ~${Math.ceil(Math.max(0, totalBytes - downloaded) / (downloaded / elapsed))} s left`
            : '';
        showProgress(
          `Loading books · ${index + 1}/${pending.length}`,
          knownTotal && totalBytes ? (downloaded / totalBytes) * 100 : null,
          `${item.book.title} · ${megabytes(received)}${total ? ' / ' + megabytes(total) : ''}${remaining}`,
        );
      };
      onProgress(0, item.book.size);
      await loadBookMetadata(item.book, item.kind, zipReader, { signal, onProgress });
      completedBytes += item.book.size;
    }
    status.textContent = 'Rendering preview…';
    if (signal) showProgress('Drawing preview');
    try {
      await BookshelfLibrary.waitFor(
        Bookshelf.render(canvas, nextBooks, options),
        20_000,
        'Drawing the preview took too long. Try Refresh library again.',
        signal,
      );
    } catch (error) {
      canvas._bookshelfRenderToken = (canvas._bookshelfRenderToken || 0) + 1;
      throw error;
    }
    books = nextBooks;
    hasBooks = books.length > 0;
    status.textContent =
      `${books.length} books · ${plan.items.length} on shelf` +
      (warnings.length ? '\nNotes:\n' + [...new Set(warnings)].join('\n') : '');
  }

  async function restoreBookMetadata(plan, signal) {
    for (const { book, kind } of plan.items) {
      signal?.throwIfAborted();
      const cached = cachedMetadata.get(book.path);
      if (!cached) continue;
      if (!book.loaded) {
        book.title = cached.title || book.title;
        book.author = cached.author || book.author;
        book.loaded = true;
      }
      if (kind === 'cover' && cached.coverLoaded && !book.coverLoaded) {
        try {
          if (cached.imageBlob) book.image = await decodeImage(cached.imageBlob, signal);
          book.coverLoaded = true;
        } catch (error) {
          if (signal?.aborted) throw error;
          // Read the EPUB again if a cached image can no longer be decoded.
          cachedMetadata.delete(book.path);
          continue;
        }
      }
      cached.lastUsed = Date.now();
      if (!book.author.trim()) warnings.push(book.path + ': No author found in EPUB metadata.');
    }
  }

  function needsBookMetadata(book, kind) {
    if (!/\.epub$/i.test(book.path)) return false;
    if (book.loaded && (kind !== 'cover' || book.coverLoaded)) return false;
    return kind === 'cover' || !book.hasHistoryMetadata;
  }

  async function loadZipReader(plan, signal) {
    let JSZip = globalThis.JSZip;
    if (plan.items.some(({ book, kind }) => needsBookMetadata(book, kind)) && !JSZip) {
      try {
        if (signal) showProgress('Preparing books');
        await BookshelfLibrary.waitFor(
          loadScript('/js/jszip.min.js'),
          15_000,
          'The EPUB reader could not be loaded.',
          signal,
        );
        JSZip = globalThis.JSZip;
      } catch (error) {
        if (signal?.aborted) throw error;
        warnings.push('EPUB metadata is unavailable; filenames are shown instead.');
      }
    }
    return JSZip;
  }

  async function loadBookMetadata(book, kind, zipReader, { signal, onProgress }) {
    if (!needsBookMetadata(book, kind) || !zipReader) return;
    if (book.size > MAX_EPUB_BYTES) {
      warnings.push(book.path + ': EPUB exceeds 24 MB; using its filename.');
      book.loaded = book.coverLoaded = true;
      return;
    }
    try {
      const blob = await device.downloadBook(book.path, {
        maximumBytes: MAX_EPUB_BYTES,
        expectedBytes: book.size,
        onProgress,
        signal,
      });
      if (signal) showProgress('Reading book', null, book.title);
      const metadata = await BookshelfLibrary.waitFor(
        BookshelfLibrary.readEpub(await blob.arrayBuffer(), zipReader, kind === 'cover'),
        15_000,
        'The EPUB could not be read: ' + book.title,
        signal,
      );
      book.title = metadata.title || book.title;
      book.author = metadata.author || book.author;
      if (!book.author.trim()) {
        warnings.push(book.path + ': No author found in EPUB metadata.');
      }
      book.loaded = true;
      if (kind === 'cover') {
        if (metadata.imageBlob) {
          book.image = await decodeImage(metadata.imageBlob, signal);
        }
        book.coverLoaded = true;
      }
      if (book.size > 0) {
        cachedMetadata.set(book.path, {
          path: book.path,
          size: book.size,
          title: metadata.title || '',
          author: metadata.author || '',
          coverLoaded: kind === 'cover',
          imageBlob: metadata.imageBlob,
          lastUsed: Date.now(),
        });
      }
    } catch (error) {
      if (
        signal?.aborted ||
        error.status ||
        ['TypeError', 'TimeoutError', 'AbortError', 'NetworkError'].includes(error.name)
      ) {
        throw error;
      }
      book.loaded = book.coverLoaded = true;
      warnings.push(book.path + ': ' + error.message);
    }
  }

  async function refreshLibrary(forceReload = false) {
    const controller = new AbortController();
    refreshController = controller;
    cancelButton.hidden = false;
    cancelButton.disabled = false;
    const started = Date.now();
    try {
      await loadLibrary(forceReload, controller.signal);
      showProgress(`Ready · ${((Date.now() - started) / 1000).toFixed(1)} s`, 100);
    } catch (error) {
      showProgress(controller.signal.aborted ? 'Cancelled' : 'Refresh failed');
      progressBar.value = 0;
      throw error;
    } finally {
      refreshController = null;
      cancelButton.hidden = true;
      controller.abort();
    }
  }

  async function loadLibrary(forceReload, signal) {
    const root = getOptions().root;
    const previousBooks = new Map(forceReload ? [] : books.map((book) => [book.path, book]));
    showProgress('Finding books');
    const scannedLibrary = await device.scan(
      root,
      ({ folders, books }) => {
        showProgress('Finding books', null, `${folders} folders · ${books} books`);
      },
      { signal },
    );
    signal.throwIfAborted();
    showProgress('Reading history');
    const readingState = await device.readingHistory({ signal });
    signal.throwIfAborted();
    warnings = [...settingsWarnings, ...scannedLibrary.warnings, ...readingState.warnings];
    if (!readingState.available) {
      warnings.push(
        'Reading history is unavailable. Using the saved order, followed by the remaining books.',
      );
    }
    await includeLastOpenedBook(scannedLibrary, readingState, signal);
    const recent = new Map(readingState.recent.map((book) => [book.path, book]));
    const merged = scannedLibrary.books.map((book) => {
      const cachedBook = previousBooks.get(book.path);
      const metadata = recent.get(book.path);
      const result =
        cachedBook && cachedBook.size === book.size
          ? { ...cachedBook }
          : {
              ...book,
              title: metadata?.title || book.title,
              author: metadata?.author || book.author,
            };
      result.hasHistoryMetadata =
        !forceReload && Boolean(metadata?.title?.trim() && metadata?.author?.trim());
      if (!result.loaded) {
        result.title = metadata?.title || book.title;
        result.author = metadata?.author || book.author;
      }
      return result;
    });
    const orderedBooks = Bookshelf.orderBooks(merged, {
      recent: readingState.recent,
      currentPath: readingState.currentPath,
      previous: history,
    });
    const seen = new Set(orderedBooks.map((book) => book.path));
    const sizes = new Map(orderedBooks.map((book) => [book.path, book.size]));
    const neededPaths = Bookshelf.layout(orderedBooks, getOptions())
      .items.filter(({ book, kind }) => needsBookMetadata(book, kind))
      .map(({ book }) => book.path);
    showProgress('Preparing books');
    const savedMetadata =
      forceReload || !neededPaths.length
        ? []
        : await BookshelfLibrary.waitFor(
            bookCache.read(neededPaths),
            900,
            'Browser cache is unavailable.',
            signal,
          ).catch((error) => {
            if (signal.aborted) throw error;
            return [];
          });
    cachedMetadata = new Map(
      savedMetadata
        .filter((record) => record.size > 0 && sizes.get(record.path) === record.size)
        .map((record) => [record.path, record]),
    );
    await renderPreview(orderedBooks, signal);
    history = [...seen, ...history.filter((path) => !seen.has(path))];
    loadedLibraryRoot = root;
    if (cachedMetadata.size) {
      void bookCache
        .write([...cachedMetadata.values()].map((record) => ({ ...record })))
        .catch(() => {});
    }
    return scannedLibrary.warnings.length === 0;
  }

  async function includeLastOpenedBook(scannedLibrary, readingState, signal) {
    if (
      !readingState.currentPath ||
      scannedLibrary.books.some((book) => book.path === readingState.currentPath)
    )
      return;
    const currentPath = readingState.currentPath;
    const separatorIndex = currentPath.lastIndexOf('/');
    const filename = currentPath.slice(separatorIndex + 1);
    if (/\.(epub|txt|md|xtc|xtch)$/i.test(filename)) {
      try {
        const entry = (
          await device.list(currentPath.slice(0, separatorIndex) || '/', { signal })
        ).find((e) => e.name === filename && !e.isDirectory);
        if (entry) {
          scannedLibrary.books.push({
            path: currentPath,
            title: filename.replace(/\.[^.]+$/, ''),
            author: '',
            size: Number(entry.size) || 0,
          });
        }
      } catch (error) {
        if (signal?.aborted) throw error;
        warnings.push('The last opened book is unavailable: ' + currentPath);
      }
    }
  }

  async function saveSleepScreen() {
    validateBackground();
    const signature = getImageSignature();
    const image = createSleepImage();
    if (signature === savedImageSignature && (await device.matchesImage(image))) {
      await saveSettings();
      status.textContent = 'Sleep screen is up to date. All settings saved.';
      return;
    }
    status.textContent = 'Backing up and saving your sleep screen…';
    const result = await device.apply(image);
    savedImageSignature = signature;
    await saveSettings();
    status.textContent =
      'Sleep screen and settings saved.' +
      (result.backup ? '\nPrevious image: /' + result.backup : '') +
      (result.manual
        ? '\nOn the reader, select Settings → Display → Sleep Screen → Custom.'
        : '\nCustom mode is enabled. Exit File Transfer and put your reader to sleep.');
  }

  async function runAction(action) {
    if (isBusy) {
      return;
    }
    setBusy(true);
    try {
      await action();
    } catch (error) {
      status.textContent =
        error.name === 'AbortError' ? 'Refresh cancelled.' : 'Error: ' + error.message;
    } finally {
      setBusy(false);
    }
  }
  query('[data-action="scan"]').onclick = (event) =>
    runAction(() => refreshLibrary(Boolean(event?.shiftKey)));
  query('[data-action="apply"]').onclick = () => runAction(applyPreview);
  cancelButton.onclick = () => refreshController?.abort();

  function schedulePreview() {
    clearTimeout(previewTimerId);
    previewTimerId = setTimeout(() => {
      if (!isBusy && container.isConnected) {
        return Bookshelf.render(canvas, books, getOptions()).catch((error) => {
          status.textContent = 'Error: ' + error.message;
        });
      }
    }, PREVIEW_DEBOUNCE_MS);
  }
  getField('customBackground').onchange = () => {
    updateBackgroundControls();
    schedulePreview();
  };
  for (const key of ['backgroundBrightness', 'backgroundContrast']) {
    getField(key).oninput = schedulePreview;
  }
  getField('backgroundUpload').onchange = () => runAction(handleBackgroundUpload);
  await runAction(async () => {
    await restoreSettings();
    status.textContent = '';
    if (settingsWarnings.length) status.textContent += '\nNotes:\n' + settingsWarnings.join('\n');
  });

  async function handleBackgroundUpload() {
    const file = getField('backgroundUpload').files?.[0];
    if (!file) {
      return;
    }
    status.textContent = 'Preparing your background…';
    const imported = await Bookshelf.importBackground(file);
    backgroundImage = imported.image;
    pendingBackground = imported.blob;
    pendingBackgroundName =
      'background-' +
      Date.now().toString(16) +
      '-' +
      Math.random().toString(16).slice(2, 10) +
      '.jpg';
    getField('customBackground').checked = true;
    await Bookshelf.render(canvas, books, getOptions());
    getField('backgroundUpload').value = '';
    status.textContent =
      'Background loaded in the preview. Select Save sleep screen to keep your changes.';
  }

  async function applyPreview() {
    if (getOptions().root !== loadedLibraryRoot) {
      await refreshLibrary();
    } else {
      await renderPreview();
    }
    await saveSleepScreen();
  }

  async function restoreSettings() {
    try {
      const saved = await device.readJson(settingsPath, true);
      if (saved) {
        const options = Bookshelf.config(saved);
        getField('root').value = options.root;
        getField('customBackground').checked = options.customBackground;
        getField('backgroundBrightness').value = String(options.backgroundBrightness);
        getField('backgroundContrast').value = String(options.backgroundContrast);
        history = Array.isArray(saved.history)
          ? saved.history.filter((p) => typeof p === 'string').slice(0, MAX_HISTORY_ENTRIES)
          : [];
        savedImageSignature =
          typeof saved.lastImageSignature === 'string' ? saved.lastImageSignature : '';
        if (
          typeof saved.backgroundFile === 'string' &&
          /^background-[0-9a-f-]+\.jpg$/.test(saved.backgroundFile)
        ) {
          savedBackgroundName = saved.backgroundFile;
          try {
            const response = await device.checked(
              '/download?path=' +
                encodeURIComponent(Bookshelf.joinPath(api.dir, savedBackgroundName)),
              { cache: 'no-store' },
            );
            const image = await response.blob();
            backgroundImage = await decodeImage(image);
          } catch (error) {
            settingsWarnings.push('Could not load the saved background. Choose the image again.');
          }
        }
      }
    } catch (error) {
      settingsWarnings.push('Could not read the settings: ' + error.message);
    }
  }

  function createSettingsMarkup() {
    return /* HTML */ `<style>
        .bss {
          max-width: 980px;
          color: inherit;
          font:
            15px/1.5 system-ui,
            sans-serif;
        }
        .bss * {
          box-sizing: border-box;
        }
        .bss .bss-grid {
          display: grid;
          grid-template-columns: minmax(240px, 1fr) minmax(240px, 370px);
          gap: 30px;
        }
        .bss label {
          display: block;
          margin: 14px 0 5px;
        }
        .bss input {
          display: block;
          width: 100%;
          padding: 9px;
          border: 1px solid #999;
          border-radius: 6px;
          color: inherit;
          background: transparent;
        }
        .bss button {
          display: inline-flex;
          position: static;
          float: none;
          align-items: center;
          justify-content: center;
          align-self: flex-start;
          width: auto;
          max-width: 100%;
          height: auto;
          min-height: 44px;
          white-space: normal;
          line-height: 1.5;
          padding: 10px 14px;
          margin: 0;
          border: 1px solid #777;
          border-radius: 6px;
          cursor: pointer;
        }
        .bss .bss-action {
          display: flex;
          flex-direction: column;
          align-items: flex-start;
          gap: 10px;
          margin-top: 16px;
        }
        .bss button:disabled {
          opacity: 0.45;
          cursor: default;
        }
        .bss .bss-progress {
          display: grid;
          gap: 8px;
          width: 100%;
          margin-top: 16px;
        }
        .bss .bss-progress-heading {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 12px;
        }
        .bss .bss-progress progress {
          display: block;
          width: 100%;
          height: 10px;
        }
        .bss .bss-progress-detail {
          overflow-wrap: anywhere;
          font-size: 13px;
          opacity: 0.8;
        }
        .bss [data-action='cancel'] {
          min-height: 32px;
          padding: 3px 10px;
          font-size: 13px;
        }
        .bss [hidden] {
          display: none;
        }
        .bss canvas {
          display: block;
          width: 100%;
          height: auto;
          border: 1px solid #aaa;
          background: white;
        }
        .bss small {
          display: block;
          position: static;
          float: none;
          margin: 0;
          line-height: 1.5;
          opacity: 0.8;
        }
        .bss .bss-status {
          white-space: pre-wrap;
          overflow-wrap: anywhere;
          min-height: 70px;
          margin-top: 18px;
        }
        .bss .bss-preview {
          min-width: 0;
        }
        .bss .bss-preview > small {
          margin-top: 8px;
        }
        .bss .bss-adjustments {
          display: grid;
          gap: 12px;
          margin: 16px 0 24px;
        }
        .bss .bss-adjustments label {
          display: grid;
          gap: 6px;
          margin: 0;
        }
        .bss input[type='range'] {
          margin: 0;
          padding: 0;
          min-height: 28px;
        }
        .bss .bss-adjustments[hidden] {
          display: none;
        }
        .bss .bss-version {
          font:
            13px system-ui,
            sans-serif;
          margin-left: 10px;
          opacity: 0.75;
        }
        .bss fieldset {
          margin: 22px 0;
          padding: 12px;
          border: 1px solid #999;
          border-radius: 6px;
        }
        .bss legend {
          padding: 0 6px;
          font-weight: 600;
        }
        .bss h3 {
          margin: 20px 0 8px;
        }
        .bss .bss-check {
          display: flex;
          align-items: center;
          gap: 8px;
        }
        .bss .bss-check input {
          display: inline;
          width: auto;
          padding: 0;
          margin: 0;
        }
        @media (max-width: 650px) {
          .bss .bss-grid {
            grid-template-columns: 1fr;
          }
        }
      </style>
      <section class="bss">
        <h2>Bookshelf Sleepscreen <span class="bss-version">1.0.0</span></h2>
        <p>
          The last opened book is displayed in the top-left corner. The others follow your reading
          history: opening a new book shifts the previous books back.
        </p>
        <div class="bss-grid">
          <div>
            <h3>1. Library</h3>
            <label>Book folder<input data-k="root" value="/" placeholder="/Books" /></label>
            <div class="bss-action">
              <button data-action="scan">Refresh library</button>
            </div>
            <div class="bss-progress" hidden>
              <div class="bss-progress-heading">
                <span class="bss-progress-label" role="status" aria-live="polite"></span>
                <button data-action="cancel" type="button" hidden>Cancel</button>
              </div>
              <progress max="100" aria-label="Library refresh progress"></progress>
              <div class="bss-progress-detail"></div>
            </div>
            <fieldset>
              <legend>2. Background</legend>
              <label class="bss-check"
                ><input data-k="customBackground" type="checkbox" /> Custom background</label
              >
              <label
                >Background image<input
                  data-k="backgroundUpload"
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  disabled
              /></label>
            </fieldset>
          </div>
          <div class="bss-preview">
            <canvas width="528" height="792" aria-label="Sleep screen preview"></canvas
            ><small>Preview</small>
            <div class="bss-adjustments" hidden>
              <label
                >Brightness<input
                  data-k="backgroundBrightness"
                  type="range"
                  min="0"
                  max="90"
                  value="65"
                  disabled
              /></label>
              <label
                >Contrast<input
                  data-k="backgroundContrast"
                  type="range"
                  min="50"
                  max="180"
                  value="100"
                  disabled
              /></label>
            </div>
            <h3>3. Save</h3>
            <div class="bss-action">
              <button data-action="apply" disabled>Save sleep screen</button>
              <small
                >Saves the preview and all settings to your reader. Before replacement, your
                existing /sleep.bmp is backed up as /bookshelf-backup-TIMESTAMP.bmp in the root of
                your SD card. TIMESTAMP is the time the backup was created. Backups are not deleted
                automatically; you can remove them manually. The reader displays only the current
                /sleep.bmp.</small
              >
            </div>
            <div class="bss-status" role="status" aria-live="polite"></div>
          </div>
        </div>
      </section>`;
  }
});
