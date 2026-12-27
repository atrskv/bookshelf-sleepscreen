const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const bookshelf = require('../../bookshelf-sleepscreen.crosspoint-plugin/shelf.js');
const library = require('../../bookshelf-sleepscreen.crosspoint-plugin/library.js');

const PLUGIN_DIRECTORY = '/.crosspoint/plugins/bookshelf-sleepscreen';
const pluginSource = fs.readFileSync(
  require.resolve('../../bookshelf-sleepscreen.crosspoint-plugin/plugin.js'),
  'utf8',
);

function createReaderState() {
  const books = ['a', 'b', 'c'].map((name) => ({
    path: `/Books/${name}.txt`,
    title: name.toUpperCase(),
    author: 'Author',
    size: 10,
  }));

  return {
    books,
    reading: {
      currentPath: books[2].path,
      recent: [books[2], books[0], books[1]],
      available: true,
      warnings: [],
    },
    settings: undefined,
    settingsWrites: 0,
    savedScreens: [],
    files: new Map(),
    offline: false,
    scans: 0,
    downloads: [],
    metadataCache: [],
    epubReads: [],
    cacheReads: 0,
    cacheWrites: 0,
  };
}

function openBook(reader, book) {
  reader.reading.currentPath = book.path;
  reader.reading.recent = [
    book,
    ...reader.reading.recent.filter((item) => item.path !== book.path),
  ];
}

function createDeviceStub(reader) {
  return class Device {
    async readJson(path, optional) {
      if (!reader.settings) {
        if (optional) return null;
        throw new Error('Missing config');
      }
      return structuredClone(reader.settings);
    }

    async upload(directory, name, blob) {
      assert.equal(directory, PLUGIN_DIRECTORY);
      assert.match(name, /^background-[0-9a-f-]+\.jpg$/);
      reader.files.set(name, new Uint8Array(await blob.arrayBuffer()));
    }

    async checked(url) {
      const path = new URL(url, 'http://reader').searchParams.get('path');
      const name = path.split('/').pop();
      reader.downloads.push(path);
      const file = reader.files.get(path) ?? reader.files.get(name);
      if (!file) throw new Error('Missing file');
      return new Response(file);
    }

    async list() {
      return [];
    }

    async scan(path, progress, { signal } = {}) {
      reader.scans += 1;
      if (reader.offline) throw new Error('Offline');
      progress({ folders: 1, books: reader.books.length });
      if (reader.scanGate)
        await library.waitFor(reader.scanGate, 20_000, 'Scan timed out.', signal);
      return { books: reader.books.map((book) => ({ ...book })), warnings: [] };
    }

    downloadBook(path, options) {
      return library.Device.prototype.downloadBook.call(this, path, options);
    }

    async readingHistory() {
      return structuredClone(reader.reading);
    }

    async apply(blob) {
      reader.savedScreens.push(await blob.arrayBuffer());
      return { backup: 'backup.bmp', manual: false };
    }

    async matchesImage() {
      return reader.savedScreens.length > 0;
    }
  };
}

function createPluginHarness(reader = createReaderState()) {
  const fields = {
    root: { value: '/' },
    customBackground: { checked: false },
    backgroundBrightness: { value: '65' },
    backgroundContrast: { value: '100' },
    backgroundUpload: { files: [], value: '' },
  };
  const actions = { scan: {}, apply: {}, cancel: { hidden: true } };
  const status = {};
  const progressEvents = [];
  const progressValues = [];
  const progressDetails = [];
  const progress = {
    panel: { hidden: true },
    label: {
      set textContent(value) {
        progressEvents.push(value);
        this.value = value;
      },
      get textContent() {
        return this.value;
      },
    },
    detail: {
      set textContent(value) {
        progressDetails.push(value);
        this.value = value;
      },
      get textContent() {
        return this.value;
      },
    },
    bar: {
      currentValue: 0,
      set value(value) {
        progressValues.push(value);
        this.currentValue = value;
      },
      get value() {
        return this.currentValue;
      },
      removeAttribute() {
        this.currentValue = null;
      },
    },
    events: progressEvents,
    values: progressValues,
    details: progressDetails,
  };
  const adjustments = { hidden: true };
  const timers = [];
  const renders = [];
  const canvas = {
    width: 528,
    height: 792,
    getContext: () => ({
      getImageData: () => ({ data: new Uint8Array(528 * 792 * 4).fill(255) }),
    }),
  };
  const elements = new Map([
    ['canvas', canvas],
    ['.bss-status', status],
    ['.bss-adjustments', adjustments],
    ['.bss-progress', progress.panel],
    ['.bss-progress progress', progress.bar],
    ['.bss-progress-label', progress.label],
    ['.bss-progress-detail', progress.detail],
    ...Object.entries(fields).map(([name, element]) => [`[data-k="${name}"]`, element]),
    ...Object.entries(actions).map(([name, element]) => [`[data-action="${name}"]`, element]),
  ]);
  const container = {
    isConnected: true,
    innerHTML: '',
    querySelector(selector) {
      assert(elements.has(selector), `Unexpected plugin control: ${selector}`);
      return elements.get(selector);
    },
    querySelectorAll: () => [...Object.values(fields), ...Object.values(actions)],
  };

  let initialize;
  const environment = {
    Bookshelf: {
      ...bookshelf,
      importBackground: async () => ({
        blob: new Blob(['image']),
        image: { width: 10, height: 10 },
      }),
      async render(canvas, books, options) {
        if (reader.renderGate) await reader.renderGate;
        const layout = bookshelf.layout(books, options);
        renders.push({
          options,
          hasBackgroundImage: Boolean(options.backgroundImage),
          paths: books.map((book) => book.path),
          books: books.map(({ path, title, author }) => ({ path, title, author })),
          currentBook: layout.items[0]?.book.path,
        });
        return layout;
      },
    },
    BookshelfLibrary: {
      version: bookshelf.version,
      cacheRevision: library.cacheRevision,
      Device: createDeviceStub(reader),
      BookCache: class {
        async read(paths) {
          reader.cacheReads += 1;
          if (reader.cacheReadGate) await reader.cacheReadGate;
          return structuredClone(
            reader.metadataCache.filter((record) => paths.includes(record.path)),
          );
        }
        async write(records) {
          reader.cacheWrites += 1;
          if (reader.cacheWriteGate) await reader.cacheWriteGate;
          reader.metadataCache = structuredClone(records);
        }
      },
      waitFor: library.waitFor,
      async readEpub(buffer, zipReader, cover) {
        const metadata = JSON.parse(new TextDecoder().decode(buffer));
        reader.epubReads.push({ path: metadata.path, cover });
        return {
          title: metadata.title,
          author: metadata.author,
          imageBlob: cover ? new Blob(['original-cover']) : null,
        };
      },
    },
    JSZip: {},
    CrossPoint: {
      registerPlugin(callback) {
        initialize = callback;
      },
    },
    document: { createElement: () => ({}) },
    TextEncoder,
    Blob,
    URL,
    AbortController,
    Image: class {
      width = 50;
      height = 50;
      async decode() {
        if (reader.failNextImageDecode) {
          reader.failNextImageDecode = false;
          throw new Error('Invalid cached image');
        }
      }
    },
    btoa,
    setTimeout(callback, delay) {
      timers.push({ callback, delay, cancelled: false });
      return timers.length;
    },
    clearTimeout(id) {
      if (timers[id - 1]) timers[id - 1].cancelled = true;
    },
  };
  const api = {
    dir: PLUGIN_DIRECTORY,
    async writeFile(path, encoded) {
      assert.equal(path, `${PLUGIN_DIRECTORY}/config.json`);
      reader.settings = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
      reader.settingsWrites += 1;
    },
  };

  vm.runInNewContext(pluginSource, environment);

  return {
    reader,
    fields,
    status,
    progress,
    actions,
    adjustments,
    renders,
    container,
    timers,
    start: () => initialize(container, api),
    refreshLibrary: (options) => actions.scan.onclick(options),
    cancelRefresh: () => actions.cancel.onclick(),
    saveSleepScreen: () => actions.apply.onclick(),
    latestPreview: () => renders.at(-1),
    setCustomBackground(enabled) {
      fields.customBackground.checked = enabled;
      fields.customBackground.onchange();
    },
    async chooseBackground() {
      fields.backgroundUpload.files = [{ type: 'image/png', size: 100 }];
      await fields.backgroundUpload.onchange();
    },
    async flushPreview() {
      const timer = timers.findLast((timer) => !timer.cancelled && timer.delay === 180);
      assert(timer, 'Expected a pending local preview');
      timer.cancelled = true;
      await timer.callback();
    },
  };
}

module.exports = { createReaderState, createPluginHarness, openBook };
