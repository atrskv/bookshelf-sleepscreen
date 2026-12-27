const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const bookshelf = require('../../bookshelf-sleepscreen.crosspoint-plugin/shelf.js');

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
      if (!reader.files.has(name)) throw new Error('Missing image');
      return new Response(reader.files.get(name));
    }

    async list() {
      return [];
    }

    async scan() {
      reader.scans += 1;
      if (reader.offline) throw new Error('Offline');
      return { books: reader.books.map((book) => ({ ...book })), warnings: [] };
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
  const actions = { scan: {}, apply: {} };
  const status = {};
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
        const layout = bookshelf.layout(books, options);
        renders.push({
          options,
          hasBackgroundImage: Boolean(options.backgroundImage),
          paths: books.map((book) => book.path),
          currentBook: layout.items[0]?.book.path,
        });
        return layout;
      },
    },
    BookshelfLibrary: { version: bookshelf.version, Device: createDeviceStub(reader) },
    CrossPoint: {
      registerPlugin(callback) {
        initialize = callback;
      },
    },
    document: { createElement: () => ({}) },
    TextEncoder,
    Blob,
    URL,
    Image: class {
      width = 50;
      height = 50;
      async decode() {}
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
    adjustments,
    renders,
    container,
    timers,
    start: () => initialize(container, api),
    refreshLibrary: () => actions.scan.onclick(),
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
