const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  Device,
  BookCache,
  readEpub,
} = require('../bookshelf-sleepscreen.crosspoint-plugin/library.js');

describe('browser book cache', () => {
  it('continues normally when browser storage is unavailable or fails', async () => {
    for (const storage of [
      null,
      {
        open() {
          throw new Error('Storage disabled');
        },
      },
    ]) {
      const cache = new BookCache(storage);
      assert.deepEqual(await cache.read(), []);
      await cache.write([]);
    }
  });

  it('keeps recent entries within the count and byte limits without changing cover bytes', async () => {
    const saved = new Map();
    const cache = new BookCache(null);
    cache.open = async () => ({
      transaction() {
        const transaction = {
          objectStore: () => ({
            delete(path) {
              saved.delete(path);
            },
            put(record) {
              saved.set(record.path, structuredClone(record));
            },
            getAll: () => ({ result: [...saved.values()] }),
            get: (path) => ({ result: saved.get(path) }),
          }),
        };
        queueMicrotask(() => transaction.oncomplete());
        return transaction;
      },
    });
    const records = Array.from({ length: 70 }, (_, index) => ({
      path: `/Books/${index}.epub`,
      size: 100,
      title: 'Book',
      author: 'Author',
      lastUsed: index,
    }));
    const cover = new Blob(['exact original cover bytes']);
    records[69].imageBlob = cover;
    await cache.write(records);
    assert.equal(saved.size, 64);
    assert(saved.has(records[69].path));
    assert(saved.has(records[6].path));
    assert(!saved.has(records[5].path));
    assert.equal(await saved.get(records[69].path).imageBlob.text(), await cover.text());
    assert.equal((await cache.read()).length, 64);
    assert.deepEqual(
      (await cache.read([records[69].path])).map((record) => record.path),
      [records[69].path],
    );

    const largeCover = new Blob([new Uint8Array(8 * 1024 * 1024)]);
    await cache.write(
      records
        .slice(0, 5)
        .map((record) => ({ ...record, lastUsed: record.lastUsed + 100, imageBlob: largeCover })),
    );
    assert.equal(
      [...saved.values()].filter((record) => record.imageBlob?.size === largeCover.size).length,
      3,
      'Cover bytes and metadata together must stay under 32 MB',
    );
  });

  it('stops waiting for an IndexedDB open request that never completes', async () => {
    const request = {};
    const cache = new BookCache({ open: () => request }, 10);
    assert.deepEqual(await cache.read(), []);
    let closed = false;
    request.result = {
      close() {
        closed = true;
      },
    };
    request.onsuccess();
    assert(closed, 'A late connection must not stay open');
  });

  it('aborts a cache transaction that never completes', async () => {
    let aborted = false;
    const cache = new BookCache(null, 10);
    cache.open = async () => ({
      transaction: () => ({
        objectStore: () => ({ getAll: () => ({}) }),
        abort() {
          aborted = true;
        },
      }),
    });
    assert.deepEqual(await cache.read(), []);
    assert(aborted);
  });
});

describe('EPUB download progress and cancellation', () => {
  it('reports real received bytes and returns the complete original file', async () => {
    const progress = [];
    const device = new Device(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array([1, 2]));
              controller.enqueue(new Uint8Array([3, 4, 5]));
              controller.close();
            },
          }),
          { headers: { 'Content-Length': '5' } },
        ),
    );
    const blob = await device.downloadBook('/book.epub', {
      maximumBytes: 100,
      onProgress: (received, total) => progress.push([received, total]),
    });
    assert.deepEqual(progress, [
      [0, 5],
      [2, 5],
      [5, 5],
    ]);
    assert.deepEqual([...new Uint8Array(await blob.arrayBuffer())], [1, 2, 3, 4, 5]);
  });

  it('cancels a stalled stream without waiting for its next chunk', async () => {
    let cancelled = false;
    const controller = new AbortController();
    const device = new Device(
      async () =>
        new Response(
          new ReadableStream({
            start(stream) {
              stream.enqueue(new Uint8Array([1]));
            },
            cancel() {
              cancelled = true;
            },
          }),
        ),
    );
    await assert.rejects(
      device.downloadBook('/book.epub', {
        maximumBytes: 100,
        signal: controller.signal,
        onProgress(received) {
          if (received) controller.abort();
        },
      }),
      { name: 'AbortError' },
    );
    assert(cancelled);
  });

  it('times out a silent download and closes its stream', async (test) => {
    test.mock.timers.enable({ apis: ['setTimeout'] });
    let cancelled = false;
    let started;
    const reading = new Promise((resolve) => {
      started = resolve;
    });
    const device = new Device(
      async () =>
        new Response(
          new ReadableStream({
            cancel() {
              cancelled = true;
            },
          }),
        ),
    );
    const result = assert.rejects(
      device.downloadBook('/book.epub', {
        maximumBytes: 100,
        onProgress: started,
      }),
      { name: 'TimeoutError' },
    );
    await reading;
    test.mock.timers.tick(15_000);
    await result;
    assert(cancelled);
  });

  it('rejects truncated or oversized EPUBs instead of parsing partial data', async () => {
    const truncated = new Device(
      async () =>
        new Response(new Uint8Array([1]), {
          headers: { 'Content-Length': '5' },
        }),
    );
    await assert.rejects(truncated.downloadBook('/book.epub', { maximumBytes: 100 }), /incomplete/);
    const oversized = new Device(async () => new Response(new Uint8Array(10)));
    await assert.rejects(oversized.downloadBook('/book.epub', { maximumBytes: 5 }), /exceeds/);
  });
});

describe('EPUB metadata', () => {
  it('uses the first non-empty title and author metadata entries', async (test) => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'DOMParser');
    const documentFor = (tags) => ({
      getElementsByTagName: () => [],
      getElementsByTagNameNS: (_, name) => tags[name] || [],
    });
    const documents = {
      container: documentFor({ rootfile: [{ getAttribute: () => 'OPS/book.opf' }] }),
      package: documentFor({
        title: [{ textContent: ' ' }, { textContent: 'Book title' }],
        creator: [{ textContent: '' }, { textContent: 'Author name' }],
      }),
    };
    Object.defineProperty(globalThis, 'DOMParser', {
      configurable: true,
      value: class {
        parseFromString(text) {
          return documents[text];
        }
      },
    });
    test.after(() => {
      if (previous) Object.defineProperty(globalThis, 'DOMParser', previous);
      else delete globalThis.DOMParser;
    });
    const files = { 'META-INF/container.xml': 'container', 'OPS/book.opf': 'package' };
    const zip = {
      loadAsync: async () => ({ file: (path) => ({ async: async () => files[path] }) }),
    };

    const metadata = await readEpub(new ArrayBuffer(0), zip, false);
    assert.equal(metadata.title, 'Book title');
    assert.equal(metadata.author, 'Author name');
    assert.equal(metadata.imageBlob, null);
  });
});

describe('reading history', () => {
  it('reading history reads only recent/state, keeps firmware MRU order and reads last opened path', async () => {
    const visited = [];
    const files = {
      '/.crosspoint/recent.json': {
        books: [
          { path: '/Books/c.epub', title: 'C', author: 'Автор' },
          { path: '/Books/a.epub', title: 'A' },
        ],
      },
      '/.crosspoint/state.json': { openEpubPath: '/Books/c.epub' },
    };
    const device = new Device(async (url, opts) => {
      assert.equal(opts.cache, 'no-store');
      const path = new URL(url, 'http://reader').searchParams.get('path');
      visited.push(path);
      return Response.json(files[path]);
    });
    const result = await device.readingHistory();
    assert.equal(result.available, true);
    assert.equal(result.currentPath, '/Books/c.epub');
    assert.deepEqual(
      result.recent.map((b) => b.path),
      ['/Books/c.epub', '/Books/a.epub'],
    );
    assert.deepEqual(result.warnings, []);
    assert.deepEqual(visited.sort(), Object.keys(files).sort());
  });

  it('unreadable history is reported; valid state still identifies the last book', async () => {
    const device = new Device(async (url) =>
      url.includes('recent.json')
        ? new Response('', { status: 403 })
        : Response.json({ openEpubPath: '/Books/a.epub' }),
    );
    const result = await device.readingHistory();
    assert.equal(result.currentPath, '/Books/a.epub');
    assert.equal(result.available, true);
    assert.equal(result.warnings.length, 1);
    const missing = await new Device(
      async () => new Response('', { status: 404 }),
    ).readingHistory();
    assert.equal(missing.available, false);
    assert.deepEqual(missing.recent, []);
  });

  it('malformed reading history and unsafe paths are not treated as actual books', async () => {
    const bad = await new Device(async (url) =>
      Response.json(
        url.includes('recent.json') ? { books: { bad: true } } : { openEpubPath: '/../bad.epub' },
      ),
    ).readingHistory();
    assert.equal(bad.available, false);
    assert.deepEqual(bad.recent, []);
    assert.ok(bad.warnings.length >= 2);
    const hostile = await new Device(async (url) =>
      Response.json(
        url.includes('recent.json')
          ? { books: [{ path: '/../bad' }, null, { path: '/valid.epub' }] }
          : {},
      ),
    ).readingHistory();
    assert.deepEqual(
      hostile.recent.map((b) => b.path),
      ['/valid.epub'],
    );
  });
});

describe('saved image comparison', () => {
  it('existing sleep image comparison detects changes and missing files', async () => {
    const blob = new Blob([new Uint8Array([1, 2, 3])]);
    assert.equal(
      await new Device(async () => new Response(new Uint8Array([1, 2, 3]))).matchesImage(blob),
      true,
    );
    assert.equal(
      await new Device(async () => new Response(new Uint8Array([3, 2, 1]))).matchesImage(blob),
      false,
    );
    assert.equal(
      await new Device(async () => new Response('', { status: 404 })).matchesImage(blob),
      false,
    );
    await assert.rejects(
      new Device(async () => new Response('', { status: 500 })).matchesImage(blob),
    );
  });
});

describe('library scanning', () => {
  it('scan uses firmware array contract, recurses and excludes system folders', async () => {
    const data = {
      '/': [
        { name: 'Books', isDirectory: true },
        { name: '.crosspoint', isDirectory: true },
        { name: 'plugins', isDirectory: true },
      ],
      '/Books': [
        { name: 'А.epub', size: 120, isDirectory: false },
        { name: 'Sub', isDirectory: true },
        { name: 'cover.jpg', isDirectory: false },
      ],
      '/Books/Sub': [{ name: 'b.txt', size: 3, isDirectory: false }],
    };
    const device = new Device(async (url) =>
      Response.json(data[new URL(url, 'http://reader').searchParams.get('path')]),
    );
    const result = await device.scan('/');
    assert.deepEqual(
      result.books.map((b) => b.path),
      ['/Books/А.epub', '/Books/Sub/b.txt'],
    );
  });

  it('scan exposes inaccessible subfolders and fails on inaccessible root', async () => {
    const device = new Device(async (url) =>
      url.includes('%2FSub')
        ? new Response('', { status: 500 })
        : Response.json([{ name: 'Sub', isDirectory: true }]),
    );
    assert.equal((await device.scan('/')).warnings.length, 1);
    await assert.rejects(new Device(async () => new Response('', { status: 503 })).scan('/'));
  });
});

describe('saving and backups', () => {
  it('apply verifies a backup before replacing sleep.bmp and posts only sleepScreen', async () => {
    const old = new Uint8Array([1, 2, 3]);
    const fresh = new Uint8Array([4, 5, 6]);
    const files = new Map([['sleep.bmp', old]]);
    const writes = [];
    const device = new Device(async (url, options) => {
      const u = new URL(url, 'http://reader');
      if (u.pathname === '/api/files')
        return Response.json([{ name: 'sleep.bmp', isDirectory: false }]);
      if (u.pathname === '/download')
        return new Response(files.get(u.searchParams.get('path').slice(1)));
      if (u.pathname === '/upload') {
        const file = options.body.get('file');
        writes.push(file.name);
        files.set(file.name, new Uint8Array(await file.arrayBuffer()));
        return new Response('ok');
      }
      if (options.method === 'POST') {
        assert.deepEqual(JSON.parse(options.body), { sleepScreen: 2 });
        return new Response('Applied 1 setting(s)');
      }
      return Response.json([{ key: 'sleepScreen', value: 2 }]);
    });
    const result = await device.apply(new Blob([fresh]));
    assert.match(writes[0], /^bookshelf-backup-/);
    assert.equal(writes[1], 'sleep.bmp');
    assert.deepEqual(files.get(result.backup), old);
    assert.deepEqual(files.get('sleep.bmp'), fresh);
    assert.equal(result.manual, false);
  });

  it('backup failure never overwrites sleep.bmp', async () => {
    const uploads = [];
    const device = new Device(async (url, options) => {
      if (url.startsWith('/api/files')) return Response.json([{ name: 'sleep.bmp' }]);
      if (url.startsWith('/download')) return new Response('old');
      uploads.push(options.body.get('file').name);
      return new Response('', { status: 500 });
    });
    await assert.rejects(device.apply(new Blob(['new'])));
    assert.equal(uploads.length, 1);
    assert.match(uploads[0], /^bookshelf-backup-/);
    assert(!uploads.includes('sleep.bmp'), 'A failed backup must stop before replacing the image');
  });
});
