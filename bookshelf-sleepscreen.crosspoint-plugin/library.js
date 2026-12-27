(function (root) {
  'use strict';

  const Bookshelf =
    typeof module !== 'undefined' && module.exports ? require('./shelf.js') : root.Bookshelf;
  const REQUEST_TIMEOUT_MS = 20_000;
  const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
  const MAX_JSON_BYTES = 1024 * 1024;
  const MAX_COVER_BYTES = 8 * 1024 * 1024;
  const MAX_FOLDERS = 2000;
  const MAX_BOOKS = 10_000;
  const MAX_CACHED_BOOKS = 64;
  const MAX_CACHE_BYTES = 32 * 1024 * 1024;

  function waitFor(task, milliseconds, message, signal) {
    return new Promise((resolve, reject) => {
      const finish = (callback, value) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        callback(value);
      };
      const onAbort = () => finish(reject, signal.reason);
      const timer = setTimeout(() => {
        const error = new Error(message);
        error.name = 'TimeoutError';
        finish(reject, error);
      }, milliseconds);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
      Promise.resolve(task).then(
        (value) => finish(resolve, value),
        (error) => finish(reject, error),
      );
    });
  }

  function requestSignal(parent, milliseconds) {
    const timeout = AbortSignal.timeout(milliseconds);
    if (!parent) return timeout;
    if (AbortSignal.any) return AbortSignal.any([parent, timeout]);
    const controller = new AbortController();
    const forwardAbort = (event) => controller.abort(event.target.reason);
    for (const signal of [parent, timeout]) {
      if (signal.aborted) controller.abort(signal.reason);
      else signal.addEventListener('abort', forwardAbort, { once: true });
    }
    controller.signal.addEventListener(
      'abort',
      () => {
        parent.removeEventListener('abort', forwardAbort);
        timeout.removeEventListener('abort', forwardAbort);
      },
      { once: true },
    );
    return controller.signal;
  }

  class BookCache {
    constructor(storage = root.indexedDB, timeoutMs = 800) {
      this.storage = storage;
      this.connection = null;
      this.timeoutMs = timeoutMs;
      this.pendingWrite = Promise.resolve();
    }

    async open() {
      if (!this.storage) return null;
      if (!this.connection) {
        let accepting = true;
        const opening = new Promise((resolve, reject) => {
          const request = this.storage.open('bookshelf-sleepscreen', 1);
          request.onupgradeneeded = () => {
            request.result.createObjectStore('books', { keyPath: 'path' });
          };
          request.onsuccess = () => {
            const database = request.result;
            if (!accepting) {
              database.close();
              return;
            }
            database.onversionchange = () => database.close();
            resolve(database);
          };
          request.onerror = request.onblocked = () => reject(request.error);
        });
        this.connection = waitFor(opening, this.timeoutMs, 'Browser cache is unavailable.').catch(
          () => {
            accepting = false;
            return null;
          },
        );
      }
      return this.connection;
    }

    async read(paths) {
      let transaction;
      try {
        const database = await this.open();
        if (!database) return [];
        const reading = new Promise((resolve, reject) => {
          transaction = database.transaction('books', 'readonly');
          const store = transaction.objectStore('books');
          const requests = paths ? paths.map((path) => store.get(path)) : [store.getAll()];
          transaction.oncomplete = () =>
            resolve(
              paths
                ? requests.map((request) => request.result).filter(Boolean)
                : requests[0].result,
            );
          transaction.onabort = transaction.onerror = () => reject(transaction.error);
        });
        return await waitFor(reading, this.timeoutMs, 'Browser cache did not respond.');
      } catch {
        try {
          transaction?.abort();
        } catch {
          /* Already completed. */
        }
        return [];
      }
    }

    write(records) {
      this.pendingWrite = this.pendingWrite.then(() => this.save(records));
      return this.pendingWrite;
    }

    async save(records) {
      let transaction;
      try {
        const database = await this.open();
        if (!database) return;
        const previous = await this.read();
        const merged = new Map(previous.map((record) => [record.path, record]));
        records.forEach((record) => merged.set(record.path, record));
        const newestFirst = [...merged.values()].sort((a, b) => b.lastUsed - a.lastUsed);
        const kept = [];
        let bytes = 0;
        for (const record of newestFirst) {
          const size =
            (record.imageBlob?.size || 0) +
            JSON.stringify({
              path: record.path,
              title: record.title,
              author: record.author,
            }).length *
              2;
          if (kept.length >= MAX_CACHED_BOOKS || bytes + size > MAX_CACHE_BYTES) continue;
          kept.push(record);
          bytes += size;
        }
        const writing = new Promise((resolve, reject) => {
          transaction = database.transaction('books', 'readwrite');
          const store = transaction.objectStore('books');
          const paths = new Set(kept.map((record) => record.path));
          previous
            .filter((record) => !paths.has(record.path))
            .forEach((record) => store.delete(record.path));
          records.filter((record) => paths.has(record.path)).forEach((record) => store.put(record));
          transaction.oncomplete = resolve;
          transaction.onabort = transaction.onerror = () => reject(transaction.error);
        });
        await waitFor(writing, this.timeoutMs, 'Browser cache did not respond.');
      } catch {
        try {
          transaction?.abort();
        } catch {
          /* Already completed. */
        }
        // A disabled or full browser cache must not prevent refreshing the shelf.
      }
    }
  }

  function downloadUrl(path) {
    return '/download?path=' + encodeURIComponent(Bookshelf.normalizePath(path));
  }

  function bytesMatch(actual, expected) {
    return (
      actual.length === expected.length && actual.every((value, index) => value === expected[index])
    );
  }

  function fulfilledValue(result) {
    return result.status === 'fulfilled' ? result.value : null;
  }

  function parseRecentBooks(history, warnings) {
    if (history !== null && (!history || !Array.isArray(history.books))) {
      warnings.push('Unrecognized recent.json format.');
    }
    const books = [];
    for (const entry of Array.isArray(history?.books) ? history.books : []) {
      if (!entry || typeof entry.path !== 'string') continue;
      try {
        books.push({
          path: Bookshelf.normalizePath(entry.path),
          title: typeof entry.title === 'string' ? entry.title : '',
          author: typeof entry.author === 'string' ? entry.author : '',
        });
      } catch {
        warnings.push('Skipped an invalid path in reading history.');
      }
    }
    return books;
  }

  function parseCurrentBook(state, warnings) {
    if (typeof state?.openEpubPath !== 'string' || !state.openEpubPath) return '';
    try {
      return Bookshelf.normalizePath(state.openEpubPath);
    } catch {
      warnings.push('Skipped an invalid last-opened book path.');
      return '';
    }
  }

  function shouldSkipEntry(name) {
    return (
      !name ||
      name.startsWith('.') ||
      /^(plugins|sleep|sleep-overlay|System Volume Information|XTCache)$/i.test(name)
    );
  }

  class Device {
    constructor(request = (...args) => fetch(...args)) {
      this.request = request;
    }

    async checked(url, { signal, timeoutMs = REQUEST_TIMEOUT_MS, ...options } = {}) {
      const response = await this.request(url, {
        ...options,
        signal: requestSignal(signal, timeoutMs),
      });
      if (!response.ok) {
        const error = new Error(`HTTP ${response.status}: ${url}`);
        error.status = response.status;
        throw error;
      }
      return response;
    }

    async readJson(path, optional = false, { signal } = {}) {
      let response;
      try {
        response = await this.checked(downloadUrl(path), { cache: 'no-store', signal });
      } catch (error) {
        if (optional && error.status === 404) return null;
        throw error;
      }
      if (Number(response.headers.get('Content-Length')) > MAX_JSON_BYTES) {
        throw new Error('JSON file is too large');
      }
      const text = await response.text();
      if (new TextEncoder().encode(text).length > MAX_JSON_BYTES) {
        throw new Error('JSON file is too large');
      }
      return JSON.parse(text);
    }

    async readingHistory({ signal } = {}) {
      const results = await Promise.allSettled([
        this.readJson('/.crosspoint/recent.json', true, { signal }),
        this.readJson('/.crosspoint/state.json', true, { signal }),
      ]);
      signal?.throwIfAborted();
      const warnings = [];
      const filenames = ['recent.json', 'state.json'];
      for (const [index, result] of results.entries()) {
        if (result.status === 'rejected') {
          warnings.push(`${filenames[index]}: ${result.reason.message}`);
        }
      }
      const history = fulfilledValue(results[0]);
      const state = fulfilledValue(results[1]);
      const recent = parseRecentBooks(history, warnings);
      const currentPath = parseCurrentBook(state, warnings);
      return {
        recent,
        currentPath,
        available: Boolean(currentPath || (history && Array.isArray(history.books))),
        warnings,
      };
    }

    async matchesImage(blob) {
      let response;
      try {
        response = await this.checked(downloadUrl('/sleep.bmp'), { cache: 'no-store' });
      } catch (error) {
        if (error.status === 404) return false;
        throw error;
      }
      const expected = new Uint8Array(await blob.arrayBuffer());
      const contentLength = Number(response.headers.get('Content-Length'));
      if (contentLength && contentLength !== expected.length) return false;
      const actual = new Uint8Array(await response.arrayBuffer());
      return bytesMatch(actual, expected);
    }

    async list(path, { signal } = {}) {
      const response = await this.checked(
        '/api/files?path=' + encodeURIComponent(Bookshelf.normalizePath(path)),
        { signal },
      );
      const entries = await response.json();
      if (!Array.isArray(entries)) throw new Error('Unexpected /api/files response');
      return entries;
    }

    async scan(path, progress = () => {}, { signal } = {}) {
      const queue = [Bookshelf.normalizePath(path)];
      const books = [];
      const warnings = [];
      let visitedFolders = 0;
      while (queue.length) {
        signal?.throwIfAborted();
        const directory = queue.shift();
        visitedFolders += 1;
        if (visitedFolders > MAX_FOLDERS)
          throw new Error('More than 2000 folders; choose a smaller book folder');
        progress({ folders: visitedFolders, books: books.length });
        let entries;
        try {
          entries = await this.list(directory, { signal });
        } catch (error) {
          if (
            visitedFolders === 1 ||
            ['AbortError', 'TimeoutError', 'TypeError'].includes(error.name)
          )
            throw error;
          warnings.push(`${directory}: ${error.message}`);
          continue;
        }
        for (const entry of entries) {
          if (shouldSkipEntry(entry.name)) continue;
          const fullPath = Bookshelf.joinPath(directory, entry.name);
          if (entry.isDirectory) {
            queue.push(fullPath);
          } else if (/\.(epub|txt|md|xtc|xtch)$/i.test(entry.name)) {
            books.push({
              path: fullPath,
              title: entry.name.replace(/\.[^.]+$/, ''),
              author: '',
              size: Number(entry.size) || 0,
            });
            if (books.length > MAX_BOOKS)
              throw new Error('More than 10000 books; choose a smaller folder');
          }
        }
      }
      books.sort((first, second) => first.path.localeCompare(second.path, 'ru', { numeric: true }));
      return { books, warnings };
    }

    async downloadBook(
      path,
      { maximumBytes, expectedBytes = 0, onProgress = () => {}, signal } = {},
    ) {
      const controller = new AbortController();
      const combined = requestSignal(signal, DOWNLOAD_TIMEOUT_MS);
      const forwardAbort = () => controller.abort(combined.reason);
      combined.addEventListener('abort', forwardAbort, { once: true });
      if (combined.aborted) forwardAbort();
      let reader;
      try {
        const response = await waitFor(
          this.checked(downloadUrl(path), {
            cache: 'no-store',
            signal: controller.signal,
            timeoutMs: DOWNLOAD_TIMEOUT_MS,
          }),
          REQUEST_TIMEOUT_MS,
          'The reader did not respond. Try Refresh library again.',
          controller.signal,
        );
        const total = Number(response.headers.get('Content-Length')) || expectedBytes;
        if (total > maximumBytes) throw new Error('EPUB exceeds 24 MB.');
        if (!response.body?.getReader) {
          const blob = await waitFor(
            response.blob(),
            20_000,
            'The EPUB download stopped responding.',
            controller.signal,
          );
          if (blob.size > maximumBytes) throw new Error('EPUB exceeds 24 MB.');
          onProgress(blob.size, total);
          return blob;
        }
        reader = response.body.getReader();
        const chunks = [];
        let received = 0;
        onProgress(0, total);
        while (true) {
          const { value, done } = await waitFor(
            reader.read(),
            15_000,
            'The EPUB download stopped responding. Try Refresh library again.',
            controller.signal,
          );
          if (done) break;
          received += value.byteLength;
          if (received > maximumBytes) throw new Error('EPUB exceeds 24 MB.');
          chunks.push(value);
          onProgress(received, total);
        }
        if (total && received !== total) {
          const error = new Error('The EPUB download is incomplete. Try Refresh library again.');
          error.name = 'NetworkError';
          throw error;
        }
        return new Blob(chunks);
      } finally {
        controller.abort();
        combined.removeEventListener('abort', forwardAbort);
        if (reader) void reader.cancel().catch(() => {});
      }
    }

    async upload(directory, name, blob) {
      Bookshelf.joinPath(directory, name);
      const form = new FormData();
      form.append('file', blob, name);
      await this.checked(
        '/upload?path=' + encodeURIComponent(Bookshelf.normalizePath(directory)) + '&overwrite=1',
        {
          method: 'POST',
          body: form,
        },
      );
    }

    async backup() {
      const entries = await this.list('/');
      const previousImage = entries.find(
        (entry) => entry.name === 'sleep.bmp' && !entry.isDirectory,
      );
      if (!previousImage) return null;

      // Verify the copy before allowing apply() to replace the current image.
      const response = await this.checked(downloadUrl('/sleep.bmp'));
      const image = await response.blob();
      const name = 'bookshelf-backup-' + Date.now() + '.bmp';
      await this.upload('/', name, image);
      const savedResponse = await this.checked(downloadUrl('/' + name));
      const saved = new Uint8Array(await savedResponse.arrayBuffer());
      const expected = new Uint8Array(await image.arrayBuffer());
      if (!bytesMatch(saved, expected)) {
        throw new Error('Backup verification failed; sleep.bmp has not been changed');
      }
      return name;
    }

    async apply(blob) {
      const backup = await this.backup();
      await this.upload('/', 'sleep.bmp', blob);
      const response = await this.checked(downloadUrl('/sleep.bmp'));
      const saved = new Uint8Array(await response.arrayBuffer());
      const expected = new Uint8Array(await blob.arrayBuffer());
      if (!bytesMatch(saved, expected)) {
        throw new Error(`Sleep image verification failed. Backup: ${backup || 'none'}`);
      }
      try {
        await this.checked('/api/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sleepScreen: 2 }),
        });
        const settingsResponse = await this.checked('/api/settings?keys=sleepScreen');
        const settings = await settingsResponse.json();
        const customModeEnabled =
          Array.isArray(settings) &&
          settings.some((setting) => setting.key === 'sleepScreen' && Number(setting.value) === 2);
        if (!customModeEnabled) throw new Error('Setting was not applied');
      } catch {
        return { backup, manual: true };
      }
      return { backup, manual: false };
    }
  }

  function parseXml(text) {
    const document = new DOMParser().parseFromString(text, 'application/xml');
    if (document.getElementsByTagName('parsererror').length) throw new Error('Invalid EPUB XML');
    return document;
  }

  function getElements(document, name) {
    return Array.from(document.getElementsByTagNameNS('*', name));
  }

  async function readZipEntry(zip, path, type, maximumSize) {
    const entry = zip.file(path);
    if (!entry) throw new Error('EPUB resource missing: ' + path);
    if (entry._data && entry._data.uncompressedSize > maximumSize)
      throw new Error('EPUB resource is too large');
    const data = await entry.async(type);
    if ((data.byteLength ?? data.length) > maximumSize)
      throw new Error('EPUB resource is too large');
    return data;
  }

  function findCoverEntry(packageDocument) {
    const items = getElements(packageDocument, 'item');
    const coverMetadata = getElements(packageDocument, 'meta').find(
      (entry) => entry.getAttribute('name') === 'cover',
    );
    return (
      items.find((entry) =>
        (entry.getAttribute('properties') || '').split(/\s+/).includes('cover-image'),
      ) ||
      items.find(
        (entry) =>
          coverMetadata && entry.getAttribute('id') === coverMetadata.getAttribute('content'),
      ) ||
      items.find(
        (entry) =>
          /image\/(jpeg|png|gif|webp)/.test(entry.getAttribute('media-type') || '') &&
          /cover/i.test(entry.getAttribute('href') || ''),
      )
    );
  }

  async function readEpub(buffer, JSZip, cover = true) {
    const zip = await JSZip.loadAsync(buffer);
    const container = parseXml(
      await readZipEntry(zip, 'META-INF/container.xml', 'string', MAX_JSON_BYTES),
    );
    const packagePath = getElements(container, 'rootfile')[0]?.getAttribute('full-path');
    if (!packagePath) throw new Error('EPUB package not found');
    const packageDocument = parseXml(
      await readZipEntry(zip, packagePath, 'string', MAX_JSON_BYTES),
    );
    const title = getElements(packageDocument, 'title')
      .map((entry) => entry.textContent.trim())
      .find(Boolean);
    const author =
      getElements(packageDocument, 'creator')
        .map((entry) => entry.textContent.trim())
        .find(Boolean) || '';
    const imageEntry = findCoverEntry(packageDocument);
    let imageBlob = null;
    if (
      cover &&
      imageEntry &&
      /^image\/(jpeg|png|gif|webp)$/.test(imageEntry.getAttribute('media-type') || '')
    ) {
      const imagePath = Bookshelf.resolveZipPath(packagePath, imageEntry.getAttribute('href'));
      const data = await readZipEntry(zip, imagePath, 'uint8array', MAX_COVER_BYTES);
      imageBlob = new Blob([data], { type: imageEntry.getAttribute('media-type') });
    }
    return { title, author, imageBlob };
  }

  const api = {
    version: '1.1.0',
    cacheRevision: 'browser-metadata-v2',
    Device,
    BookCache,
    readEpub,
    waitFor,
  };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.BookshelfLibrary = api;
  }
})(globalThis);
