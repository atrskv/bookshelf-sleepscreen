const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  createReaderState,
  createPluginHarness,
  openBook,
} = require('./helpers/plugin-harness.cjs');

describe('settings interface', () => {
  it('uses English labels and exposes refresh and save as the only actions', async () => {
    const plugin = createPluginHarness();
    await plugin.start();

    const html = plugin.container.innerHTML;
    assert.doesNotMatch(html, /[А-Яа-яЁё]/u);
    assert.equal((html.match(/<button\b/g) || []).length, 2);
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
