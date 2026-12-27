const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  createReaderState,
  createPluginHarness,
  openBook,
} = require('./helpers/plugin-harness.cjs');

function createEpubReader({ historyMetadata = false, count = 9 } = {}) {
  const reader = createReaderState();
  reader.books = Array.from({ length: count }, (_, index) => {
    const path = `/Books/${index}.epub`;
    const contents = new TextEncoder().encode(
      JSON.stringify({
        path,
        title: `Book ${index}`,
        author: `Writer ${index}`,
      }),
    );
    reader.files.set(path, contents);
    return { path, size: contents.length, title: `Filename ${index}`, author: '' };
  });
  reader.reading = {
    currentPath: reader.books[0].path,
    recent: reader.books.map((book, index) => ({
      path: book.path,
      title: historyMetadata ? `Book ${index}` : '',
      author: historyMetadata ? `Writer ${index}` : '',
    })),
    available: true,
    warnings: [],
  };
  return reader;
}

describe('settings interface', () => {
  it('keeps refresh and save concise, with cancellation hidden until a refresh starts', async () => {
    const plugin = createPluginHarness();
    await plugin.start();

    const html = plugin.container.innerHTML;
    assert.doesNotMatch(html, /[А-Яа-яЁё]/u);
    assert.equal((html.match(/<button\b/g) || []).length, 3);
    assert(plugin.actions.cancel.hidden);
    assert(plugin.progress.panel.hidden);
    assert.doesNotMatch(html, /Reads your books|Hold Shift|reload metadata/);
    assert.match(html, /Refresh library/);
    assert.match(html, /Save sleep screen/);
    assert.match(html, /The last opened book is displayed in the top-left corner\./);

    for (const field of [
      'heading',
      'page',
      'backgroundFit',
      'coverMode',
      'backgroundMode',
      'watch',
    ]) {
      assert(!html.includes(`data-k="${field}"`), `Removed control must stay absent: ${field}`);
    }
    assert.doesNotMatch(html, /Reopen this page|Update automatically|Save settings|PNG, JPEG/);
  });

  it('hides background sliders when disabled and preserves their values when toggled', async () => {
    const plugin = createPluginHarness();
    await plugin.start();

    assert(plugin.adjustments.hidden);
    assert(plugin.fields.backgroundUpload.disabled);
    assert(plugin.fields.backgroundBrightness.disabled);
    assert(plugin.fields.backgroundContrast.disabled);

    plugin.setCustomBackground(true);
    assert.equal(plugin.adjustments.hidden, false);
    assert.equal(plugin.fields.backgroundUpload.disabled, false);

    plugin.fields.backgroundBrightness.value = '42';
    plugin.fields.backgroundContrast.value = '125';
    plugin.setCustomBackground(false);
    assert(plugin.adjustments.hidden);

    plugin.setCustomBackground(true);
    assert.equal(plugin.adjustments.hidden, false);
    assert.equal(plugin.fields.backgroundBrightness.value, '42');
    assert.equal(plugin.fields.backgroundContrast.value, '125');
  });
});

describe('manual refresh and saving', () => {
  it('loads settings on opening without scanning the library or downloading EPUBs', async () => {
    const plugin = createPluginHarness();
    await plugin.start();

    assert.equal(plugin.reader.scans, 0);
    assert.equal(plugin.renders.length, 0);
    assert.equal(plugin.status.textContent, '');
    assert.equal(plugin.reader.settingsWrites, 0);
    assert.equal(plugin.reader.savedScreens.length, 0);
    assert.equal(plugin.timers.length, 0);
  });

  it('refreshes only the preview, then saves the image and settings together on demand', async () => {
    const plugin = createPluginHarness();
    await plugin.start();
    await plugin.refreshLibrary();
    await plugin.refreshLibrary();

    assert.equal(plugin.reader.settings, undefined);
    assert.equal(plugin.reader.savedScreens.length, 0);

    await plugin.saveSleepScreen();
    assert.equal(plugin.reader.settings.version, 4);
    assert.equal(plugin.reader.savedScreens.length, 1);

    const previousWrites = plugin.reader.settingsWrites;
    const nextBook = plugin.reader.books[1];
    openBook(plugin.reader, nextBook);
    await plugin.refreshLibrary();

    assert.equal(plugin.latestPreview().currentBook, nextBook.path);
    assert.equal(plugin.reader.savedScreens.length, 1);
    assert.equal(plugin.reader.settingsWrites, previousWrites);

    await plugin.saveSleepScreen();
    assert.equal(plugin.reader.savedScreens.length, 2);
    assert.equal(plugin.reader.settings.history[0], nextBook.path);
  });

  it('ignores legacy automatic-update settings and omits removed preferences on save', async () => {
    const reader = createReaderState();
    reader.settings = {
      version: 2,
      heading: "Reader's bookshelf",
      page: 4,
      backgroundFit: 'contain',
      coverMode: 'crisp',
      enabled: true,
      watch: true,
      history: [],
    };
    const plugin = createPluginHarness(reader);
    await plugin.start();
    await plugin.refreshLibrary();

    assert.equal(reader.savedScreens.length, 0);
    assert.equal(reader.settingsWrites, 0);
    assert.equal(plugin.timers.length, 0);

    const removedPreferences = ['heading', 'page', 'backgroundFit', 'coverMode'];
    for (const key of removedPreferences) assert(!(key in plugin.latestPreview().options));

    await plugin.saveSleepScreen();
    for (const key of [...removedPreferences, 'enabled', 'watch']) {
      assert(!(key in reader.settings), `Do not persist removed preference: ${key}`);
    }
  });

  it('keeps the saved image and settings when a refresh fails offline', async () => {
    const plugin = createPluginHarness();
    await plugin.start();
    await plugin.refreshLibrary();
    await plugin.saveSleepScreen();
    const previousWrites = plugin.reader.settingsWrites;

    plugin.reader.offline = true;
    await plugin.refreshLibrary();

    assert.equal(plugin.reader.savedScreens.length, 1);
    assert.equal(plugin.reader.settingsWrites, previousWrites);
    assert.match(plugin.status.textContent, /Offline/);
  });

  it('shows updated reading history after reopening and waits for an explicit save', async () => {
    const reader = createReaderState();
    const firstSession = createPluginHarness(reader);
    await firstSession.start();
    await firstSession.refreshLibrary();
    await firstSession.saveSleepScreen();
    const previousWrites = reader.settingsWrites;

    openBook(reader, reader.books[0]);
    const nextSession = createPluginHarness(reader);
    await nextSession.start();
    await nextSession.refreshLibrary();

    assert.equal(nextSession.latestPreview().currentBook, reader.books[0].path);
    assert.deepEqual(nextSession.latestPreview().paths, [
      reader.books[0].path,
      reader.books[2].path,
      reader.books[1].path,
    ]);
    assert.equal(reader.savedScreens.length, 1);
    assert.equal(reader.settingsWrites, previousWrites);
    assert.equal(nextSession.timers.length, 0);

    await nextSession.saveSleepScreen();
    assert.equal(reader.savedScreens.length, 2);
    assert.equal(reader.settings.history[0], reader.books[0].path);
  });
});

describe('EPUB refresh caching', () => {
  it('reuses unchanged EPUBs after reopening while still scanning files and reading history', async () => {
    const reader = createEpubReader();
    const first = createPluginHarness(reader);
    await first.start();
    await first.refreshLibrary();
    assert.equal(reader.downloads.length, 9);
    assert.equal(reader.metadataCache.length, 9);
    assert(first.progress.events.some((label) => label.startsWith('Loading books')));
    assert(first.progress.details.some((detail) => detail.includes(' MB / ')));
    assert.equal(first.progress.bar.value, 100);
    const reads = reader.cacheReads;
    const writes = reader.cacheWrites;
    await first.refreshLibrary();
    assert.equal(reader.cacheReads, reads, 'The in-memory books need no browser cache read');
    assert.equal(reader.cacheWrites, writes, 'Unchanged books need no cache write');

    const reopened = createPluginHarness(reader);
    await reopened.start();
    await reopened.refreshLibrary();
    assert.equal(reader.scans, 3);
    assert.equal(reader.downloads.length, 9, 'No EPUBs should be downloaded again');

    openBook(reader, reader.books[8]);
    await reopened.refreshLibrary();
    assert.equal(reopened.latestPreview().currentBook, reader.books[8].path);
    assert.equal(reader.downloads.length, 10, 'Only the newly face-out cover is missing');
    assert.equal(reader.downloads.at(-1), reader.books[8].path);
    assert.equal(reader.epubReads.at(-1).cover, true);
    assert.equal(reader.savedScreens.length, 0);
    assert.equal(reader.settingsWrites, 0);
  });

  it('downloads only the two face-out EPUBs when history already has titles and authors', async () => {
    const reader = createEpubReader({ historyMetadata: true });
    const plugin = createPluginHarness(reader);
    await plugin.start();
    await plugin.refreshLibrary();

    assert.deepEqual(reader.downloads, [reader.books[0].path, reader.books[1].path]);
    assert(reader.epubReads.every((entry) => entry.cover));
  });

  it('reloads a changed file instead of reusing metadata and cover pixels', async () => {
    const reader = createEpubReader();
    const first = createPluginHarness(reader);
    await first.start();
    await first.refreshLibrary();

    const book = reader.books[0];
    const contents = new TextEncoder().encode(
      JSON.stringify({
        path: book.path,
        title: 'A replacement with a different size',
        author: 'New writer',
      }),
    );
    reader.files.set(book.path, contents);
    book.size = contents.length;
    const reopened = createPluginHarness(reader);
    await reopened.start();
    await reopened.refreshLibrary();

    assert.equal(reader.downloads.length, 10);
    const cached = reader.metadataCache.find((entry) => entry.path === book.path);
    assert.equal(cached.title, 'A replacement with a different size');
    assert.equal(cached.author, 'New writer');
  });

  it('downloads the original EPUB again when a cached cover cannot be decoded', async () => {
    const reader = createEpubReader();
    const first = createPluginHarness(reader);
    await first.start();
    await first.refreshLibrary();

    reader.failNextImageDecode = true;
    const reopened = createPluginHarness(reader);
    await reopened.start();
    await reopened.refreshLibrary();

    assert.equal(reader.downloads.length, 10);
    assert.equal(reader.downloads.at(-1), reader.books[0].path);
    assert.equal(reader.epubReads.at(-1).cover, true);
    assert.doesNotMatch(reopened.status.textContent, /Error:/);
  });

  it('uses updated history metadata for spines without a cached EPUB', async () => {
    const reader = createEpubReader({ historyMetadata: true });
    const plugin = createPluginHarness(reader);
    await plugin.start();
    await plugin.refreshLibrary();

    reader.reading.recent[2].title = 'A corrected title';
    reader.reading.recent[2].author = 'A corrected author';
    await plugin.refreshLibrary();

    assert.equal(reader.downloads.length, 2);
    assert.equal(plugin.latestPreview().books[2].title, 'A corrected title');
    assert.equal(plugin.latestPreview().books[2].author, 'A corrected author');
  });

  it('bypasses memory, browser cache and history metadata with Shift + Refresh', async () => {
    const reader = createEpubReader({ historyMetadata: true });
    const plugin = createPluginHarness(reader);
    await plugin.start();
    await plugin.refreshLibrary();
    assert.equal(reader.downloads.length, 2);

    await plugin.refreshLibrary({ shiftKey: true });
    assert.equal(reader.downloads.length, 11);
    assert.equal(reader.metadataCache.length, 9);
    assert.equal(reader.settingsWrites, 0);
  });
});

describe('refresh recovery', () => {
  it('unlocks controls as soon as the preview is ready, even if caching never finishes', async () => {
    const reader = createEpubReader({ count: 1 });
    reader.cacheWriteGate = new Promise(() => {});
    const plugin = createPluginHarness(reader);
    await plugin.start();
    await plugin.refreshLibrary();

    assert.equal(plugin.actions.scan.disabled, false);
    assert.equal(plugin.actions.apply.disabled, false);
    assert(plugin.actions.cancel.hidden);
    assert.equal(plugin.progress.bar.value, 100);
    assert.match(plugin.progress.label.textContent, /^Ready/);
    assert.equal(reader.cacheWrites, 1, 'The test must actually start the stalled cache write');
    await plugin.saveSleepScreen();
    assert.equal(reader.savedScreens.length, 1);
  });

  it('skips an unresponsive cache instead of leaving Refresh disabled', async () => {
    const reader = createEpubReader({ count: 1 });
    reader.cacheReadGate = new Promise(() => {});
    const plugin = createPluginHarness(reader);
    await plugin.start();
    await plugin.refreshLibrary();

    assert.equal(plugin.actions.scan.disabled, false);
    assert.equal(plugin.actions.apply.disabled, false);
    assert.equal(plugin.renders.length, 1);
  });

  it('cancels a stalled scan, keeps the previous preview and allows another refresh', async () => {
    const plugin = createPluginHarness();
    await plugin.start();
    await plugin.refreshLibrary();
    const previous = plugin.latestPreview();
    const nextBook = plugin.reader.books[0];
    openBook(plugin.reader, nextBook);
    plugin.reader.scanGate = new Promise(() => {});

    const pending = plugin.refreshLibrary();
    assert.equal(plugin.actions.scan.disabled, true);
    assert.equal(plugin.actions.cancel.disabled, false);
    assert.equal(plugin.actions.cancel.hidden, false);
    assert.equal(plugin.progress.panel.hidden, false);
    plugin.cancelRefresh();
    await pending;

    assert.match(plugin.status.textContent, /cancelled/i);
    assert.equal(plugin.actions.scan.disabled, false);
    assert.equal(plugin.latestPreview(), previous);
    assert.equal(plugin.progress.label.textContent, 'Cancelled');

    delete plugin.reader.scanGate;
    await plugin.refreshLibrary();
    assert.equal(plugin.latestPreview().currentBook, nextBook.path);
  });
});

describe('custom background', () => {
  it('updates the live preview from sliders without saving to the reader', async () => {
    const plugin = createPluginHarness();
    await plugin.start();
    await plugin.refreshLibrary();
    plugin.setCustomBackground(true);
    await plugin.chooseBackground();
    await plugin.saveSleepScreen();
    const previousWrites = plugin.reader.settingsWrites;

    plugin.fields.backgroundBrightness.value = '42';
    plugin.fields.backgroundBrightness.oninput();
    await plugin.flushPreview();
    assert.equal(plugin.latestPreview().options.backgroundBrightness, 42);

    plugin.fields.backgroundContrast.value = '125';
    plugin.fields.backgroundContrast.oninput();
    await plugin.flushPreview();
    assert.equal(plugin.latestPreview().options.backgroundContrast, 125);

    assert.equal(plugin.reader.settings.backgroundBrightness, 65);
    assert.equal(plugin.reader.settings.backgroundContrast, 100);
    assert.equal(plugin.reader.savedScreens.length, 1);
    assert.equal(plugin.reader.settingsWrites, previousWrites);
    assert(
      plugin.timers.every((timer) => timer.delay === 180),
      'Only local preview timers are allowed',
    );

    await plugin.saveSleepScreen();
    assert.equal(plugin.reader.settings.backgroundBrightness, 42);
    assert.equal(plugin.reader.settings.backgroundContrast, 125);
    assert.equal(plugin.reader.savedScreens.length, 2);
  });

  it('rejects saving an enabled background without an image', async () => {
    const plugin = createPluginHarness();
    await plugin.start();
    await plugin.refreshLibrary();
    plugin.setCustomBackground(true);
    await plugin.saveSleepScreen();

    assert.equal(plugin.reader.savedScreens.length, 0);
    assert.equal(plugin.reader.settings, undefined);
    assert.match(plugin.status.textContent, /Choose a background image first/);
  });

  it('restores a saved background after reopening and retains its source when disabled', async () => {
    const reader = createReaderState();
    const firstSession = createPluginHarness(reader);
    await firstSession.start();
    await firstSession.refreshLibrary();
    firstSession.setCustomBackground(true);
    await firstSession.chooseBackground();

    assert(firstSession.latestPreview().options.customBackground);
    assert(firstSession.latestPreview().hasBackgroundImage);
    assert.equal(reader.settings, undefined);

    firstSession.fields.backgroundBrightness.value = '42';
    await firstSession.saveSleepScreen();
    assert.equal(reader.settings.customBackground, true);
    assert.equal(reader.settings.backgroundBrightness, 42);
    assert.match(reader.settings.backgroundFile, /^background-[0-9a-f-]+\.jpg$/);
    assert.equal(reader.files.size, 1);

    const nextSession = createPluginHarness(reader);
    await nextSession.start();
    await nextSession.refreshLibrary();
    assert(nextSession.fields.customBackground.checked);
    assert(nextSession.latestPreview().hasBackgroundImage);
    assert.equal(nextSession.fields.backgroundBrightness.value, '42');

    nextSession.setCustomBackground(false);
    assert(nextSession.fields.backgroundUpload.disabled);
    await nextSession.saveSleepScreen();

    assert.equal(reader.settings.customBackground, false);
    assert.equal(reader.files.size, 1);
  });
});
